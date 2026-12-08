import { describe, expect, it } from "vitest";
import { calculatePaymentSplit, calculatePisoComplementar, calculateRachaDistribution, validatePaymentMethodWindow } from "../src/index.js";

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

  it("destina o resto ao primeiro finalista e conserva o pote", () => {
    const cotas = calculateRachaDistribution(100000, ["a", "b", "c"]);
    expect(cotas.map(({ valorCentavos }) => valorCentavos)).toEqual([33334, 33333, 33333]);
    expect(cotas.reduce((soma, { valorCentavos }) => soma + valorCentavos, 0)).toBe(100000);
  });
});
