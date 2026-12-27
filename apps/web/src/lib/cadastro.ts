import { armadasDaEquipePorVolta, criarPatrocinadorSchema, dateCivilSchema, membroEquipeCadastroSchema, modalidadeCadastroSchema, pinNovoSchema, rodeioCadastroSchema } from "@gestao-campeira/contracts";
import type { ComputadorParque, EquipeRodeio, MembroEquipe, ModalidadeCadastro, ModalidadeRodeio, PatrocinadorRodeio, RodeioCadastro, RodeioConfigurado, TiroDeLacoConfig } from "@gestao-campeira/contracts";
import { z } from "zod";
import { centavosDe, dataBrasileira, faixaDaCategoria, reais } from "./balcao-secretaria";
import type { CampoRecusado } from "./balcao-secretaria";
import type { Papel } from "./painel";
import { nomeForca } from "./telas-midia";

/** Mensagem de cada campo, pelo caminho do contrato sem o prefixo do pedido: `regras.forcas.0.max_armadas`. */
export type Erros = Readonly<Record<string, string>>;
export type Conferida<T> = { dados: T; erros: Erros } | { dados: null; erros: Erros };

const EXEMPLO_DATA = "Digite a data completa, como 15/03/2027.";
/** Só troca as mensagens prontas da biblioteca. O que o contrato explica continua com as palavras dele. */
const textos: z.core.$ZodErrorMap = (falha) => {
  const caminho = (falha.path ?? []).map(String);
  if (falha.code === "too_big") return `Use até ${String(falha.maximum)}.`;
  if (falha.code === "too_small") return falha.inclusive === false || Number(falha.minimum) === 1 ? "Use um número maior que zero." : `Use pelo menos ${String(falha.minimum)}.`;
  if (caminho.some((parte) => parte.endsWith("_centavos"))) return "Digite o valor em reais, como 150 ou 150,00.";
  if (falha.code === "invalid_value" || caminho.at(-1) === "tamanho_equipe") return "Escolha uma das opções.";
  return falha.code === "invalid_type" && falha.expected === "number" ? "Digite um número inteiro." : "Confira este campo.";
};
/** O serviço responde com o caminho do pedido inteiro; a tela usa o do formulário. Vale a primeira mensagem de cada campo. */
export function errosDosCampos(campos: readonly CampoRecusado[], prefixo = ""): Erros {
  const erros: Record<string, string> = {};
  for (const { caminho, mensagem } of campos) {
    const chave = prefixo && caminho.startsWith(`${prefixo}.`) ? caminho.slice(prefixo.length + 1) : caminho;
    erros[chave] ??= mensagem;
  }
  return erros;
}
export function conferir<T>(contrato: z.ZodType<T>, candidato: unknown): Conferida<T> {
  const lido = contrato.safeParse(candidato, { error: textos });
  if (lido.success) return { dados: lido.data, erros: {} };
  return { dados: null, erros: errosDosCampos(lido.error.issues.map(({ path, message }) => ({ caminho: path.join("."), mensagem: /^(data_(inicio|fim)|ate)$/.test(String(path.at(-1))) && message.startsWith("Data civil") ? EXEMPLO_DATA : message }))) };
}

// Um campo vazio ou mal digitado vira NaN, e o contrato o recusa no lugar certo. Zero nunca nasce de um campo em branco.
const inteiro = (texto: string) => /^\d{1,9}$/.test(texto.trim()) ? Number(texto) : Number.NaN;
const inteiroOuNulo = (texto: string) => texto.trim() ? inteiro(texto) : null;
export const decimal = (texto: string) => /^\d{1,6}(?:[.,]\d{1,4})?$/.test(texto.trim()) ? Number(texto.trim().replace(",", ".")) : Number.NaN;
export const dinheiro = (texto: string) => centavosDe(texto) ?? Number.NaN;
export const textoDecimal = (valor: number) => String(valor).replace(".", ",");
/** Valor em reais do jeito que se digita, sem o símbolo da moeda. */
export const textoDeCentavos = (centavos: number) => (centavos / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const listar = (itens: readonly string[]) => itens.length > 1 ? `${itens.slice(0, -1).join(", ")} e ${itens.at(-1) ?? ""}` : itens[0] ?? "";
export const flag = (valor: boolean) => valor ? 1 as const : 0 as const;

function canonico(valor: unknown): string {
  return JSON.stringify(valor, (_chave, item: unknown) => typeof item === "object" && item !== null && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item);
}
export const iguais = (a: unknown, b: unknown) => canonico(a) === canonico(b);

/** Endereço público do rodeio, a partir do nome. A pessoa pode trocar antes de abrir as inscrições. */
export const slugDoNome = (nome: string) => nome.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[ºª°]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80).replace(/-+$/, "");

/** O cadastro é da nuvem até o Hub assumir. Depois disso só o Hub escreve. */
export const cadastroAberto = (status: RodeioConfigurado["status"]) => status === "RASCUNHO" || status === "INSCRICOES_ABERTAS";

// ---- Dados do rodeio
export type FormularioRodeio = {
  nome: string; slug: string; local_parque: string; cidade: string; uf: string; data_inicio: string; data_fim: string;
  cartao: boolean; corte: string; pix_dividido: boolean; pix_parcelas: string; cartao_parcelas: string; rotacao: string; conferencia: string; patrocinadores_transmissao: boolean;
};
export const rodeioNovo = (): FormularioRodeio => ({ nome: "", slug: "", local_parque: "", cidade: "", uf: "RS", data_inicio: "", data_fim: "", cartao: true, corte: "5", pix_dividido: false, pix_parcelas: "1", cartao_parcelas: "1", rotacao: "10", conferencia: "5", patrocinadores_transmissao: true });
export const formularioDoRodeio = (rodeio: RodeioConfigurado): FormularioRodeio => ({
  nome: rodeio.nome, slug: rodeio.slug, local_parque: rodeio.local_parque, cidade: rodeio.cidade, uf: rodeio.uf, data_inicio: rodeio.data_inicio, data_fim: rodeio.data_fim,
  cartao: rodeio.aceitar_cartao_online === 1, corte: String(rodeio.cartao_cutoff_dias_antes), pix_dividido: rodeio.pix_dividido === 1, pix_parcelas: String(rodeio.pix_parcelas_max), cartao_parcelas: String(rodeio.cartao_parcelas_max), rotacao: String(rodeio.midia.intervaloRotacaoSegundos), conferencia: textoDecimal(rodeio.midia.broadcastDelayMs / 1000), patrocinadores_transmissao: rodeio.midia.mostrarPatrocinadoresOverlay,
});
export function lerRodeio(formulario: FormularioRodeio): Conferida<RodeioCadastro> {
  const { cartao, corte, pix_dividido, pix_parcelas, cartao_parcelas, rotacao, conferencia, patrocinadores_transmissao, ...textosLivres } = formulario;
  return conferir(rodeioCadastroSchema, { ...textosLivres, aceitar_cartao_online: flag(cartao), cartao_cutoff_dias_antes: inteiro(corte),
    pix_dividido: flag(pix_dividido), pix_parcelas_max: inteiro(pix_parcelas), cartao_parcelas_max: inteiro(cartao_parcelas),
    midia: { intervaloRotacaoSegundos: inteiro(rotacao), broadcastDelayMs: Math.round(decimal(conferencia) * 1000), mostrarPatrocinadoresOverlay: patrocinadores_transmissao } });
}
const COMBINADO = ["data_inicio", "data_fim", "local_parque", "cidade", "uf", "aceitar_cartao_online", "cartao_cutoff_dias_antes", "pix_dividido", "pix_parcelas_max", "cartao_parcelas_max"] as const;
/** Com o link divulgado, mudar data, lugar ou pagamento afeta quem já se programou: a mudança precisa de explicação. */
export const rodeioExigeMotivo = (atual: RodeioConfigurado, novo: RodeioCadastro) => atual.status !== "RASCUNHO" && COMBINADO.some((chave) => atual[chave] !== novo[chave]);

const civil = (data: string) => new Date(`${data}T12:00:00Z`);
export function diaPorExtenso(data: string): string {
  return dateCivilSchema.safeParse(data).success ? `${civil(data).toLocaleDateString("pt-BR", { weekday: "long", timeZone: "UTC" })}, ${dataBrasileira(data)}` : "";
}
/** O cartão já está fechado no dia em que faltam `corte` dias. O último dia de venda é o anterior. */
export function ultimoDiaDoCartao(dataInicio: string, corte: string): string {
  const dias = inteiro(corte);
  if (!dateCivilSchema.safeParse(dataInicio).success || Number.isNaN(dias)) return "";
  const dia = civil(dataInicio); dia.setUTCDate(dia.getUTCDate() - dias - 1);
  return diaPorExtenso(dia.toISOString().slice(0, 10));
}

// ---- Provas
type Criterio = "" | "TOTAL_EQUIPE" | "POR_LACADOR";
export type LinhaForca = { nome: string; min: string; max: string };
export type LinhaRegra = { volta: string; minimo: string; criterio: Criterio };
export type LinhaPremio = { colocacao: string; valor: string };
/** Preço da internet até um dia; depois do último lote vale o preço da prova. */
export type LinhaLote = { ate: string; valor: string };
/** `chave` só existe na tela: uma categoria nova ainda não tem identificador. */
export type LinhaCategoria = { chave: string; id: string; nome: string; idade_min: string; idade_max: string; genero: "" | "M" | "F"; responsavel: boolean; distancia: string; valor: string };
export type FormularioProva = {
  nome: string; cancha: string; tipo_motor: ModalidadeCadastro["tipo_motor"]; tamanho: string; online: string; balcao: string;
  recompra: boolean; max_recompras: string; valor_recompra: string; corte_recompra: string; porteira_aberta: boolean; descanso: string; ordem: string;
  modo: TiroDeLacoConfig["modo_avaliacao"]; armadas: string; por_integrante: boolean; armadas_integrante: string[]; voltas: string;
  forcas: LinhaForca[]; minimo: string; criterio: Criterio; regras_volta: LinhaRegra[]; desempate: TiroDeLacoConfig["desempate"]; racha: boolean;
  premio: TiroDeLacoConfig["premiacao"]["tipo"]; pote: string; premios: LinhaPremio[]; categorias: LinhaCategoria[]; lotes: LinhaLote[];
};
const ordenadas = (chaves: Record<string, number>) => Object.entries(chaves).sort(([a], [b]) => a.localeCompare(b, "pt-BR", { numeric: true }));
export const categoriaNova = (chave: string): LinhaCategoria => ({ chave, id: "", nome: "", idade_min: "", idade_max: "", genero: "", responsavel: false, distancia: "", valor: "" });

export function formularioDaProva(prova: ModalidadeCadastro | ModalidadeRodeio): FormularioProva {
  const { regras } = prova, { eliminacao_direta: eliminacao, premiacao } = regras, porIntegrante = regras.armadas_por_integrante;
  const premios = premiacao.tipo === "VALOR_FIXO" ? ordenadas(premiacao.valores_fixos_centavos ?? {}).map(([colocacao, valor]) => ({ colocacao, valor: textoDeCentavos(valor) })) : ordenadas(premiacao.distribuicao_percentual ?? {}).map(([colocacao, valor]) => ({ colocacao, valor: textoDecimal(valor) }));
  return {
    nome: prova.nome, cancha: prova.cancha_padrao_id ?? "", tipo_motor: prova.tipo_motor, tamanho: String(prova.tamanho_equipe), online: textoDeCentavos(prova.valor_online_centavos), balcao: textoDeCentavos(prova.valor_balcao_centavos),
    recompra: prova.permite_recompra === 1, max_recompras: String(prova.max_recompras || 1), valor_recompra: prova.valor_recompra_centavos === null ? "" : textoDeCentavos(prova.valor_recompra_centavos), corte_recompra: String(eliminacao?.volta_corte_recompra || 1),
    porteira_aberta: prova.permite_inscricao_porteira_aberta === 1, descanso: String(prova.intervalo_minimo_descanso), ordem: String(prova.ordem_exibicao),
    modo: regras.modo_avaliacao, armadas: String(porIntegrante ? 1 : regras.armadas_por_volta), por_integrante: !!porIntegrante, armadas_integrante: (porIntegrante ?? []).map(String), voltas: String(regras.voltas_classificatorias),
    forcas: regras.forcas.map(({ nome, min_armadas, max_armadas }) => ({ nome, min: String(min_armadas), max: String(max_armadas) })),
    minimo: String(eliminacao?.min_armadas_por_volta_para_seguir ?? 1), criterio: eliminacao?.criterio_positivas ?? "", regras_volta: (eliminacao?.regras_por_volta ?? []).map((regra) => ({ volta: String(regra.numero_volta), minimo: String(regra.min_armadas_para_seguir), criterio: regra.criterio_positivas ?? "" })),
    desempate: regras.desempate, racha: regras.permite_acordo_racha, lotes: prova.lotes.map(({ ate, valor_centavos }) => ({ ate, valor: textoDeCentavos(valor_centavos) })), premio: premiacao.tipo, pote: premiacao.percentual_pote === undefined ? "" : textoDecimal(premiacao.percentual_pote), premios,
    categorias: prova.categorias.map((categoria, indice) => ({ chave: categoria.id ?? `c${indice}`, id: categoria.id ?? "", nome: categoria.nome, idade_min: categoria.idade_min === null ? "" : String(categoria.idade_min), idade_max: categoria.idade_max === null ? "" : String(categoria.idade_max), genero: categoria.genero ?? "",
      responsavel: categoria.exige_responsavel_menor === 1, distancia: categoria.distancia_raia_metros === null ? "" : textoDecimal(categoria.distancia_raia_metros), valor: categoria.valor_override_centavos === null ? "" : textoDeCentavos(categoria.valor_override_centavos) })),
  };
}

/** Prova fora dos modelos. Nada vem presumido: número de armadas, voltas, forças e preços são escolha de quem organiza. */
export const provaEmBranco = (): FormularioProva => ({
  nome: "", cancha: "", tipo_motor: "TIRO_DE_LACO", tamanho: "", online: "", balcao: "", recompra: false, max_recompras: "1", valor_recompra: "", corte_recompra: "1", porteira_aberta: true, descanso: "", ordem: "",
  modo: "ACUMULATIVO_FORCAS", armadas: "", por_integrante: false, armadas_integrante: [], voltas: "", forcas: [{ nome: "A", min: "", max: "" }], minimo: "", criterio: "", regras_volta: [], desempate: "MATA_MATA_MORTE_SUBITA", racha: false,
  premio: "VALOR_FIXO", pote: "", premios: [{ colocacao: "1", valor: "" }], categorias: [], lotes: [],
});

const comCriterio = (criterio: Criterio) => criterio ? { criterio_positivas: criterio } : {};
/** Uma linha por integrante, acompanhando o tamanho da equipe. */
export function armadasDosIntegrantes({ tamanho, armadas_integrante: armadas }: Pick<FormularioProva, "tamanho" | "armadas_integrante">): string[] {
  const total = inteiro(tamanho);
  return Array.from({ length: total >= 1 && total <= 10 ? total : armadas.length }, (_, indice) => armadas[indice] ?? "1");
}
function montarRegras(f: FormularioProva): unknown {
  const limites = f.por_integrante ? armadasDosIntegrantes(f).map(inteiro) : null, eliminacao = f.modo === "ELIMINACAO_DIRETA";
  const premios = (ler: (texto: string) => number) => Object.fromEntries(f.premios.map(({ colocacao, valor }) => [colocacao, ler(valor)]));
  return {
    modo_avaliacao: f.modo, armadas_por_volta: limites ? limites.reduce((soma, armadas) => soma + armadas, 0) : inteiro(f.armadas), ...(limites ? { armadas_por_integrante: limites } : {}), voltas_classificatorias: inteiro(f.voltas),
    forcas: f.forcas.map(({ nome, min, max }) => ({ nome, min_armadas: inteiro(min), max_armadas: inteiro(max) })),
    ...(eliminacao ? { eliminacao_direta: { min_armadas_por_volta_para_seguir: inteiro(f.minimo), volta_corte_recompra: f.recompra ? inteiro(f.corte_recompra) : 0, ...comCriterio(f.criterio),
      ...(f.regras_volta.length ? { regras_por_volta: f.regras_volta.map(({ volta, minimo, criterio }) => ({ numero_volta: inteiro(volta), min_armadas_para_seguir: inteiro(minimo), ...comCriterio(criterio) })) } : {}) } } : {}),
    desempate: f.desempate, permite_acordo_racha: f.racha,
    premiacao: f.premio === "VALOR_FIXO" ? { tipo: f.premio, valores_fixos_centavos: premios(dinheiro) } : { tipo: f.premio, percentual_pote: decimal(f.pote), distribuicao_percentual: premios(decimal) },
  };
}
export function lerProva(f: FormularioProva): Conferida<ModalidadeCadastro> {
  return conferir(modalidadeCadastroSchema, {
    nome: f.nome, cancha_padrao_id: f.cancha || null, tipo_motor: f.tipo_motor, tamanho_equipe: inteiro(f.tamanho), valor_online_centavos: dinheiro(f.online), valor_balcao_centavos: dinheiro(f.balcao),
    permite_recompra: flag(f.recompra), max_recompras: f.recompra ? inteiro(f.max_recompras) : 0, valor_recompra_centavos: f.recompra ? dinheiro(f.valor_recompra) : null,
    permite_inscricao_porteira_aberta: flag(f.porteira_aberta), intervalo_minimo_descanso: inteiro(f.descanso), ordem_exibicao: inteiro(f.ordem), regras: montarRegras(f),
    lotes: f.lotes.map(({ ate, valor }) => ({ ate, valor_centavos: dinheiro(valor) })),
    categorias: f.categorias.map((c) => ({ ...(c.id ? { id: c.id } : {}), nome: c.nome, idade_min: inteiroOuNulo(c.idade_min), idade_max: inteiroOuNulo(c.idade_max), genero: c.genero || null, exige_responsavel_menor: flag(c.responsavel),
      distancia_raia_metros: c.distancia.trim() ? decimal(c.distancia) : null, valor_override_centavos: c.valor.trim() ? dinheiro(c.valor) : null })),
  });
}
/** Trocar o formato aposenta o que só vale no outro. Recompra só existe na eliminação direta. */
export const mudarModo = (f: FormularioProva, modo: FormularioProva["modo"]): FormularioProva => modo === f.modo ? f
  : modo === "ELIMINACAO_DIRETA" ? { ...f, modo, forcas: [] } : { ...f, modo, recompra: false, regras_volta: [], forcas: [{ nome: "A", min: "", max: "" }] };
export const mudarPremio = (f: FormularioProva, premio: FormularioProva["premio"]): FormularioProva => premio === f.premio ? f : { ...f, premio, premios: f.premios.map(({ colocacao }) => ({ colocacao, valor: "" })) };
/** Próxima colocação livre, contando a partir do primeiro lugar. */
export function proximaColocacao(premios: readonly LinhaPremio[]): string {
  for (let lugar = 1; ; lugar += 1) if (!premios.some(({ colocacao }) => colocacao === String(lugar))) return String(lugar);
}
export const nomeColocacao = (colocacao: string) => /^\d+$/.test(colocacao) ? `${colocacao}º lugar` : colocacao;

/** Armadas que a equipe inteira lança na classificatória. Nulo enquanto falta preencher. */
export function totalDigitado(f: FormularioProva): number | null {
  const porEquipe = f.por_integrante ? armadasDosIntegrantes(f).reduce((soma, armadas) => soma + inteiro(armadas), 0) : inteiro(f.armadas) * inteiro(f.tamanho), total = porEquipe * inteiro(f.voltas);
  return total > 0 ? total : null;
}
const faixa = (min: number, max: number) => min === max ? String(min) : `de ${min} a ${max}`;
/** Quantidades de positivas que não caem em força nenhuma: quem ficar nelas não vai à final. */
export function faixasSemForca(forcas: readonly { min_armadas: number; max_armadas: number }[], total: number): string[] {
  const vazias: string[] = [];
  let inicio: number | null = null;
  for (let positivas = 0; positivas <= Math.min(total, 1000) + 1; positivas += 1) {
    const coberta = positivas > total || forcas.some(({ min_armadas, max_armadas }) => positivas >= min_armadas && positivas <= max_armadas);
    if (coberta && inicio !== null) { vazias.push(faixa(inicio, positivas - 1)); inicio = null; } else if (!coberta) inicio ??= positivas;
  }
  return vazias;
}
export function avisoDasForcas(f: FormularioProva): string {
  const total = totalDigitado(f), lidas = f.forcas.map(({ min, max }) => ({ min_armadas: inteiro(min), max_armadas: inteiro(max) }));
  if (total === null || !lidas.length || lidas.some(({ min_armadas, max_armadas }) => Number.isNaN(min_armadas + max_armadas))) return "";
  const vazias = faixasSemForca(lidas, total);
  return vazias.length ? `Quem fizer ${listar(vazias)} positivas fica fora das finais.` : "Toda quantidade de positivas leva a alguma força.";
}

const EQUIPE = ["", "Individual", "Dupla", "Trio", "Quarteto"];
export const nomeDoTamanho = (tamanho: number) => EQUIPE[tamanho] || `Equipe de ${tamanho}`;
const contar = (quantidade: number, um: string, varios: string) => `${quantidade} ${quantidade === 1 ? um : varios}`;
/** O que está gravado, em frases curtas, para conferir sem abrir o formulário. */
export function resumoDaProva(prova: Pick<ModalidadeCadastro, "tamanho_equipe" | "regras" | "permite_recompra" | "max_recompras" | "valor_recompra_centavos">): string[] {
  const { regras, tamanho_equipe: tamanho } = prova, { eliminacao_direta: eliminacao } = regras, porVolta = armadasDaEquipePorVolta(regras, tamanho), voltas = regras.voltas_classificatorias;
  const linhas = [`${nomeDoTamanho(tamanho)}, ${contar(voltas, "volta classificatória", "voltas classificatórias")} de ${contar(porVolta, "armada", "armadas")}${tamanho > 1 ? " por equipe" : ""}`];
  if (eliminacao) linhas.push(`Eliminação direta: segue quem acerta ${eliminacao.min_armadas_por_volta_para_seguir} ou mais por volta${eliminacao.criterio_positivas === "POR_LACADOR" ? ", contando cada laçador" : ""}${eliminacao.regras_por_volta?.length ? ", com regra própria em algumas voltas" : ""}`);
  if (regras.forcas.length) linhas.push([...regras.forcas].sort((a, b) => b.min_armadas - a.min_armadas).map(({ nome, min_armadas, max_armadas }) => `${nomeForca(nome) ?? nome}: ${faixa(min_armadas, max_armadas)}`).join(" · "));
  if (prova.permite_recompra && prova.valor_recompra_centavos !== null) linhas.push(`Recompra de ${reais(prova.valor_recompra_centavos)}, até ${contar(prova.max_recompras, "vez", "vezes")}, até a ${eliminacao?.volta_corte_recompra ?? 1}ª volta`);
  return linhas;
}
export function resumoDaCategoria(categoria: ModalidadeCadastro["categorias"][number]): string {
  return [faixaDaCategoria(categoria), categoria.genero === "F" ? "só mulheres" : categoria.genero === "M" ? "só homens" : "", categoria.exige_responsavel_menor ? "responsável legal obrigatório" : "", categoria.distancia_raia_metros === null ? "" : `raia de ${textoDecimal(categoria.distancia_raia_metros)} m`, categoria.valor_override_centavos === null ? "" : `inscrição de ${reais(categoria.valor_override_centavos)}`].filter(Boolean).join(", ");
}
/** Preço da internet com os lotes, na ordem em que valem. */
export const resumoDosLotes = ({ lotes, valor_online_centavos }: Pick<ModalidadeCadastro, "lotes" | "valor_online_centavos">) => lotes.length ? `Lotes pela internet: ${listar([...lotes.map(({ ate, valor_centavos }) => `${reais(valor_centavos)} até ${dataBrasileira(ate)}`), `depois ${reais(valor_online_centavos)}`])}` : "";
/** Os modelos chegam sem preço. Vender de graça por esquecimento é pior do que uma pergunta a mais. */
export function precosZerados(prova: Pick<ModalidadeCadastro, "valor_online_centavos" | "valor_balcao_centavos" | "valor_recompra_centavos" | "categorias" | "lotes">): string {
  return listar([...(prova.valor_online_centavos === 0 ? ["pela internet"] : []), ...(prova.lotes.some(({ valor_centavos }) => valor_centavos === 0) ? ["em um dos lotes"] : []), ...(prova.valor_balcao_centavos === 0 ? ["na secretaria"] : []), ...(prova.valor_recompra_centavos === 0 ? ["na recompra"] : []), ...prova.categorias.filter(({ valor_override_centavos }) => valor_override_centavos === 0).map(({ nome }) => `na categoria ${nome}`)]);
}
const condicoes = (prova: ModalidadeCadastro | ModalidadeRodeio) => [prova.regras, prova.permite_recompra, prova.max_recompras, prova.valor_recompra_centavos, prova.valor_online_centavos, prova.valor_balcao_centavos, prova.lotes];
export const temInscritos = ({ inscricoes, prefilas_ativas }: Pick<ModalidadeRodeio, "inscricoes" | "prefilas_ativas">) => inscricoes + prefilas_ativas > 0;
/** Quem já se inscreveu aceitou uma regra e um preço. */
export const provaExigeMotivo = (atual: ModalidadeRodeio, nova: ModalidadeCadastro) => temInscritos(atual) && !iguais(condicoes(atual), condicoes(nova));

// ---- Patrocinadores
export const COTAS = [["MASTER", "Máster"], ["OURO", "Ouro"], ["PRATA", "Prata"], ["APOIO", "Apoio"]] as const satisfies readonly (readonly [PatrocinadorRodeio["cota"], string])[];
/** Imagem sem valor é a que já está gravada; nulo retira; texto é a nova, já reduzida. */
export type FormularioPatrocinador = { nome: string; cota: PatrocinadorRodeio["cota"]; peso: string; telao: boolean; transmissao: boolean; celular: boolean; valor: string; ativo: boolean; logo?: string | null; banner?: string | null };
const cadastroPatrocinadorSchema = criarPatrocinadorSchema.omit({ client_mutation_id: true });
export const formularioDoPatrocinador = (gravado: PatrocinadorRodeio | null): FormularioPatrocinador => gravado
  ? { nome: gravado.nome_empresa, cota: gravado.cota, peso: String(gravado.peso_rotacao), telao: gravado.exibir_telao === 1, transmissao: gravado.exibir_overlay === 1, celular: gravado.exibir_mobile === 1, valor: textoDeCentavos(gravado.valor_cota_centavos), ativo: gravado.ativo === 1 }
  : { nome: "", cota: "APOIO", peso: "1", telao: true, transmissao: true, celular: true, valor: "", ativo: true };
export function lerPatrocinador({ nome, cota, peso, telao, transmissao, celular, valor, ativo, logo, banner }: FormularioPatrocinador): Conferida<z.infer<typeof cadastroPatrocinadorSchema>> {
  return conferir(cadastroPatrocinadorSchema, { patrocinador: { nome_empresa: nome, cota, peso_rotacao: inteiro(peso), exibir_telao: flag(telao), exibir_overlay: flag(transmissao), exibir_mobile: flag(celular), valor_cota_centavos: dinheiro(valor), ativo: flag(ativo) },
    ...(logo === undefined ? {} : { logo }), ...(banner === undefined ? {} : { banner }) });
}
/** Onde a marca aparece, para conferir sem abrir o cadastro. */
export const ondeAparece = ({ exibir_telao, exibir_overlay, exibir_mobile }: Pick<PatrocinadorRodeio, "exibir_telao" | "exibir_overlay" | "exibir_mobile">) => listar([...(exibir_telao ? ["telão"] : []), ...(exibir_overlay ? ["transmissão"] : []), ...(exibir_mobile ? ["página do rodeio"] : [])]);

// ---- Equipe
export const FUNCOES: readonly { papel: MembroEquipe["papel"]; nome: string; faz: string; entrada: "PIN" | "AMBOS" }[] = [
  { papel: "PATRAO", nome: "Patrão", faz: "Cadastra tudo, cuida da equipe e do fechamento financeiro.", entrada: "AMBOS" },
  { papel: "DIRETOR_CAMPEIRO", nome: "Diretor campeiro", faz: "Cadastra o rodeio, sorteia a ordem, homologa voltas e encerra a operação.", entrada: "AMBOS" },
  { papel: "TESOUREIRO", nome: "Tesoureiro", faz: "Acompanha o fechamento financeiro e os créditos de chuva.", entrada: "AMBOS" },
  { papel: "SECRETARIA", nome: "Secretaria", faz: "Inscreve no balcão, recebe e paga prêmios.", entrada: "PIN" },
  { papel: "JUIZ_CHEFE", nome: "Juiz chefe", faz: "Confere as armadas, revisa e homologa as voltas.", entrada: "PIN" },
  { papel: "JUIZ", nome: "Jurado", faz: "Lança as armadas no tablet, ao lado da raia.", entrada: "PIN" },
  { papel: "NARRADOR", nome: "Narrador", faz: "Chama as equipes e toca a fila da cancha.", entrada: "PIN" },
  { papel: "MIDIA", nome: "Mídia", faz: "Cuida do telão e da transmissão, que abrem por link, sem PIN.", entrada: "PIN" },
];
export type FormularioMembro = { nome: string; email: string; papel: MembroEquipe["papel"] | ""; ativo: boolean };
export const formularioDoMembro = (gravado: MembroEquipe | null): FormularioMembro => ({ nome: gravado?.nome ?? "", email: gravado?.email ?? "", papel: gravado?.papel ?? "", ativo: gravado ? gravado.ativo === 1 : true });
export const lerMembro = ({ nome, email, papel, ativo }: FormularioMembro) => conferir(membroEquipeCadastroSchema, { nome, email: email.trim() || null, papel, ativo: flag(ativo) });
/** Mudar o que a pessoa pode fazer, ou tirar o acesso dela, precisa de explicação. */
export const membroExigeMotivo = (atual: MembroEquipe, novo: Pick<MembroEquipe, "papel" | "ativo">) => atual.papel !== novo.papel || atual.ativo !== novo.ativo;
/** Sem estas pessoas com PIN, a prova para no meio. O PIN só chega ao Hub junto com o início do rodeio. */
export function faltasDaEquipe(equipe: EquipeRodeio["equipe"], canchasAtivas: number): string[] {
  const prontas = (papel: Papel) => equipe.filter((pessoa) => pessoa.papel === papel && pessoa.ativo === 1 && pessoa.tem_pin).length, jurados = Math.max(1, canchasAtivas);
  return [
    ...(prontas("DIRETOR_CAMPEIRO") ? [] : ["Falta um diretor campeiro com PIN: é ele quem sorteia a ordem de chamada."]),
    ...(prontas("SECRETARIA") ? [] : ["Falta alguém da secretaria com PIN para atender o balcão."]),
    ...(prontas("JUIZ") >= jurados ? [] : [jurados === 1 ? "Falta um jurado com PIN." : `Há ${contar(prontas("JUIZ"), "jurado", "jurados")} com PIN para ${jurados} canchas. Com provas ao mesmo tempo, cada cancha precisa do seu.`]),
    ...(prontas("NARRADOR") ? [] : ["Falta um narrador com PIN para chamar as equipes."]),
  ];
}
/** Seis dígitos ao acaso, sem os que o cadastro recusa por serem fáceis. */
export function sortearPin(sortear: () => number = () => crypto.getRandomValues(new Uint32Array(1))[0] ?? 0): string {
  for (;;) {
    const numero = sortear();
    // Descarta a sobra do intervalo: sem isso, os PINs mais baixos sairiam um pouco mais.
    if (numero >= 4_294_000_000) continue;
    const pin = String(numero % 1_000_000).padStart(6, "0");
    if (pinNovoSchema.safeParse(pin).success) return pin;
  }
}

// ---- Preparação
export type AreaCadastro = "preparacao" | "dados" | "canchas" | "provas" | "patrocinadores" | "equipe" | "links" | "entidades" | "computador" | "fechamento" | "auditoria";
export type PassoPreparo = { area: AreaCadastro; titulo: string; texto: string; situacao: "PRONTO" | "FALTA" | "OPCIONAL" };
export function passosDoPreparo({ canchas, provas, equipe, patrocinadores }: { canchas: readonly { ativa: 0 | 1 }[]; provas: readonly { nome: string; valor_online_centavos: number; valor_balcao_centavos: number }[]; equipe: EquipeRodeio["equipe"]; patrocinadores: readonly { ativo: 0 | 1 }[] }): PassoPreparo[] {
  const ativas = canchas.filter(({ ativa }) => ativa === 1).length, faltas = faltasDaEquipe(equipe, ativas), marcas = patrocinadores.filter(({ ativo }) => ativo === 1).length;
  const gratuitas = provas.filter(({ valor_online_centavos, valor_balcao_centavos }) => valor_online_centavos === 0 && valor_balcao_centavos === 0).map(({ nome }) => nome);
  return [
    { area: "canchas", titulo: "Canchas", situacao: ativas ? "PRONTO" : "FALTA", texto: ativas ? `${contar(ativas, "cancha ativa", "canchas ativas")}.` : "Cadastre cada pista onde vai correr prova." },
    { area: "provas", titulo: "Provas", situacao: provas.length ? "PRONTO" : "FALTA", texto: provas.length ? `${contar(provas.length, "prova cadastrada", "provas cadastradas")}.${gratuitas.length ? ` Sem cobrança: ${listar(gratuitas)}.` : ""}` : "Escolha entre os modelos do regulamento e confira valores e regras." },
    { area: "equipe", titulo: "Equipe e PINs", situacao: faltas.length ? "FALTA" : "PRONTO", texto: faltas.length ? faltas.join(" ") : "Secretaria, jurados, narrador e diretor campeiro já têm PIN." },
    { area: "patrocinadores", titulo: "Patrocinadores", situacao: marcas ? "PRONTO" : "OPCIONAL", texto: marcas ? `${contar(marcas, "patrocinador ativo", "patrocinadores ativos")} para o telão, a transmissão e a página do rodeio.` : "Aparecem no telão, na transmissão e na página do rodeio." },
  ];
}

// ---- Links do dia
export type LinkDoDia = { nome: string; para: string; url: string };
/** Endereços de cada terminal. A origem é o computador do parque, que entrega as telas dentro da rede de lá. */
export function linksDoDia(origem: string, rodeio: string, canchas: readonly { id: string; nome: string; ativa: 0 | 1 }[]): { grupo: string; links: LinkDoDia[] }[] {
  return [
    { grupo: "Todo o rodeio", links: [{ nome: "Secretaria", para: "Computador do balcão, com o PIN da secretaria", url: `${origem}/secretaria?rodeio=${rodeio}` }, { nome: "Painel do rodeio", para: "Sorteio, homologação e prêmios, com PIN da comissão", url: `${origem}/painel/rodeio?rodeio=${rodeio}` }] },
    ...canchas.filter(({ ativa }) => ativa === 1).map(({ id, nome }) => ({ grupo: nome, links: [
      { nome: "Jurado", para: "Tablet ao lado da raia, com o PIN do jurado", url: `${origem}/jurado/${id}/operacao?rodeio=${rodeio}` }, { nome: "Narrador", para: "Notebook ou tablet da cabine, com o PIN do narrador", url: `${origem}/narrador/${id}?rodeio=${rodeio}` },
      { nome: "Telão", para: "Tela cheia no painel de LED ou na TV", url: `${origem}/telao/${rodeio}/${id}` }, { nome: "Transmissão", para: "Fonte de navegador do OBS, em 1920 por 1080, com fundo verde", url: `${origem}/overlay/${rodeio}/${id}?chroma=green` }, { nome: "Ensaio da transmissão", para: "Mostra o fundo e o recado de conexão, para montar a cena no OBS. Não use no ar", url: `${origem}/overlay/${rodeio}/${id}?chroma=green&ensaio=1` },
    ] })),
  ];
}

// ---- Computador do parque
/** Trocado e ainda calado: a tela continua ensinando a preparar o novo até chegar o primeiro registro dele. */
export function esperaComputadorNovo({ atual, trocas }: Pick<ComputadorParque, "atual" | "trocas">): boolean {
  const ultima = trocas.at(-1);
  return atual !== null && ultima !== undefined && ultima.device_novo === atual.device_id && ultima.ultima_seq === atual.ultima_seq;
}
/** O que a pessoa roda no computador do parque: `carregar` no início do rodeio, `recuperar` depois de uma troca. */
export const comandoDoHub = (acao: "carregar" | "recuperar", rodeio: string) => `pnpm --filter @gestao-campeira/hub-lan ${acao} ${rodeio}`;
