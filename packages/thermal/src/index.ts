import extenso from "extenso";
import { centavosInteiros, formatarReais, renderizarDocumento } from "./documento.js";
import type { LinhaImpressa, PerfilBobina } from "./documento.js";

export { renderizarDocumento } from "./documento.js";
export type { LinhaImpressa, PerfilBobina } from "./documento.js";

type IdentidadeRodeio = { entidade: string; evento: string };
type Pagamento = "DINHEIRO" | "PIX" | "CARTÃO" | "CRÉDITO";
const separador = { elemento: "separador" } as const;
const texto = (texto: string): LinhaImpressa => ({ texto });

function cabecalho(rodeio: IdentidadeRodeio, titulo: string): LinhaImpressa[] {
  return [
    { texto: rodeio.entidade, centro: true },
    { texto: rodeio.evento, centro: true },
    { texto: titulo, centro: true },
    separador,
  ];
}

function valorPago(valorEmCentavos: number): bigint {
  const valor = centavosInteiros(valorEmCentavos);
  if (valor < 0n) throw new RangeError("O valor do comprovante deve ser não negativo.");
  return valor;
}

function horaDeBrasilia(iso: string): string {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    dateStyle: "short",
    timeStyle: "medium",
  }).format(new Date(iso));
}

export type DadosInscricao = IdentidadeRodeio & {
  codigo: string;
  modalidade: string;
  integrantes: readonly string[];
  posicao: number | null;
  valorCentavos: number;
  pagamento: Pagamento;
  /** Parte paga com crédito por chuva; o restante saiu na outra forma de pagamento. */
  creditoCentavos?: number;
  /** O que ainda sobra do crédito, para o competidor guardar o comprovante. */
  saldoCreditoCentavos?: number;
  origemPortal: string;
  slug: string;
  turbo?: boolean;
  recompra?: boolean;
};

/** O conteúdo do papel, sem a impressora: a bobina e a folha A4 de reserva saem das mesmas linhas. */
export function documentoInscricao(inscricao: DadosInscricao): LinhaImpressa[] {
  if (inscricao.posicao !== null && (!Number.isSafeInteger(inscricao.posicao) || inscricao.posicao < 1)) throw new RangeError("Posição de chamada inválida.");
  const portal = new URL(inscricao.origemPortal);
  if (!["https:", "http:"].includes(portal.protocol) || portal.username || portal.password) throw new RangeError("Endereço do portal inválido.");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(inscricao.slug)) throw new RangeError("Identificador do rodeio inválido.");
  const total = valorPago(inscricao.valorCentavos), credito = valorPago(inscricao.creditoCentavos ?? 0), saldo = valorPago(inscricao.saldoCreditoCentavos ?? 0);
  if (credito > total || (inscricao.pagamento === "CRÉDITO" && credito !== total) || (inscricao.pagamento !== "CRÉDITO" && credito > 0n && credito === total) || (saldo > 0n && credito !== total)) throw new RangeError("Pagamento com crédito inconsistente.");
  return [
    ...cabecalho(inscricao, inscricao.recompra ? "COMPROVANTE DE RECOMPRA" : inscricao.turbo ? "INSCRIÇÃO DE BALCÃO TURBO" : "COMPROVANTE DE INSCRIÇÃO"),
    { texto: inscricao.codigo, destaque: true, centro: true },
    texto(inscricao.modalidade),
    ...inscricao.integrantes.map((nome, indice) => texto(`${indice + 1}. ${nome}`)),
    texto(`Posição na fila: ${inscricao.posicao ?? "a definir"}`),
    texto(`Valor: ${formatarReais(total)}`),
    ...inscricao.pagamento !== "CRÉDITO" && credito > 0n ? [texto(`Crédito: ${formatarReais(credito)}`), texto(`${inscricao.pagamento}: ${formatarReais(total - credito)}`)] : [texto(`Pagamento: ${inscricao.pagamento}`)],
    ...saldo > 0n ? [texto(`Sobra de crédito: ${formatarReais(saldo)}`)] : [],
    separador,
    { elemento: "qr", destino: new URL(`/r/${inscricao.slug}`, portal).href },
  ];
}

export type DadosPremiacao = IdentidadeRodeio & {
  codigo: string;
  /** Código da equipe premiada. O recibo não leva dados pessoais. */
  inscricao: string;
  modalidade: string;
  /** Nulo na eliminação direta, que não tem forças. */
  forca: string | null;
  colocacao: number | "RACHA";
  valorCentavos: number;
  diretor: string;
  homologadoEm: string;
};

export function documentoPremiacao(premio: DadosPremiacao): LinhaImpressa[] {
  if (premio.colocacao !== "RACHA" && (!Number.isSafeInteger(premio.colocacao) || premio.colocacao < 1)) {
    throw new RangeError("Colocação do prêmio inválida.");
  }
  const valor = valorPago(premio.valorCentavos);
  const decimalExato = `${valor / 100n}.${String(valor % 100n).padStart(2, "0")}`;
  return [
    ...cabecalho(premio, "RECIBO DE PREMIAÇÃO"),
    texto(`Recibo: ${premio.codigo}`),
    texto(`Inscrição: ${premio.inscricao}`),
    texto(premio.forca === null ? premio.modalidade : `${premio.modalidade} · Força ${premio.forca}`),
    texto(premio.colocacao === "RACHA" ? "ACORDO DE RACHA" : `Colocação: ${premio.colocacao}`),
    texto(formatarReais(valor)),
    texto(extenso(decimalExato, { mode: "currency", currency: { code: "BRL" } })),
    separador,
    texto("HOMOLOGAÇÃO"),
    texto(premio.diretor),
    texto(`${horaDeBrasilia(premio.homologadoEm)} (Brasília)`),
    texto(""),
    texto("________________________"),
    texto("Assinatura do premiado"),
    texto(""),
    texto("________________________"),
    texto("Assinatura da organização"),
  ];
}

export type DadosCaixa = IdentidadeRodeio & {
  operador: string;
  abertoEm: string;
  fechadoEm: string;
  saldoInicialCentavos: number;
  /** Entradas menos saídas do turno. Quem paga prêmio em dinheiro pode fechar com total negativo. */
  totaisCentavos: Record<"DINHEIRO" | "PIX" | "CARTAO", number>;
  /** Crédito por chuva usado no balcão. Não é dinheiro e só aparece quando houve. */
  creditoCentavos?: number;
  esperadoCentavos: number;
  declaradoCentavos: number;
};

export function documentoCaixa(turno: DadosCaixa): LinhaImpressa[] {
  const esperado = centavosInteiros(turno.esperadoCentavos);
  const declarado = valorPago(turno.declaradoCentavos);
  const inicial = valorPago(turno.saldoInicialCentavos), credito = centavosInteiros(turno.creditoCentavos ?? 0);
  const dinheiro = centavosInteiros(turno.totaisCentavos.DINHEIRO);
  if (inicial + dinheiro !== esperado) throw new RangeError("O esperado do turno não confere com a abertura e o dinheiro recebido.");
  return [
    ...cabecalho(turno, "FECHAMENTO DE TURNO"),
    texto(`Operador: ${turno.operador}`),
    texto(`Abertura: ${horaDeBrasilia(turno.abertoEm)}`),
    texto(`Fechamento: ${horaDeBrasilia(turno.fechadoEm)}`),
    texto(`Dinheiro: ${formatarReais(dinheiro)}`),
    texto(`Pix: ${formatarReais(centavosInteiros(turno.totaisCentavos.PIX))}`),
    texto(`Cartão: ${formatarReais(centavosInteiros(turno.totaisCentavos.CARTAO))}`),
    ...credito !== 0n ? [texto(`Crédito por chuva: ${formatarReais(credito)}`)] : [],
    separador,
    texto(`Saldo inicial: ${formatarReais(inicial)}`),
    texto(`Esperado: ${formatarReais(esperado)}`),
    texto(`Declarado: ${formatarReais(declarado)}`),
    texto(`Diferença: ${formatarReais(declarado - esperado)}`),
    separador,
    texto(""),
    texto("________________________"),
    texto("Assinatura do operador"),
  ];
}

export function imprimirPreVoo(perfil: PerfilBobina, teste: IdentidadeRodeio & {
  referencia: string;
  solicitadoEm: string;
}): Uint8Array {
  return renderizarDocumento(perfil, [
    ...cabecalho(teste, "TICKET DE TESTE PRÉ-VOO"),
    texto(`Referência: ${teste.referencia}`),
    texto(`Bobina: ${perfil.larguraMm} mm · ${perfil.codificacao.toUpperCase()}`),
    texto(`${horaDeBrasilia(teste.solicitadoEm)} (Brasília)`),
    texto("Confira os acentos: inscrição, laço, premiação."),
    texto("Confirme a impressão no painel."),
  ]);
}
