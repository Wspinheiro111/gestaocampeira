import { describe, expect, it } from "vitest";
import { dividirEmCobrancas, parcelarNoCartao, precoComTaxas, precoDoLote, situacaoDoPagamento, somarMeses, valorDaParte, valorQueRestou, vencimentosMensais } from "../src/index.js";

const PIX = { fixoCentavos: 199, percentualBps: 0 }, CARTAO = { fixoCentavos: 49, percentualBps: 349 };
const soma = (valores: readonly number[]) => valores.reduce((total, valor) => total + valor, 0);

describe("lotes", () => {
  const lotes = [{ ate: "2027-01-10", valor_centavos: 10_000 }, { ate: "2027-02-10", valor_centavos: 12_000 }];
  it("vale até o fim do último dia e no dia seguinte passa ao próximo preço", () => {
    expect(precoDoLote(15_000, lotes, "2027-01-10")).toEqual({ valorCentavos: 10_000, ate: "2027-01-10", proximoCentavos: 12_000 });
    expect(precoDoLote(15_000, lotes, "2027-01-11")).toEqual({ valorCentavos: 12_000, ate: "2027-02-10", proximoCentavos: 15_000 });
    expect(precoDoLote(15_000, lotes, "2027-02-11")).toEqual({ valorCentavos: 15_000, ate: null, proximoCentavos: null });
    expect(precoDoLote(15_000, [], "2027-02-11").valorCentavos).toBe(15_000);
  });
});

describe("partes", () => {
  it("dividem o preço sem perder nem criar centavo", () => {
    for (const total of [2, 3, 4, 6, 7, 10]) expect(soma(Array.from({ length: total }, (_, i) => valorDaParte(10_001, i + 1, total)))).toBe(10_001);
    expect(valorDaParte(10_001, null, null)).toBe(10_001);
    expect(() => valorDaParte(10_001, 4, 3)).toThrow(RangeError);
  });
  it("só dão a inscrição por paga quando todas entraram", () => {
    const parte = (numero: number, status: string) => ({ parcela_numero: numero, parcela_total: 3, origem: "ONLINE", status, valor_bruto_centavos: 3600 });
    expect(situacaoDoPagamento(10_000, [parte(1, "PENDENTE"), parte(2, "PENDENTE"), parte(3, "PENDENTE")])).toMatchObject({ status: "PENDENTE", faltaCentavos: 10_000, pagas: 0, total: 3 });
    const incompleta = situacaoDoPagamento(10_000, [parte(1, "PAGO"), parte(2, "PENDENTE"), parte(3, "CANCELADO")]);
    expect(incompleta).toMatchObject({ status: "PARCIAL", pagas: 1, total: 3 });
    expect(incompleta.pagoCentavos + incompleta.faltaCentavos).toBe(10_000);
    expect(situacaoDoPagamento(10_000, [parte(1, "PAGO"), parte(2, "PAGO"), parte(3, "PAGO")])).toMatchObject({ status: "PAGO", faltaCentavos: 0 });
    // A diferença recebida no balcão fecha a conta pelo valor da inscrição, sem as taxas da internet.
    expect(situacaoDoPagamento(10_000, [parte(1, "PAGO"), { parcela_numero: null, parcela_total: null, origem: "SECRETARIA", status: "PAGO", valor_bruto_centavos: incompleta.faltaCentavos }])).toMatchObject({ status: "PAGO", faltaCentavos: 0, pagoCentavos: 10_000 });
    expect(situacaoDoPagamento(10_000, [parte(1, "ESTORNADO"), parte(2, "PAGO"), parte(3, "PAGO")]).status).toBe("PARCIAL");
  });
  it("contam o que restou depois das devoluções, sem as taxas da internet e sem tirar a equipe da prova", () => {
    const parte = (numero: number, status: string, estornado_centavos = 0) => ({ parcela_numero: numero, parcela_total: 2, origem: "ONLINE", status, valor_bruto_centavos: 5_300, estornado_centavos });
    const balcao = { parcela_numero: null, parcela_total: null, origem: "SECRETARIA", status: "PAGO", valor_bruto_centavos: 5_000 };
    expect(valorQueRestou(10_000, [parte(1, "PAGO"), parte(2, "PAGO")])).toBe(10_000);
    expect(valorQueRestou(10_000, [parte(1, "PAGO"), parte(2, "ESTORNADO")])).toBe(5_000);
    expect(valorQueRestou(10_000, [parte(1, "PAGO"), parte(2, "PAGO"), balcao])).toBe(15_000);
    // Devolver só a taxa não mexe no preço; daí em diante cada centavo devolvido conta.
    expect(valorQueRestou(10_000, [parte(1, "PAGO", 300), parte(2, "PAGO", 1_300)])).toBe(9_000);
    expect(valorQueRestou(10_000, [parte(1, "PAGO", 5_300)])).toBe(0);
    expect(situacaoDoPagamento(10_000, [parte(1, "PAGO"), parte(2, "PAGO", 1_300)])).toMatchObject({ status: "PAGO", faltaCentavos: 0 });
  });
});

describe("vencimentos mensais", () => {
  it("caem no mesmo dia ou no último do mês, inclusive na virada do ano", () => {
    expect(somarMeses("2026-12-31", 2)).toBe("2027-02-28");
    expect(somarMeses("2027-12-31", 2)).toBe("2028-02-29");
    expect(vencimentosMensais("2026-12-31", 3, "2027-03-01")).toEqual(["2026-12-31", "2027-01-31", "2027-02-28"]);
  });
  it("não são oferecidos quando a última parcela passaria do limite", () => { expect(vencimentosMensais("2027-01-10", 3, "2027-03-09")).toBeNull(); expect(vencimentosMensais("2027-01-10", 3, "2027-03-10")).toHaveLength(3); });
});

describe("taxas de cada forma", () => {
  const base = { valorBaseCentavos: 24_001, taxaPlataformaBps: 400 };
  it("cobra uma taxa de Pix por código e entrega ao CTG o preço inteiro", () => {
    const partes = dividirEmCobrancas({ ...base, taxas: PIX, repassarTaxaCompetidor: true, partes: 3 }) ?? [];
    expect(partes).toHaveLength(3);
    expect(soma(partes.map(({ valorLiquidoCtgCentavos }) => valorLiquidoCtgCentavos))).toBe(24_001);
    expect(soma(partes.map(({ taxaGatewayCentavos }) => taxaGatewayCentavos))).toBe(3 * 199);
    for (const parte of partes) expect(parte.valorBrutoCentavos).toBe(parte.valorLiquidoCtgCentavos + parte.taxaPlataformaCentavos + parte.taxaGatewayCentavos);
  });
  it("não divide quando a parte fica pequena demais para o provedor", () => { expect(dividirEmCobrancas({ valorBaseCentavos: 1200, taxaPlataformaBps: 0, taxas: PIX, repassarTaxaCompetidor: false, partes: 3 })).toBeNull(); });
  it("no cartão todas as parcelas são iguais, fecham a conta e o CTG nunca recebe menos", () => {
    for (const repassarTaxaCompetidor of [true, false]) for (let valor = 6001; valor < 60_000; valor += 997) for (let parcelas = 2; parcelas <= 6; parcelas += 1) {
      const entrada = { valorBaseCentavos: valor, taxaPlataformaBps: 400, taxas: CARTAO, repassarTaxaCompetidor }, parcela = parcelarNoCartao({ ...entrada, parcelas });
      if (!parcela) continue;
      const { valorBrutoCentavos, valorLiquidoCtgCentavos, taxaPlataformaCentavos, taxaGatewayCentavos } = parcela;
      expect(valorBrutoCentavos).toBe(valorLiquidoCtgCentavos + taxaPlataformaCentavos + taxaGatewayCentavos);
      expect(taxaPlataformaCentavos).toBeGreaterThanOrEqual(0);
      if (repassarTaxaCompetidor) expect(valorLiquidoCtgCentavos * parcelas).toBeGreaterThanOrEqual(valor);
      expect(valorBrutoCentavos * parcelas - (precoComTaxas(entrada)?.valorBrutoCentavos ?? 0)).toBeLessThan(3 * parcelas);
    }
    expect(() => parcelarNoCartao({ ...base, taxas: CARTAO, repassarTaxaCompetidor: true, parcelas: 7 })).toThrow(RangeError);
  });
});
