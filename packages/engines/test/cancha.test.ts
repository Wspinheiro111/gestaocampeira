import { expect, it } from "vitest";
import type { TiroDeLacoConfig } from "@gestao-campeira/contracts";
import { avaliarMataMata, resolveNextPointer, TiroDeLacoEngine, VacaParadaEngine } from "../src/index.js";
import type { Armada } from "../src/index.js";

const config: TiroDeLacoConfig = {
  modo_avaliacao: "ELIMINACAO_DIRETA",
  armadas_por_volta: 3,
  armadas_por_integrante: [2, 1],
  voltas_classificatorias: 2,
  forcas: [],
  eliminacao_direta: {
    min_armadas_por_volta_para_seguir: 1,
    volta_corte_recompra: 1,
    regras_por_volta: [{ numero_volta: 2, min_armadas_para_seguir: 2 }],
  },
  desempate: "MATA_MATA_MORTE_SUBITA",
  permite_acordo_racha: false,
  premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { 1: 10000 } },
};

const umaPositiva: Armada[] = [
  { competidor_id: "a", numero_tentativa: 1, resultado_binario: "POSITIVA", is_superseded: 0 },
  { competidor_id: "a", numero_tentativa: 2, resultado_binario: "NEGATIVA", is_superseded: 0 },
  { competidor_id: "b", numero_tentativa: 1, resultado_binario: "NEGATIVA", is_superseded: 0 },
];

it("aplica mínimos distintos às mesmas três armadas da dupla", () => {
  const engine = new TiroDeLacoEngine(config);
  const outroRodeio = new TiroDeLacoEngine({
    ...config, eliminacao_direta: { min_armadas_por_volta_para_seguir: 2, volta_corte_recompra: 1 },
  });
  expect(engine.avaliarVolta(["a", "b"], umaPositiva, 1).classificacao).toBe("CLASSIFICA");
  expect(outroRodeio.avaliarVolta(["a", "b"], umaPositiva, 1).classificacao).toBe("NAO_CLASSIFICA");
  expect(engine.avaliarVolta(["a", "b"], umaPositiva, 2).classificacao).toBe("NAO_CLASSIFICA");
  const segundaPositiva: Armada = { competidor_id: "b", numero_tentativa: 1, resultado_binario: "POSITIVA", is_superseded: 0 };
  expect(engine.avaliarVolta(["a", "b"], [...umaPositiva.slice(0, 2), segundaPositiva], 2).classificacao).toBe("CLASSIFICA");
});

it("distingue mínimo por laçador do mínimo pela soma da equipe", () => {
  const engine = new TiroDeLacoEngine({
    ...config, eliminacao_direta: { min_armadas_por_volta_para_seguir: 1, volta_corte_recompra: 1, criterio_positivas: "POR_LACADOR" },
  });
  expect(engine.avaliarVolta(["a", "b"], umaPositiva, 1).classificacao).toBe("NAO_CLASSIFICA");
});

it("ignora versões substituídas e não consome armada repetida", () => {
  const engine = new TiroDeLacoEngine(config);
  const primeiraPositiva = umaPositiva[0];
  if (!primeiraPositiva) throw new Error("Fixture sem armada.");
  const armadas: Armada[] = [
    { ...primeiraPositiva, is_superseded: 1 },
    { ...primeiraPositiva, resultado_binario: "REPETICAO" },
    { ...primeiraPositiva, numero_tentativa: 2 },
  ];
  const previa = engine.avaliarVolta(["a", "b"], armadas, 1);
  expect(previa).toMatchObject({ positivas: 1, concluida: false, classificacao: "AGUARDANDO" });
  expect(resolveNextPointer(previa.membros)).toMatchObject({ ordem_membro_atual: 1, numero_tentativa: 3 });
});

it("volta ao mata-mata se todos erraram e respeita o corte de recompra", () => {
  const finalistas = ["a", "b", "c"].map((inscricao_id) => ({ inscricao_id, positivas: 0 }));
  expect(avaliarMataMata(finalistas)).toEqual({ status: "REPETIR_RODADA_TODOS_ERRARAM", finalistas: ["a", "b", "c"] });
  const engine = new TiroDeLacoEngine(config);
  const recompra = { eliminada: true, habilitada: true, porteiraFechada: false, numeroVolta: 1, recompras: 0, maxRecompras: 1 };
  expect(engine.permiteRecompra(recompra)).toBe(true);
  expect(engine.permiteRecompra({ ...recompra, recompras: 1 })).toBe(false);
  expect(engine.permiteRecompra({ ...recompra, numeroVolta: 2 })).toBe(false);
});

it("apura a série individual de Vaca Parada e sugere a força ao concluir", () => {
  const engine = new VacaParadaEngine({
    modo_avaliacao: "ACUMULATIVO_FORCAS",
    armadas_por_volta: 5,
    voltas_classificatorias: 1,
    forcas: [{ nome: "A", min_armadas: 4, max_armadas: 5 }],
    desempate: "MATA_MATA_MORTE_SUBITA",
    permite_acordo_racha: false,
    premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { 1: 10000 } },
  });
  const cinco: Armada[] = Array.from({ length: 5 }, (_, i) => ({
    competidor_id: "a", numero_tentativa: i + 1, resultado_binario: i < 4 ? "POSITIVA" : "NEGATIVA", is_superseded: 0,
  }));
  expect(engine.sugerirForca([engine.avaliarVolta(["a"], cinco.slice(0, 4), 1)])).toBeNull();
  expect(engine.sugerirForca([engine.avaliarVolta(["a"], cinco, 1)])).toBe("A");
});
