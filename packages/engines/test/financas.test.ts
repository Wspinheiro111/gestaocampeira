import { describe, expect, it } from "vitest";
import { calculatePaymentSplit, calculatePisoComplementar, calculatePremiacaoPercentual, calculateRachaDistribution, dividirEmPartesIguais, estimateGatewayFee, validatePaymentMethodWindow } from "../src/index.js";

describe("Caixa do rodeio", () => {
  it("bloqueia cartão em D-5 à meia-noite no horário de Brasília", () => {
    const inicio = "2026-12-10";
    expect(validatePaymentMethodWindow(inicio, "2026-12-05T02:59:59.999Z", true, 5)).toMatchObject({ cartaoPermitido: true, diasAteInicio: 6 });
    expect(validatePaymentMethodWindow(inicio, "2026-12-05T03:00:00.000Z", true, 5)).toMatchObject({ cartaoPermitido: false, pixPermitido: true, diasAteInicio: 5 });
  });

  it("calcula repasse e piso abatível em centavos", () => {
    const input = { valorBaseCentavos: 24000, taxaPlataformaBps: 400, taxaGatewayCentavos: 199 };
    expect(calculatePaymentSplit({ ...input, repassarTaxaCompetidor: true })).toEqual({
      valorBrutoCentavos: 25159, taxaPlataformaCentavos: 960, taxaGatewayCentavos: 199, valorLiquidoCtgCentavos: 24000,
    });
    expect(calculatePaymentSplit({ ...input, repassarTaxaCompetidor: false }).valorLiquidoCtgCentavos).toBe(22841);
    expect(calculatePisoComplementar(40000, 25001)).toBe(14999);
    expect(calculatePisoComplementar(40000, 40001)).toBe(0);
  });

  it("prevê a taxa do provedor sem deixar faltar centavo no repasse", () => {
    const cartao = { fixoCentavos: 49, percentualBps: 299 };
    expect(estimateGatewayFee({ valorCentavos: 10_000, fixoCentavos: 199, percentualBps: 0, repassarTaxaCompetidor: true })).toBe(199);
    expect(estimateGatewayFee({ valorCentavos: 10_000, ...cartao, repassarTaxaCompetidor: false })).toBe(348);
    expect(estimateGatewayFee({ valorCentavos: 0, fixoCentavos: 0, percentualBps: 299, repassarTaxaCompetidor: true })).toBe(0);
    for (let valor = 1; valor <= 60_000; valor += 37) {
      const taxa = estimateGatewayFee({ valorCentavos: valor, ...cartao, repassarTaxaCompetidor: true });
      const cobrado = valor + taxa, retido = 49 + (cobrado * 299) / 10_000;
      expect(cobrado - retido).toBeGreaterThanOrEqual(valor);
      // Um centavo a menos já não cobriria o repasse: o competidor não paga além do necessário.
      expect(cobrado - 1 - (49 + ((cobrado - 1) * 299) / 10_000)).toBeLessThan(valor);
    }
    expect(() => estimateGatewayFee({ valorCentavos: 100, fixoCentavos: 0, percentualBps: 10_000, repassarTaxaCompetidor: true })).toThrow(RangeError);
    expect(() => estimateGatewayFee({ valorCentavos: 100, fixoCentavos: 0, percentualBps: 1.5, repassarTaxaCompetidor: true })).toThrow(RangeError);
  });

  it("destina o resto ao primeiro finalista e conserva o pote", () => {
    const cotas = calculateRachaDistribution(100000, ["a", "b", "c"]);
    expect(cotas.map(({ valorCentavos }) => valorCentavos)).toEqual([33334, 33333, 33333]);
    expect(cotas.reduce((soma, { valorCentavos }) => soma + valorCentavos, 0)).toBe(100000);
  });

  it("divide a inscrição entre os integrantes sem criar nem perder centavo", () => {
    expect(dividirEmPartesIguais(25001, 2)).toEqual([12501, 12500]);
    expect(dividirEmPartesIguais(2, 4)).toEqual([2, 0, 0, 0]);
    expect(dividirEmPartesIguais(9_007_199_254_740_991, 1)).toEqual([9_007_199_254_740_991]);
    for (let valor = 0; valor < 500; valor += 1) for (let partes = 1; partes <= 10; partes += 1) expect(dividirEmPartesIguais(valor, partes).reduce((soma, parte) => soma + parte, 0)).toBe(valor);
    expect(() => dividirEmPartesIguais(100, 0)).toThrow(RangeError);
    expect(() => dividirEmPartesIguais(10.5, 2)).toThrow();
  });

  it("distribui o percentual do arrecadado sem criar nem perder centavo", () => {
    const partes = new Map([[2, 30], [1, 50], [3, 20]]);
    expect(calculatePremiacaoPercentual(100001, 50, partes)).toEqual({ poteCentavos: 50000, colocacoes: [{ colocacao: 1, valorCentavos: 25000 }, { colocacao: 2, valorCentavos: 15000 }, { colocacao: 3, valorCentavos: 10000 }] });
    for (let arrecadado = 0; arrecadado < 5_000; arrecadado += 7) {
      const { poteCentavos, colocacoes } = calculatePremiacaoPercentual(arrecadado, 33.33, new Map([[1, 33.34], [2, 33.33], [3, 33.33]]));
      expect(poteCentavos).toBeLessThanOrEqual(arrecadado);
      expect(colocacoes.reduce((soma, { valorCentavos }) => soma + valorCentavos, 0)).toBe(poteCentavos);
    }
    expect(() => calculatePremiacaoPercentual(1000, 50, new Map([[1, 60], [2, 30]]))).toThrow("100%");
    expect(() => calculatePremiacaoPercentual(1000, 101, new Map([[1, 100]]))).toThrow("Percentual");
  });
});
