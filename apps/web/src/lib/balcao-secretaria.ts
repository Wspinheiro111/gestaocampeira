import { v7 } from "uuid";
import { z } from "zod";
import { TERMO_RESPONSAVEL, calculateAgeOnDate, campoCadastroSchema, competidorBalcaoSchema, cpfSchema, dateCivilSchema } from "@gestao-campeira/contracts";
import type { DecisaoCadastro, MetodoBalcao, ModalidadeRodeio, PreviaBalcao, membroInscricaoSchema } from "@gestao-campeira/contracts";
import { ErroHttp, requisitar, TEXTO_SERVICO } from "./api";
import type { Servico } from "./api";

export type Competidor = z.infer<typeof competidorBalcaoSchema>;
/** Resposta da consulta de uma pessoa: nulo quando ninguém daqui tem esse cadastro. */
export const cadastroLidoSchema = z.object({ competidor: competidorBalcaoSchema.nullable() });
export type Categoria = Pick<ModalidadeRodeio["categorias"][number], "id" | "nome" | "idade_min" | "idade_max" | "genero" | "exige_responsavel_menor">;
type Membro = z.infer<typeof membroInscricaoSchema>;
export type Responsavel = { nome: string; cpf: string; telefone: string; mascarar: boolean; aceite_em: string | null };
/** O que está digitado para um laçador. `cadastro` é o que o Hub já sabe do CPF; o digitado só complementa. */
export type Integrante = {
  cpf: string; nome: string; nascimento: string; menor: boolean; genero: "" | "M" | "F"; entidade_id: string; cavalo: string;
  cadastro: Competidor | null; /** Veio preenchido do quadro social do CTG. */ do_quadro: boolean; responsavel: Responsavel;
};
/** Quem divide o cavalo com quem. O parceiro pode ser da mesma equipe ou já estar inscrito na modalidade. */
export type Parceria = { cpf: string; com: { cpf: string; nome: string } };

export const METODOS: readonly { metodo: MetodoBalcao; rotulo: string }[] = [
  { metodo: "DINHEIRO", rotulo: "Dinheiro" }, { metodo: "PIX", rotulo: "Pix" }, { metodo: "CARTAO_CREDITO", rotulo: "Cartão de crédito" }, { metodo: "CARTAO_DEBITO", rotulo: "Cartão de débito" },
];
export const integranteVazio = (): Integrante => ({ cpf: "", nome: "", nascimento: "", menor: false, genero: "", entidade_id: "", cavalo: "", cadastro: null, do_quadro: false, responsavel: { nome: "", cpf: "", telefone: "", mascarar: false, aceite_em: null } });
/** Quem está só no quadro social ainda não tem cadastro aqui: os dados dele entram como se fossem digitados, à vista de quem está no balcão. */
export const integranteEscolhido = (pessoa: Competidor): Integrante => ({ ...integranteVazio(), cpf: pessoa.cpf, nome: pessoa.nome,
  ...(pessoa.do_quadro_social ? { nascimento: pessoa.data_nascimento ?? "", genero: pessoa.genero ?? "", do_quadro: true } : { cadastro: pessoa }) });

export const somenteDigitos = (texto: string) => texto.replace(/\D/g, "");
export function cpfFormatado(cpf: string): string {
  const [a, b, c, d] = [cpf.slice(0, 3), cpf.slice(3, 6), cpf.slice(6, 9), cpf.slice(9, 11)];
  return `${a}${b && `.${b}`}${c && `.${c}`}${d && `-${d}`}`;
}
// Somar zero tira o sinal de "-0", que apareceria como dívida de R$ 0,00.
export const reais = (centavos: number) => ((centavos + 0) / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
/** Lê um valor digitado em reais. Devolve nulo quando há dúvida: "12.5" pode ser doze e cinquenta ou cento e vinte e cinco. */
export function centavosDe(texto: string): number | null {
  const partes = /^(?:R\$)?(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?$/.exec(texto.replace(/\s/g, ""));
  if (!partes?.[1]) return null;
  const centavos = Number(partes[1].replace(/\./g, "")) * 100 + Number((partes[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(centavos) && centavos <= 100_000_000 ? centavos : null;
}
export const dataBrasileira = (data: string) => data.split("-").reverse().join("/");
/**
 * Data digitada só com números, sempre em dia, mês e ano. O campo de data do navegador segue o idioma do computador:
 * em um notebook em inglês, 03/04 viraria 4 de março. Completa e possível vira data civil; senão volta como está, e a equipe não segue.
 */
export function lerDataDigitada(texto: string): string {
  const numeros = somenteDigitos(texto).slice(0, 8), [dia, mes, ano] = [numeros.slice(0, 2), numeros.slice(2, 4), numeros.slice(4)];
  const civil = `${ano}-${mes}-${dia}`;
  return dateCivilSchema.safeParse(civil).success ? civil : [dia, mes, ano].filter(Boolean).join("/");
}
export const mostrarData = (valor: string) => dateCivilSchema.safeParse(valor).success ? dataBrasileira(valor) : valor;

/** Idade na data de início do rodeio, a mesma referência usada pelo Hub. Nulo quando não há data ou ela não é possível. */
export function idadeNoRodeio(integrante: Integrante, dataInicio: string): number | null {
  const nascimento = integrante.nascimento || integrante.cadastro?.data_nascimento;
  return nascimento && dateCivilSchema.safeParse(nascimento).success && nascimento <= dataInicio ? calculateAgeOnDate(nascimento, dataInicio) : null;
}

/** Quais blocos a pessoa precisa preencher. No balcão, em categoria adulta sem idade, um cadastro novo segue só com CPF e nome; pela internet a data vai sempre. */
export function exigenciasDe(integrante: Integrante, categoria: Categoria | null, dataInicio: string, pelaInternet = false) {
  const { cadastro } = integrante, idade = idadeNoRodeio(integrante, dataInicio);
  const pelaCategoria = categoria !== null && (categoria.idade_min !== null || categoria.idade_max !== null || categoria.exige_responsavel_menor === 1);
  const responsavelPelaCategoria = categoria?.exige_responsavel_menor === 1;
  return {
    idade,
    nascimento: (pelaInternet || pelaCategoria || integrante.menor) && !cadastro?.data_nascimento,
    genero: Boolean(categoria?.genero) && !cadastro?.genero,
    responsavel: (responsavelPelaCategoria || (idade === null ? integrante.menor : idade < 18)) && !cadastro?.responsavel_registrado,
  };
}

const generos = { M: "homens", F: "mulheres" } as const;
export function faixaDaCategoria({ idade_min, idade_max }: Pick<Categoria, "idade_min" | "idade_max">): string {
  if (idade_min !== null && idade_max !== null) return `de ${idade_min} a ${idade_max} anos`;
  return idade_min !== null ? `a partir de ${idade_min} anos` : idade_max !== null ? `até ${idade_max} anos` : "sem limite de idade";
}

function faltasDoIntegrante(integrante: Integrante, categoria: Categoria | null, dataInicio: string, pelaInternet: boolean): string[] {
  const exige = exigenciasDe(integrante, categoria, dataInicio, pelaInternet), faltas: string[] = [];
  if (!cpfSchema.safeParse(integrante.cpf).success) faltas.push(integrante.cpf.length === 11 ? "o CPF não confere, revise os números" : "informe o CPF");
  if (!integrante.nome.trim()) faltas.push("informe o nome");
  if (integrante.nascimento && exige.idade === null) faltas.push("confira a data de nascimento, em dia, mês e ano");
  else if (exige.nascimento && !integrante.nascimento) faltas.push("informe a data de nascimento");
  const genero = integrante.genero || integrante.cadastro?.genero;
  if (categoria?.genero && !genero) faltas.push("informe se é homem ou mulher");
  else if (categoria?.genero && genero !== categoria.genero) faltas.push(`a categoria ${categoria.nome} é só para ${generos[categoria.genero]}`);
  if (categoria && exige.idade !== null && ((categoria.idade_min !== null && exige.idade < categoria.idade_min) || (categoria.idade_max !== null && exige.idade > categoria.idade_max)))
    faltas.push(`tem ${exige.idade} anos no início do rodeio, e a categoria ${categoria.nome} é ${faixaDaCategoria(categoria)}`);
  if (exige.responsavel) {
    const { nome, cpf, aceite_em } = integrante.responsavel;
    if (!nome.trim()) faltas.push("informe o nome do responsável legal");
    if (!cpfSchema.safeParse(cpf).success) faltas.push("informe um CPF válido do responsável legal");
    else if (cpf === integrante.cpf) faltas.push("o responsável legal precisa ser outra pessoa");
    if (!aceite_em) faltas.push("marque a autorização do responsável legal");
  }
  return faltas;
}

function membroDe(integrante: Integrante, categoria: Categoria | null, dataInicio: string): Membro {
  const { responsavel } = integrante, nome_cavalo_opcional = integrante.cavalo.trim();
  return {
    cpf: integrante.cpf, nome: integrante.nome.trim(),
    ...(integrante.nascimento ? { data_nascimento: integrante.nascimento } : {}), ...(integrante.genero ? { genero: integrante.genero } : {}),
    ...(integrante.entidade_id ? { entidade_padrao_id: integrante.entidade_id } : {}), ...(nome_cavalo_opcional ? { nome_cavalo_opcional } : {}),
    ...(exigenciasDe(integrante, categoria, dataInicio).responsavel && responsavel.aceite_em ? { consentimento: {
      responsavel_legal_nome: responsavel.nome.trim(), responsavel_legal_cpf: responsavel.cpf, ...(responsavel.telefone.trim() ? { responsavel_legal_telefone: responsavel.telefone.trim() } : {}),
      consentimento_lgpd_em: responsavel.aceite_em, consentimento_lgpd_versao: TERMO_RESPONSAVEL.versao, mascarar_nome_publico: responsavel.mascarar ? 1 : 0 } } : {}),
  };
}

/** Só vale a parceria de quem ainda está na equipe: trocar o CPF de um laçador desfaz o vínculo antigo. */
export const parceriasValidas = (parcerias: readonly Parceria[], cpfs: readonly string[]) => parcerias.filter(({ cpf, com }) => cpfs.includes(cpf) && com.cpf !== cpf);
export const cavalosDoPedido = (parcerias: readonly Parceria[]) => parcerias.length ? { cavalos_compartilhados: parcerias.map(({ cpf, com }) => ({ cpf, com_cpf: com.cpf })) } : {};

/** Monta a equipe digitada ou diz, laçador por laçador, o que ainda falta. O serviço confere tudo de novo. */
export function montarEquipe({ modalidade, categoriaId, integrantes, parcerias, dataInicio, pelaInternet = false }: { modalidade: { id: string; categorias: readonly Categoria[] } | null; categoriaId: string; integrantes: readonly Integrante[]; parcerias: readonly Parceria[]; dataInicio: string; pelaInternet?: boolean }) {
  if (!modalidade) return { faltas: ["Escolha a modalidade."], corpo: null };
  const categoria = modalidade.categorias.find(({ id }) => id === categoriaId) ?? null, faltas: string[] = [];
  if (modalidade.categorias.length && !categoria) faltas.push("Escolha a categoria.");
  const quem = (indice: number) => integrantes[indice]?.nome.trim() || (integrantes.length > 1 ? `Laçador ${indice + 1}` : "Laçador");
  for (const [indice, integrante] of integrantes.entries()) {
    faltas.push(...faltasDoIntegrante(integrante, categoria, dataInicio, pelaInternet).map((falta) => `${quem(indice)}: ${falta}.`));
    if (integrante.cpf.length === 11 && integrantes.findIndex(({ cpf }) => cpf === integrante.cpf) < indice) faltas.push(`${quem(indice)}: este CPF já está na equipe.`);
  }
  if (faltas.length) return { faltas, corpo: null };
  return { faltas, corpo: { modalidade_id: modalidade.id, ...(categoria ? { categoria_id: categoria.id } : {}), membros: integrantes.map((integrante) => membroDe(integrante, categoria, dataInicio)),
    ...cavalosDoPedido(parceriasValidas(parcerias, integrantes.map(({ cpf }) => cpf))) } };
}

/** Situação da porteira antes de existir equipe. A posição exata só sai da prévia do Hub. */
export function situacaoPorteira({ porteira_fechada_em, permite_inscricao_porteira_aberta }: Pick<ModalidadeRodeio, "porteira_fechada_em" | "permite_inscricao_porteira_aberta">) {
  if (porteira_fechada_em) return { aberta: false, texto: "Porteira fechada: não recebe inscrição" };
  return { aberta: true, texto: permite_inscricao_porteira_aberta ? "Porteira aberta: entra mesmo com a volta correndo" : "Porteira aberta até o sorteio da primeira volta" };
}

/** Quanto sai dos créditos por chuva e quanto a equipe ainda paga. Crédito que não faz falta fica de fora, porque o Hub o recusaria. */
export function calcularPagamento(valor: number, creditos: PreviaBalcao["creditos"], escolhidos: readonly string[]) {
  let receber = valor, sobra = 0;
  const usados: string[] = [];
  for (const id of escolhidos) {
    const credito = creditos.find((item) => item.id === id);
    if (!credito || receber === 0) continue;
    usados.push(id); sobra = Math.max(0, credito.valor_centavos - receber); receber = Math.max(0, receber - credito.valor_centavos);
  }
  return { usados, receber, sobra, exigeMetodo: usados.length === 0 || receber > 0 };
}

/** O que impede o F2 agora, na ordem em que a pessoa resolve. */
export function pendenciasDoRecebimento({ previa, metodo, pagamento, aceitouDescanso }: { previa: PreviaBalcao; metodo: MetodoBalcao | null; pagamento: ReturnType<typeof calcularPagamento>; aceitouDescanso: boolean }): string[] {
  return [
    ...(previa.integrantes.some(({ situacao }) => situacao === "CONFERIR") ? ["Confira o cadastro antes de receber."] : []),
    ...(previa.encaixe?.descanso_reduzido && !aceitouDescanso ? ["Confirme o encaixe com descanso reduzido."] : []),
    ...(pagamento.exigeMetodo && !metodo ? ["Escolha a forma de pagamento."] : []),
  ];
}

export type Conferir = { cpf: string; nome: string; campos: z.infer<typeof campoCadastroSchema>[] };
export type Conferencias = Record<string, DecisaoCadastro>;
/** Campo recusado pelo cadastro. `caminho` é o do contrato, como `modalidade.regras.forcas.0.max_armadas`. */
export type CampoRecusado = { caminho: string; mensagem: string };
const camposSchema = z.object({ campos: z.array(z.strictObject({ caminho: z.string(), mensagem: z.string() })) });
const recusaSchema = z.object({ conferir: z.array(z.strictObject({ cpf: cpfSchema, nome: z.string(), campos: z.array(campoCadastroSchema) })) });
/** `comPin`: o pedido leva o PIN de quem assina. O serviço procura o recibo antes de conferir o PIN, então a recusa dele encerra a dúvida. */
export type PedidoBalcao<T> = { caminho: string; descricao: string; corpo: { client_mutation_id: string; [campo: string]: unknown }; resposta: z.ZodType<T>; comPin?: boolean; /** Para o pedido que depende de outro sistema responder. */ limiteMs?: number };
export type RespostaBalcao<T> = { tipo: "CONFIRMADO"; dados: T } | { tipo: "RECUSADO"; status: number; mensagem: string; conferir: Conferir[]; campos: CampoRecusado[] } | { tipo: "INCERTO"; mensagem: string };

/** O identificador nasce com o pedido e se repete em toda nova tentativa: o Hub nunca recebe a mesma inscrição duas vezes. */
export const identificar = (dispositivo: string) => ({ client_mutation_id: v7(), device_id: dispositivo });

export async function enviarAoHub<T>(pedido: PedidoBalcao<T>, token: string, base: string, limiteMs = pedido.limiteMs ?? 10_000, servico: Servico = "HUB"): Promise<RespostaBalcao<T>> {
  try {
    const dados = pedido.resposta.safeParse(await requisitar(pedido.caminho, token, pedido.corpo, base, AbortSignal.timeout(limiteMs)));
    // O Hub aceitou, mas a resposta chegou pela metade. Repetir o mesmo pedido devolve o recibo completo.
    return dados.success ? { tipo: "CONFIRMADO", dados: dados.data } : { tipo: "INCERTO", mensagem: `A resposta ${TEXTO_SERVICO[servico].de} chegou incompleta.` };
  } catch (falha) {
    if (falha instanceof ErroHttp && falha.status < 500 && falha.status !== 408 && falha.status !== 429)
      return { tipo: "RECUSADO", status: falha.status, mensagem: falha.message, conferir: recusaSchema.safeParse(falha.corpo).data?.conferir ?? [], campos: camposSchema.safeParse(falha.corpo).data?.campos ?? [] };
    // Repetir sozinho um PIN gastaria as poucas tentativas que a pessoa tem. O limite barra o pedido antes de qualquer gravação.
    if (pedido.comPin && falha instanceof ErroHttp && falha.status === 429) return { tipo: "RECUSADO", status: 429, mensagem: falha.message, conferir: [], campos: [] };
    return { tipo: "INCERTO", mensagem: falha instanceof ErroHttp ? falha.message : `${TEXTO_SERVICO[servico].quem} não respondeu.` };
  }
}
