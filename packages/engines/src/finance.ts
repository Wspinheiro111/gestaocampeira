import { centavosSchema, dateCivilSchema, utcTimestampSchema } from "@gestao-campeira/contracts";

const DIA_MS = 86_400_000;
const PONTOS_BASE = 10_000n;

function validarInteiroNaoNegativo(valor: number): void {
  if (!Number.isSafeInteger(valor) || valor < 0) throw new RangeError("Informe um inteiro não negativo.");
}

export interface PaymentWindowValidation {
  pixPermitido: boolean;
  cartaoPermitido: boolean;
  motivoBloqueioCartao?: string;
  diasAteInicio: number;
}

export function validatePaymentMethodWindow(
  rodeioDataInicioISO: string,
  agoraISO: string,
  aceitarCartaoOnline: boolean,
  cutoffDiasAntes: number,
): PaymentWindowValidation {
  validarInteiroNaoNegativo(cutoffDiasAntes);
  const inicio = Date.parse(`${dateCivilSchema.parse(rodeioDataInicioISO)}T00:00:00.000Z`);
  const agora = Date.parse(utcTimestampSchema.parse(agoraISO));
  const hojeBRT = Math.floor((agora - 3 * 3600_000) / DIA_MS);
  const diasAteInicio = inicio / DIA_MS - hojeBRT;
  if (!aceitarCartaoOnline) {
    return { pixPermitido: true, cartaoPermitido: false, motivoBloqueioCartao: "Cartão desabilitado pela organização.", diasAteInicio };
  }
  if (diasAteInicio <= cutoffDiasAntes) {
    return {
      pixPermitido: true,
      cartaoPermitido: false,
      motivoBloqueioCartao: `Vendas no cartão encerram ${cutoffDiasAntes} dias antes do rodeio. Utilize Pix.`,
      diasAteInicio,
    };
  }
  return { pixPermitido: true, cartaoPermitido: true, diasAteInicio };
}

export function calculatePaymentSplit(input: {
  valorBaseCentavos: number;
  taxaPlataformaBps: number;
  taxaGatewayCentavos: number;
  repassarTaxaCompetidor: boolean;
}) {
  const base = BigInt(centavosSchema.parse(input.valorBaseCentavos));
  const gateway = BigInt(centavosSchema.parse(input.taxaGatewayCentavos));
  validarInteiroNaoNegativo(input.taxaPlataformaBps);
  if (input.taxaPlataformaBps > Number(PONTOS_BASE)) throw new RangeError("Taxa da plataforma excede 100%.");
  const plataforma = (base * BigInt(input.taxaPlataformaBps) + PONTOS_BASE / 2n) / PONTOS_BASE;
  const taxas = plataforma + gateway;
  const bruto = input.repassarTaxaCompetidor ? base + taxas : base;
  return {
    valorBrutoCentavos: centavosSchema.parse(Number(bruto)),
    taxaPlataformaCentavos: Number(plataforma),
    taxaGatewayCentavos: input.taxaGatewayCentavos,
    valorLiquidoCtgCentavos: centavosSchema.parse(Number(bruto - taxas)),
  };
}

/**
 * Taxa prevista do provedor de pagamento: parte fixa mais percentual sobre o valor cobrado, arredondada para cima.
 * Quando o competidor paga as taxas, o percentual também incide sobre elas; por isso o cálculo parte do valor que precisa sobrar.
 */
export function estimateGatewayFee(input: { valorCentavos: number; fixoCentavos: number; percentualBps: number; repassarTaxaCompetidor: boolean }): number {
  const valor = BigInt(centavosSchema.parse(input.valorCentavos));
  const fixo = BigInt(centavosSchema.parse(input.fixoCentavos));
  validarInteiroNaoNegativo(input.percentualBps);
  if (input.percentualBps >= Number(PONTOS_BASE)) throw new RangeError("Taxa do provedor deve ser menor que 100%.");
  const percentual = BigInt(input.percentualBps);
  const paraCima = (dividendo: bigint, divisor: bigint) => (dividendo + divisor - 1n) / divisor;
  const taxa = input.repassarTaxaCompetidor
    ? paraCima((valor + fixo) * PONTOS_BASE, PONTOS_BASE - percentual) - valor
    : fixo + paraCima(valor * percentual, PONTOS_BASE);
  return centavosSchema.parse(Number(taxa));
}

export function calculatePisoComplementar(pisoMinimoCentavos: number, totalSplitOnlinePagoCentavos: number): number {
  return Math.max(0, centavosSchema.parse(pisoMinimoCentavos) - centavosSchema.parse(totalSplitOnlinePagoCentavos));
}

/** Divide um valor em partes iguais. As sobras de centavos ficam na primeira parte, para a soma ser sempre o valor inteiro. */
export function dividirEmPartesIguais(valorCentavos: number, partes: number): number[] {
  if (!Number.isSafeInteger(partes) || partes < 1) throw new RangeError("Informe pelo menos uma parte.");
  const valor = BigInt(centavosSchema.parse(valorCentavos));
  const divisor = BigInt(partes);
  return Array.from({ length: partes }, (_, indice) => Number(valor / divisor + (indice === 0 ? valor % divisor : 0n)));
}

export function calculateRachaDistribution<T extends string>(poteCentavos: number, finalistas: readonly T[]) {
  if (finalistas.length < 2 || new Set(finalistas).size !== finalistas.length) {
    throw new RangeError("O acordo de racha exige pelo menos dois finalistas distintos.");
  }
  const parcelas = dividirEmPartesIguais(poteCentavos, finalistas.length);
  return finalistas.map((inscricaoId, indice) => ({ inscricaoId, valorCentavos: parcelas[indice] ?? 0 }));
}

const MILIONESIMOS = 1_000_000;

/**
 * Valores de referência para o prêmio por percentual do arrecadado. As sobras de centavos vão para o primeiro lugar,
 * de modo que a soma das colocações é sempre igual ao pote.
 */
export function calculatePremiacaoPercentual(arrecadadoCentavos: number, percentualPote: number, distribuicao: ReadonlyMap<number, number>) {
  const fracao = (valor: bigint, percentual: number): bigint => {
    if (!Number.isFinite(percentual) || percentual < 0 || percentual > 100) throw new RangeError("Percentual do prêmio inválido.");
    return valor * BigInt(Math.round(percentual * MILIONESIMOS)) / BigInt(100 * MILIONESIMOS);
  };
  const colocacoes = [...distribuicao.entries()].sort(([a], [b]) => a - b);
  if (colocacoes.length === 0 || Math.abs(colocacoes.reduce((soma, [, percentual]) => soma + percentual, 0) - 100) > 1e-8) throw new RangeError("A distribuição do prêmio deve somar 100%.");
  const pote = fracao(BigInt(centavosSchema.parse(arrecadadoCentavos)), percentualPote);
  const valores = colocacoes.map(([colocacao, percentual]) => ({ colocacao, valor: fracao(pote, percentual) }));
  const sobra = pote - valores.reduce((soma, { valor }) => soma + valor, 0n);
  return { poteCentavos: Number(pote), colocacoes: valores.map(({ colocacao, valor }, indice) => ({ colocacao, valorCentavos: Number(indice === 0 ? valor + sobra : valor) })) };
}
