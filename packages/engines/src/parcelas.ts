import { dateCivilSchema, MAXIMO_PARCELAS, type LotePreco } from "@gestao-campeira/contracts";
import { calculatePaymentSplit, dividirEmPartesIguais, estimateGatewayFee } from "./finance.js";

/** Menor parte que vale cobrar: abaixo disso a taxa fixa come o pagamento e o provedor recusa a cobrança. */
export const PARTE_MINIMA_CENTAVOS = 500;

/** Preço da internet no dia civil informado: o primeiro lote que ainda não terminou ou, depois do último, o preço normal. */
export function precoDoLote(valorOnlineCentavos: number, lotes: readonly LotePreco[], diaCivil: string): { valorCentavos: number; ate: string | null; proximoCentavos: number | null } {
  const indice = lotes.findIndex(({ ate }) => diaCivil <= ate), lote = lotes[indice];
  return lote ? { valorCentavos: lote.valor_centavos, ate: lote.ate, proximoCentavos: lotes[indice + 1]?.valor_centavos ?? valorOnlineCentavos } : { valorCentavos: valorOnlineCentavos, ate: null, proximoCentavos: null };
}

/** Quanto do preço combinado cabe a esta parte. Sai só do valor da inscrição, para a nuvem e o Hub chegarem ao mesmo número. */
export function valorDaParte(valorDevidoCentavos: number, numero: number | null, total: number | null): number {
  if (numero === null || total === null) return valorDevidoCentavos;
  const valor = dividirEmPartesIguais(valorDevidoCentavos, total)[numero - 1];
  if (valor === undefined) throw new RangeError("Parte fora do plano de pagamento.");
  return valor;
}

export interface ParteDoPagamento { parcela_numero: number | null; parcela_total: number | null; origem: string; status: string; valor_bruto_centavos: number; estornado_centavos?: number }
/** Soma o que já entrou para a inscrição. O que veio do balcão conta pelo valor recebido; o da internet, pela parte do preço, sem as taxas. */
export function situacaoDoPagamento(valorDevidoCentavos: number, lancamentos: readonly ParteDoPagamento[]): { pagoCentavos: number; faltaCentavos: number; pagas: number; total: number; status: "PENDENTE" | "PARCIAL" | "PAGO" } {
  const pagos = lancamentos.filter(({ status }) => status === "PAGO"), online = lancamentos.filter(({ origem }) => origem === "ONLINE");
  const pagoCentavos = pagos.reduce((soma, item) => soma + (item.origem === "ONLINE" ? valorDaParte(valorDevidoCentavos, item.parcela_numero, item.parcela_total) : item.valor_bruto_centavos), 0);
  const faltaCentavos = Math.max(0, valorDevidoCentavos - pagoCentavos);
  return { pagoCentavos, faltaCentavos, pagas: online.filter(({ status }) => status === "PAGO").length, total: Math.max(1, ...online.map(({ parcela_total }) => parcela_total ?? 1)), status: pagos.length === 0 ? "PENDENTE" : faltaCentavos === 0 ? "PAGO" : "PARCIAL" };
}
/** Do que entrou, quanto continua com a entidade depois das devoluções, inclusive as de só um pedaço. O que resta de uma parte da internet nunca vale mais do que a parte do preço. */
export function valorQueRestou(valorDevidoCentavos: number, lancamentos: readonly ParteDoPagamento[]): number {
  return lancamentos.filter(({ status }) => status === "PAGO").reduce((soma, item) => {
    const restante = Math.max(0, item.valor_bruto_centavos - (item.estornado_centavos ?? 0));
    return soma + (item.origem === "ONLINE" ? Math.min(restante, valorDaParte(valorDevidoCentavos, item.parcela_numero, item.parcela_total)) : restante);
  }, 0);
}

/** Mesmo dia nos meses seguintes. Quando o mês não tem o dia, vale o último dele. */
export function somarMeses(diaCivil: string, meses: number): string {
  const [ano = 0, mes = 1, dia = 1] = dateCivilSchema.parse(diaCivil).split("-").map(Number);
  const ultimo = new Date(Date.UTC(ano, mes + meses, 0));
  return `${ultimo.toISOString().slice(0, 8)}${String(Math.min(dia, ultimo.getUTCDate())).padStart(2, "0")}`;
}
/** Vencimentos mensais a partir do primeiro. Nulo quando a última parcela passaria do limite: a inscrição precisa estar paga antes do sorteio. */
export function vencimentosMensais(primeiro: string, parcelas: number, limite: string): string[] | null {
  const vencimentos = Array.from({ length: parcelas }, (_, indice) => somarMeses(primeiro, indice));
  return (vencimentos.at(-1) ?? primeiro) <= limite ? vencimentos : null;
}

export interface TaxasDoProvedor { fixoCentavos: number; percentualBps: number }
export type ValorDaParte = ReturnType<typeof calculatePaymentSplit>;
type EntradaPreco = { valorBaseCentavos: number; taxaPlataformaBps: number; taxas: TaxasDoProvedor; repassarTaxaCompetidor: boolean };
/** Preço de uma cobrança: base, comissão e taxa prevista do provedor. Nulo quando o CTG paga as taxas e elas comem o valor inteiro. */
export function precoComTaxas(input: EntradaPreco): ValorDaParte | null {
  const { taxaPlataformaBps, repassarTaxaCompetidor, valorBaseCentavos } = input;
  const semProvedor = calculatePaymentSplit({ valorBaseCentavos, taxaPlataformaBps, taxaGatewayCentavos: 0, repassarTaxaCompetidor });
  const taxaGatewayCentavos = estimateGatewayFee({ valorCentavos: semProvedor.valorBrutoCentavos, ...input.taxas, repassarTaxaCompetidor });
  if (!repassarTaxaCompetidor && semProvedor.taxaPlataformaCentavos + taxaGatewayCentavos >= valorBaseCentavos) return null;
  return calculatePaymentSplit({ valorBaseCentavos, taxaPlataformaBps, taxaGatewayCentavos, repassarTaxaCompetidor });
}
/** Divide o preço em cobranças separadas, e cada uma paga a própria taxa do provedor. Nulo quando alguma parte não vale a cobrança. */
export function dividirEmCobrancas(input: EntradaPreco & { partes: number }): ValorDaParte[] | null {
  const partes = dividirEmPartesIguais(input.valorBaseCentavos, input.partes).map((valorBaseCentavos) => precoComTaxas({ ...input, valorBaseCentavos }));
  const validas = partes.filter((parte): parte is ValorDaParte => parte !== null && parte.valorBrutoCentavos >= PARTE_MINIMA_CENTAVOS);
  return validas.length === input.partes ? validas : null;
}
/**
 * Cartão parcelado: o provedor cobra parcelas iguais e repassa o mesmo valor em cada uma, então aqui todas são iguais.
 * O arredondamento é para cima: com a taxa repassada, o CTG nunca recebe menos do que o preço combinado.
 */
export function parcelarNoCartao(input: EntradaPreco & { parcelas: number }): ValorDaParte | null {
  if (!Number.isSafeInteger(input.parcelas) || input.parcelas < 2 || input.parcelas > MAXIMO_PARCELAS) throw new RangeError(`Use de 2 a ${MAXIMO_PARCELAS} parcelas.`);
  const inteiro = precoComTaxas(input), porParcela = (valor: number) => Math.ceil(valor / input.parcelas);
  if (!inteiro || porParcela(inteiro.valorBrutoCentavos) < PARTE_MINIMA_CENTAVOS) return null;
  const taxaGatewayCentavos = porParcela(inteiro.taxaGatewayCentavos);
  if (input.repassarTaxaCompetidor) {
    const valorLiquidoCtgCentavos = porParcela(inteiro.valorLiquidoCtgCentavos), valorBrutoCentavos = Math.max(porParcela(inteiro.valorBrutoCentavos), valorLiquidoCtgCentavos + taxaGatewayCentavos);
    return { valorBrutoCentavos, taxaGatewayCentavos, valorLiquidoCtgCentavos, taxaPlataformaCentavos: valorBrutoCentavos - taxaGatewayCentavos - valorLiquidoCtgCentavos };
  }
  const valorBrutoCentavos = porParcela(inteiro.valorBrutoCentavos), taxaPlataformaCentavos = porParcela(inteiro.taxaPlataformaCentavos);
  const valorLiquidoCtgCentavos = valorBrutoCentavos - taxaGatewayCentavos - taxaPlataformaCentavos;
  return valorLiquidoCtgCentavos > 0 ? { valorBrutoCentavos, taxaGatewayCentavos, taxaPlataformaCentavos, valorLiquidoCtgCentavos } : null;
}
