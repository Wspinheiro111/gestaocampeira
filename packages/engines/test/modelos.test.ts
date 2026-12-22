import { armadasDaEquipePorVolta, modalidadeCadastroSchema } from "@gestao-campeira/contracts";
import { expect, it } from "vitest";
import { FONTE_MODELOS, MODELOS_MODALIDADE } from "../src/index.js";

const modelo = (codigo: string) => {
  const encontrado = MODELOS_MODALIDADE.find((item) => item.codigo === codigo);
  if (!encontrado) throw new Error(`Modelo ausente: ${codigo}`);
  return encontrado;
};

it("oferece modelos que passam nas mesmas travas do cadastro manual", () => {
  expect(MODELOS_MODALIDADE.length).toBeGreaterThan(20);
  expect(new Set(MODELOS_MODALIDADE.map(({ codigo }) => codigo)).size).toBe(MODELOS_MODALIDADE.length);
  expect(new Set(MODELOS_MODALIDADE.map(({ modalidade }) => modalidade.nome)).size).toBe(MODELOS_MODALIDADE.length);
  for (const { codigo, modalidade, regulamento, confirmar } of MODELOS_MODALIDADE) {
    const lido = modalidadeCadastroSchema.safeParse(modalidade);
    expect(lido.success ? [] : lido.error.issues, codigo).toEqual([]);
    expect(regulamento.artigos.length, codigo).toBeGreaterThan(0);
    expect(confirmar, codigo).toContain("Valores de inscrição");
    // Valor nunca é inventado pelo modelo: o organizador informa.
    expect([modalidade.valor_online_centavos, modalidade.valor_balcao_centavos, modalidade.valor_recompra_centavos], codigo).toEqual([0, 0, null]);
    const { regras } = modalidade;
    const maior = Math.max(0, ...regras.forcas.map(({ max_armadas }) => max_armadas));
    if (regras.modo_avaliacao === "ACUMULATIVO_FORCAS") expect(maior, codigo).toBe(armadasDaEquipePorVolta(regras, modalidade.tamanho_equipe) * regras.voltas_classificatorias);
  }
  expect(FONTE_MODELOS.url).toMatch(/^https:\/\/www\.mtg\.org\.br\//);
});

it("traduz as faixas do regulamento em elegibilidade, com quem pode subir ou descer", () => {
  const faixa = (codigo: string) => modelo(codigo).modalidade.categorias.map(({ genero, idade_min, idade_max }) => [genero, idade_min, idade_max]);
  expect(faixa("LACO_PEAO")).toEqual([]);
  expect(faixa("LACO_PIA")).toEqual([["M", null, 11]]);
  expect(faixa("LACO_GURI")).toEqual([["M", null, 14]]);
  expect(faixa("LACO_PRENDA")).toEqual([["F", null, null]]);
  expect(faixa("LACO_VETERANO")).toEqual([[null, 60, null]]);
  expect(faixa("VACA_PIAZITO")).toEqual([["M", null, 10]]);
  expect(modelo("VACA_BONEQUINHA").modalidade.categorias[0]?.distancia_raia_metros).toBe(1);
  expect(modelo("VACA_PRENDINHA").modalidade.categorias[0]?.distancia_raia_metros).toBe(2);
  for (const { codigo, modalidade } of MODELOS_MODALIDADE) for (const categoria of modalidade.categorias) {
    if (categoria.idade_max !== null && categoria.idade_max < 18) expect(categoria.exige_responsavel_menor, codigo).toBe(1);
  }
});

it("deixa a recompra desligada no duelo, porque o regulamento a condiciona ao encontro regional", () => {
  const duelo = modelo("DUELO_INDIVIDUAL");
  expect(duelo.modalidade).toMatchObject({ permite_recompra: 0, max_recompras: 0, valor_recompra_centavos: null });
  expect(duelo.modalidade.regras.eliminacao_direta?.volta_corte_recompra).toBe(0);
  expect(duelo.regulamento.artigos).toContain("Art. 82");
  expect(duelo.confirmar[0]).toMatch(/Recompra/);
});
