import { v7 } from "uuid";
import { z } from "zod";
import { cpfSchema, emailSchema, rodeioPublicoSchema } from "@gestao-campeira/contracts";
import type { CobrancaPublica, MetodoOnline, PlacarPortal, PlanoPagamento, PrecoPublico, RodeioPublico } from "@gestao-campeira/contracts";
import { ErroHttp, requisitar } from "./api";
import { dataBrasileira, idadeNoRodeio, montarEquipe, reais } from "./balcao-secretaria";
import type { Categoria, Integrante } from "./balcao-secretaria";
import { nomeForca } from "./telas-midia";

export type ModalidadePublica = RodeioPublico["modalidades"][number];
export type Aba = "placar" | "inscricao";
export const caminhoPublico = (slug: string, resto = "") => `/api/v1/publico/rodeios/${encodeURIComponent(slug)}${resto}`;
export const lerRodeio = async (slug: string, base: string, sinal?: AbortSignal, cabecalhos?: Readonly<Record<string, string>>) => rodeioPublicoSchema.parse(await requisitar(caminhoPublico(slug), undefined, undefined, base, sinal, cabecalhos));

/** Antes da prova a página abre na inscrição; com o rodeio correndo, no placar. O endereço pode pedir outra aba. */
export function abaDe(rodeio: Pick<RodeioPublico, "status">, pedida: string | null): Aba {
  if (pedida === "placar" || pedida === "inscricao") return pedida;
  return rodeio.status === "INSCRICOES_ABERTAS" ? "inscricao" : "placar";
}

const MESES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"] as const;
/** Período em palavras, sem depender do idioma nem do fuso do aparelho. */
export function periodo(inicio: string, fim: string): string {
  const partes = (data: string) => { const [ano = 0, mes = 1, dia = 1] = data.split("-").map(Number); return { ano, mes, dia }; };
  const a = partes(inicio), b = partes(fim), mes = (numero: number) => MESES[numero - 1] ?? "";
  if (inicio === fim) return `${a.dia} de ${mes(a.mes)} de ${a.ano}`;
  if (a.ano !== b.ano) return `${a.dia} de ${mes(a.mes)} de ${a.ano} a ${b.dia} de ${mes(b.mes)} de ${b.ano}`;
  return a.mes === b.mes ? `${a.dia} a ${b.dia} de ${mes(b.mes)} de ${b.ano}` : `${a.dia} de ${mes(a.mes)} a ${b.dia} de ${mes(b.mes)} de ${b.ano}`;
}

const fusoParque = { timeZone: "America/Sao_Paulo" } as const;
const hora = new Intl.DateTimeFormat("pt-BR", { ...fusoParque, hour: "2-digit", minute: "2-digit" }), dia = new Intl.DateTimeFormat("pt-BR", { ...fusoParque, day: "2-digit", month: "2-digit" });
/** Hora do parque; quando não é de hoje, com o dia. */
export function momento(instante: string, agora: number): string {
  const data = new Date(instante);
  return dia.format(data) === dia.format(agora) ? `às ${hora.format(data)}` : `em ${dia.format(data)} às ${hora.format(data)}`;
}

/* Inscrição */

export const categoriaDoFormulario = ({ preco: _preco, exige_responsavel_menor, ...categoria }: ModalidadePublica["categorias"][number]): Categoria => ({ ...categoria, exige_responsavel_menor: exige_responsavel_menor ? 1 : 0 });
export const precoDe = (modalidade: ModalidadePublica, categoriaId: string) => modalidade.categorias.find(({ id }) => id === categoriaId)?.preco ?? modalidade.preco;
/** Prova que pode ser paga por aqui, ou por que não pode. */
export function vendaDaModalidade(rodeio: Pick<RodeioPublico, "pagamento_online">, modalidade: ModalidadePublica): { online: boolean; motivo: string | null } {
  if (!modalidade.porteira_aberta) return { online: false, motivo: "Porteira fechada: não recebe inscrição." };
  const precos = modalidade.categorias.length ? modalidade.categorias.map(({ preco }) => preco) : [modalidade.preco];
  if (!rodeio.pagamento_online.disponivel || precos.every(({ total_pix_centavos }) => total_pix_centavos === null)) return { online: false, motivo: "Inscrição só na secretaria do rodeio." };
  return { online: true, motivo: null };
}

export type Pessoa = { cpf: string; nome: string };
/** Quem já foi digitado e pode pagar: laçador adulto ou responsável legal. A cobrança nunca sai no nome de menor de idade. */
export function pagadoresPossiveis(integrantes: readonly Integrante[], dataInicio: string): Pessoa[] {
  const pessoas = integrantes.flatMap((integrante) => {
    const idade = idadeNoRodeio(integrante, dataInicio);
    return [...(idade !== null && idade >= 18 ? [integrante] : []), ...(integrante.responsavel.aceite_em ? [integrante.responsavel] : [])];
  }).map(({ cpf, nome }) => ({ cpf, nome: nome.trim() })).filter(({ cpf, nome }) => nome !== "" && cpfSchema.safeParse(cpf).success);
  return pessoas.filter(({ cpf }, indice) => pessoas.findIndex((outra) => outra.cpf === cpf) === indice);
}

/** Quem costuma pagar a parte de um integrante: ele mesmo ou, sendo menor, o responsável legal. */
export function pagadorDoIntegrante(integrante: Integrante | undefined, dataInicio: string): Pessoa | null {
  return integrante ? pagadoresPossiveis([integrante], dataInicio)[0] ?? null : null;
}

export const FORMAS = ["PIX", "PIX_DIVIDIDO", "PIX_PARCELADO", "CARTAO", "CARTAO_PARCELADO"] as const;
export type FormaEscolhida = (typeof FORMAS)[number];
export type OpcaoPagamento = { forma: FormaEscolhida; metodo: MetodoOnline; parcelas: number; total_centavos: number; detalhe: string };
/** Só o que o serviço oferece agora para esta prova. As formas divididas trazem o valor de cada parte já com a taxa. */
export function opcoesDePagamento(preco: PrecoPublico): OpcaoPagamento[] {
  const { total_pix_centavos: pix, total_cartao_centavos: cartao, pix_dividido: dividido, pix_parcelado, cartao_parcelado } = preco, somar = (valores: readonly number[]) => valores.reduce((soma, valor) => soma + valor, 0);
  const maior = dividido ? Math.max(...dividido.valores_centavos) : 0;
  return [
    ...(pix === null ? [] : [{ forma: "PIX" as const, metodo: "PIX" as const, parcelas: 1, total_centavos: pix, detalhe: "" }]),
    ...(dividido ? [{ forma: "PIX_DIVIDIDO" as const, metodo: "PIX" as const, parcelas: dividido.valores_centavos.length, total_centavos: somar(dividido.valores_centavos), detalhe: `${dividido.valores_centavos.length} códigos de ${dividido.valores_centavos.every((valor) => valor === maior) ? "" : "até "}${reais(maior)}` }] : []),
    ...pix_parcelado.map(({ parcelas }) => ({ forma: "PIX_PARCELADO" as const, metodo: "PIX" as const, parcelas: parcelas.length, total_centavos: somar(parcelas.map(({ valor_centavos }) => valor_centavos)), detalhe: parcelas.map(({ valor_centavos, vence_em }) => `${reais(valor_centavos)} até ${dataBrasileira(vence_em)}`).join(", ") })),
    ...(cartao === null ? [] : [{ forma: "CARTAO" as const, metodo: "CARTAO_CREDITO" as const, parcelas: 1, total_centavos: cartao, detalhe: "" }]),
    ...cartao_parcelado.map(({ parcelas, valor_parcela_centavos, total_centavos }) => ({ forma: "CARTAO_PARCELADO" as const, metodo: "CARTAO_CREDITO" as const, parcelas, total_centavos, detalhe: `${parcelas} vezes de ${reais(valor_parcela_centavos)}` })),
  ];
}
/** O parcelamento que se escolhe na página do provedor: quem paga precisa saber dos juros antes de ir. */
export function avisoDoCartao({ provedor, cartao_vezes_na_pagina: vezes }: RodeioPublico["pagamento_online"]): string {
  const onde = provedor === "MERCADO_PAGO" ? "na página do Mercado Pago" : "na página segura do provedor";
  return vezes !== null && vezes > 1 ? `Pagamento ${onde}, em até ${vezes} vezes. Se parcelar, os juros são de quem paga e aparecem lá antes de confirmar.` : `Pagamento ${onde}.`;
}
/** O lote em vigor, em uma frase. */
export const avisoDoLote = ({ lote }: Pick<PrecoPublico, "lote">) => lote ? `Preço de lote até ${dataBrasileira(lote.ate)}. Depois a inscrição passa a ${reais(lote.proximo_centavos)}, mais as taxas quando houver.` : "";
export function planoDaOpcao({ forma, parcelas }: OpcaoPagamento, demais: readonly Pessoa[]): PlanoPagamento {
  if (forma === "PIX_DIVIDIDO") return { forma, demais_pagadores: demais.map(({ nome, cpf }) => ({ nome: nome.trim(), cpf })) };
  return forma === "PIX_PARCELADO" || forma === "CARTAO_PARCELADO" ? { forma, parcelas } : { forma: "UNICA" };
}

/** Dois laçadores no mesmo cavalo combinam uma palavra. A chave sai igual mesmo com acento, espaço ou maiúscula diferente. */
export const chaveDoCavalo = (palavra: string) => { const limpa = palavra.normalize("NFD").replace(/[^a-zA-Z0-9]/g, "").toUpperCase(); return limpa ? `PORTAL-${limpa}` : null; };

export type RascunhoPortal = {
  modalidadeId: string; categoriaId: string; integrantes: Integrante[]; palavrasCavalo: string[]; entidadeId: string | null;
  metodo: MetodoOnline; pagador: Pessoa | null; /** Só entra no pedido quando o provedor do rodeio exige. */ emailPagador?: string;
  /** Sem opção escolhida, a cobrança é uma só. `demaisPagadores` só vale no Pix dividido, um por integrante a partir do segundo. */
  opcao?: OpcaoPagamento | null; demaisPagadores?: readonly (Pessoa | null)[]; aceitouTermo: boolean; cienteSemReembolso: boolean;
};
/** Monta o pedido ou diz tudo o que falta, na ordem da tela. O serviço confere de novo. */
export function montarInscricao(rodeio: RodeioPublico, rascunho: RascunhoPortal) {
  const modalidade = rodeio.modalidades.find(({ id }) => id === rascunho.modalidadeId) ?? null;
  const { faltas, corpo } = montarEquipe({ modalidade: modalidade && { id: modalidade.id, categorias: modalidade.categorias.map(categoriaDoFormulario) }, categoriaId: rascunho.categoriaId,
    integrantes: rascunho.integrantes, parcerias: [], dataInicio: rodeio.data_inicio, pelaInternet: true });
  const { pagador } = rascunho, pendencias = [...faltas];
  const opcao = rascunho.opcao ?? null, dividido = opcao?.forma === "PIX_DIVIDIDO", serve = (pessoa: Pessoa | null | undefined): pessoa is Pessoa => !!pessoa?.nome.trim() && cpfSchema.safeParse(pessoa.cpf).success;
  const exigeEmail = rodeio.pagamento_online.exige_email, email = emailSchema.safeParse(rascunho.emailPagador ?? "");
  const demais = dividido ? rascunho.integrantes.slice(1).map((_, indice) => rascunho.demaisPagadores?.[indice] ?? null) : [];
  if (modalidade) {
    if (!serve(pagador)) pendencias.push(dividido ? "Parte 1: informe quem vai pagar, com nome e CPF válido." : "Informe quem vai pagar, com nome e CPF válido.");
    demais.forEach((pessoa, indice) => { if (!serve(pessoa)) pendencias.push(`Parte ${indice + 2}: informe quem vai pagar, com nome e CPF válido.`); });
    if (exigeEmail && !email.success) pendencias.push("Informe o e-mail de quem vai pagar.");
    if (!rascunho.aceitouTermo) pendencias.push("Leia e aceite o termo de inscrição.");
    if (!rascunho.cienteSemReembolso) pendencias.push("Confirme que está ciente de que não há reembolso depois do início da prova.");
  }
  if (pendencias.length || !corpo || !pagador) return { faltas: pendencias, corpo: null };
  const membros = corpo.membros.map((membro, indice) => { const chave = chaveDoCavalo(rascunho.palavrasCavalo[indice] ?? ""); return chave ? { ...membro, chave_cavalo_compartilhado: chave } : membro; });
  return { faltas: pendencias, corpo: { ...corpo, membros, ...(rascunho.entidadeId ? { entidade_representada_id: rascunho.entidadeId } : {}), metodo: opcao?.metodo ?? rascunho.metodo,
    ...(opcao ? { plano: planoDaOpcao(opcao, demais.filter(serve)), valor_previsto_centavos: opcao.total_centavos } : {}),
    pagador: { nome: pagador.nome.trim(), cpf: pagador.cpf }, ...(exigeEmail && email.success ? { email_pagador: email.data } : {}), termo_aceite_versao: rodeio.termo.versao, ciente_sem_reembolso: true } };
}

export type RespostaPortal<T> = { tipo: "CONFIRMADO"; dados: T } | { tipo: "RECUSADO"; mensagem: string } | { tipo: "INCERTO"; mensagem: string };
export type PedidoPortal<T> = { caminho: string; corpo: { client_mutation_id: string; [campo: string]: unknown }; resposta: z.ZodType<T> };
/** O identificador nasce com o pedido: repetir depois de uma falha nunca cria outra inscrição nem outra cobrança. */
export const pedidoPortal = <T>(caminho: string, dados: object, resposta: z.ZodType<T>): PedidoPortal<T> => ({ caminho, corpo: { ...dados, client_mutation_id: v7() }, resposta });
export async function enviarAoPortal<T>({ caminho, corpo, resposta }: PedidoPortal<T>, base: string, limiteMs = 30_000): Promise<RespostaPortal<T>> {
  try {
    const dados = resposta.safeParse(await requisitar(caminho, undefined, corpo, base, AbortSignal.timeout(limiteMs)));
    return dados.success ? { tipo: "CONFIRMADO", dados: dados.data } : { tipo: "INCERTO", mensagem: "A resposta chegou incompleta." };
  } catch (falha) {
    if (!(falha instanceof ErroHttp)) return { tipo: "INCERTO", mensagem: "Sem resposta do serviço. Confira a internet do aparelho." };
    if (falha.status === 429) return { tipo: "INCERTO", mensagem: "Muitas tentativas seguidas. Aguarde um minuto e tente de novo." };
    return falha.status < 500 && falha.status !== 408 ? { tipo: "RECUSADO", mensagem: falha.message } : { tipo: "INCERTO", mensagem: falha.message };
  }
}
/** Repete sozinho o mesmo pedido enquanto o provedor ainda gera a cobrança. Só depois devolve a dúvida para a pessoa. */
export async function insistir<T>(enviar: () => Promise<RespostaPortal<T>>, esperasMs: readonly number[] = [2000, 4000, 8000]): Promise<RespostaPortal<T>> {
  let resposta = await enviar();
  for (const espera of esperasMs) {
    if (resposta.tipo !== "INCERTO") break;
    await new Promise((resolver) => setTimeout(resolver, espera));
    resposta = await enviar();
  }
  return resposta;
}

/** Aceita o código como a pessoa escreve no celular: "sec 12", "SEC-0012" ou "on0007". */
export function codigoDaInscricao(texto: string): string | null {
  const partes = /^(on|sec)\W*(\d{1,9})$/i.exec(texto.trim());
  return partes?.[1] && partes[2] ? `${partes[1].toUpperCase()}-${partes[2].padStart(4, "0")}` : null;
}
export const formacao = (tamanho: number) => ["Individual", "Dupla", "Trio", "Quarteto"][tamanho - 1] ?? `Equipe de ${tamanho}`;

/* Cobrança */

type Situacao = CobrancaPublica["situacao"];
export const SITUACOES: Readonly<Record<Situacao, { titulo: string; texto: string; tom: "espera" | "certo" | "atencao" }>> = {
  EM_PREPARACAO: { titulo: "A cobrança ainda não foi gerada", texto: "Sem pagamento a inscrição não vale. Faça uma nova inscrição ou procure a secretaria.", tom: "atencao" },
  AGUARDANDO_PAGAMENTO: { titulo: "Falta pagar", texto: "A equipe só está inscrita depois do pagamento. Esta página muda sozinha quando ele for confirmado.", tom: "espera" },
  PAGA_EM_PARTE: { titulo: "Falta pagar uma parte", texto: "Uma parte já foi paga. A equipe só está inscrita quando todas forem confirmadas. Se faltar alguma no começo do rodeio, procure a secretaria.", tom: "espera" },
  PAGA: { titulo: "Equipe inscrita", texto: "Pagamento confirmado. Guarde o código da inscrição.", tom: "certo" },
  PAGA_AGUARDANDO_SECRETARIA: { titulo: "Pago. Procure a secretaria", texto: "O pagamento chegou com o rodeio já em andamento. A secretaria precisa confirmar se a equipe ainda entra na prova.", tom: "atencao" },
  PAGA_A_DEVOLVER: { titulo: "Pago, mas a equipe não entrou na prova", texto: "Procure a secretaria do rodeio para combinar a devolução do valor.", tom: "atencao" },
  CANCELADA: { titulo: "Cobrança cancelada", texto: "Não pague esta cobrança. Se a equipe ainda quer participar, faça uma nova inscrição.", tom: "atencao" },
  ESTORNADA: { titulo: "Valor devolvido", texto: "O pagamento foi estornado e a inscrição não vale mais.", tom: "atencao" },
};
/** Enquanto pode mudar, a página continua perguntando. */
export const aindaMuda = (situacao: Situacao) => situacao === "AGUARDANDO_PAGAMENTO" || situacao === "EM_PREPARACAO" || situacao === "PAGA_EM_PARTE" || situacao === "PAGA_AGUARDANDO_SECRETARIA";

type Parte = CobrancaPublica["partes"][number];
export const SITUACAO_DA_PARTE: Readonly<Record<Parte["situacao"], string>> = { EM_PREPARACAO: "Código ainda não gerado", AGUARDANDO_PAGAMENTO: "Falta pagar", PAGA: "Paga", CANCELADA: "Cancelada", ESTORNADA: "Devolvida" };
/** "Parte" quando cada um paga a sua; "parcela" quando é a mesma dívida mês a mês. */
export const nomeDaParte = ({ forma, partes }: Pick<CobrancaPublica, "forma" | "partes">, { numero }: Pick<Parte, "numero">) => `${forma === "PIX_PARCELADO" ? "Parcela" : "Parte"} ${numero} de ${partes.length}`;

/* Inscrições feitas neste aparelho: só o endereço e o código, nunca nome ou documento. */

const guardadaSchema = z.object({ inscricao_id: z.string(), codigo: z.string(), modalidade: z.string() });
export type InscricaoGuardada = z.infer<typeof guardadaSchema>;
type Armario = Pick<Storage, "getItem" | "setItem">;
const chaveGuardadas = (slug: string) => `gestaocampeira:inscricoes:${slug}`;
export function inscricoesGuardadas(armario: Armario, slug: string): InscricaoGuardada[] {
  try { return z.array(guardadaSchema).catch([]).parse(JSON.parse(armario.getItem(chaveGuardadas(slug)) ?? "[]")); } catch { return []; }
}
export function guardarInscricao(armario: Armario, slug: string, { inscricao_id, codigo_formacao, modalidade }: Pick<CobrancaPublica, "inscricao_id" | "codigo_formacao" | "modalidade">): void {
  const lista = [{ inscricao_id, codigo: codigo_formacao, modalidade }, ...inscricoesGuardadas(armario, slug).filter((item) => item.inscricao_id !== inscricao_id)].slice(0, 20);
  try { armario.setItem(chaveGuardadas(slug), JSON.stringify(lista)); } catch { /* aparelho sem espaço ou em modo privado: o endereço da página continua valendo */ }
}

/* Placar */

/** Diz de quando são os números. Sem envio do parque não dá para saber se nada mudou ou se a internet caiu lá. */
export function origemDosDados({ dados_ate, rodeio }: Pick<PlacarPortal, "dados_ate" | "rodeio">, agora: number): string | null {
  if (rodeio.status !== "EM_ANDAMENTO") return null;
  if (!dados_ate) return "O parque ainda não enviou nenhuma armada.";
  return `Última atualização enviada pelo parque ${momento(dados_ate, agora)}. Se a internet de lá cair, os números daqui atrasam.`;
}
export function agruparResultados(resultados: PlacarPortal["resultados"]) {
  const grupos: { chave: string; titulo: string; itens: PlacarPortal["resultados"] }[] = [];
  for (const item of resultados) {
    const chave = `${item.modalidade_id}:${item.forca ?? ""}`, grupo = grupos.find((existente) => existente.chave === chave);
    if (grupo) grupo.itens.push(item);
    else grupos.push({ chave, titulo: [item.modalidade, nomeForca(item.forca)].filter(Boolean).join(" · "), itens: [item] });
  }
  return grupos;
}
const semAcento = (texto: string) => texto.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** Procura a equipe pelo código, pelo nome de um integrante ou pela entidade. */
export function procurarEquipe(linhas: PlacarPortal["canchas"][number]["classificacao"], busca: string) {
  const palavras = semAcento(busca).split(/\s+/).filter(Boolean);
  return linhas.filter(({ equipe }) => { const texto = semAcento([equipe.codigo, equipe.nome_equipe, equipe.entidade, ...equipe.integrantes.map(({ nomeExibicao }) => nomeExibicao)].filter(Boolean).join(" ")); return palavras.every((palavra) => texto.includes(palavra)); });
}
