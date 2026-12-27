import { describe, expect, it } from "vitest";
import { canchaCadastroSchema, categoriaCadastroSchema, modalidadeCadastroSchema } from "../src/index.js";

const regras = {
  modo_avaliacao: "ACUMULATIVO_FORCAS", armadas_por_volta: 1, voltas_classificatorias: 4, forcas: [{ nome: "A", min_armadas: 7, max_armadas: 8 }],
  desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: true, premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { "1": 50000 } },
};
const eliminacao = { ...regras, modo_avaliacao: "ELIMINACAO_DIRETA", forcas: [], voltas_classificatorias: 3, eliminacao_direta: { min_armadas_por_volta_para_seguir: 1, volta_corte_recompra: 1 } };
const dupla = {
  nome: "Laço Dupla", cancha_padrao_id: null, tipo_motor: "TIRO_DE_LACO", tamanho_equipe: 2, valor_online_centavos: 24000, valor_balcao_centavos: 26000,
  permite_recompra: 0, max_recompras: 0, valor_recompra_centavos: null, permite_inscricao_porteira_aberta: 1, intervalo_minimo_descanso: 4, ordem_exibicao: 1, regras, categorias: [], lotes: [],
};
const duelo = { ...dupla, nome: "Duelo", tamanho_equipe: 1, permite_recompra: 1, max_recompras: 1, valor_recompra_centavos: 15000, regras: eliminacao };
const categoria = { nome: "Guri", idade_min: null, idade_max: 14, genero: "M", exige_responsavel_menor: 1, distancia_raia_metros: null, valor_override_centavos: null };
const erros = (entrada: unknown) => {
  const lido = modalidadeCadastroSchema.safeParse(entrada);
  return lido.success ? [] : lido.error.issues.map(({ path }) => path.join("."));
};

describe("Cadastro de canchas e modalidades", () => {
  it("aceita as configurações que o sistema sabe apurar", () => {
    expect(erros(dupla)).toEqual([]);
    expect(erros(duelo)).toEqual([]);
    expect(erros({ ...dupla, categorias: [categoria, { ...categoria, nome: "Guria", genero: "F" }] })).toEqual([]);
    // Três laçadores com armadas diferentes: a soma é o total da equipe na volta.
    expect(erros({ ...dupla, tamanho_equipe: 3, regras: { ...regras, armadas_por_volta: 4, armadas_por_integrante: [1, 1, 2], forcas: [{ nome: "A", min_armadas: 12, max_armadas: 16 }] } })).toEqual([]);
  });
  it("recusa o que ficaria travado no dia da prova", () => {
    expect(erros({ ...dupla, tipo_motor: "GINETEADA" })).toEqual(["tipo_motor"]);
    expect(erros({ ...dupla, tipo_motor: "VACA_PARADA" })).toEqual(["tamanho_equipe"]);
    expect(erros({ ...dupla, regras: { ...regras, desempate: "REDUCAO_RAIA" } })).toEqual(["regras.desempate"]);
    expect(erros({ ...dupla, tamanho_equipe: 1 })).toEqual(["regras.forcas.0.max_armadas"]);
    expect(erros({ ...dupla, regras: { ...regras, armadas_por_volta: 4, armadas_por_integrante: [1, 1, 2] } })).toEqual(["regras.armadas_por_integrante"]);
  });
  it("recusa eliminação impossível e recompra incoerente", () => {
    const comEliminacao = (mudancas: object) => ({ ...duelo, regras: { ...eliminacao, eliminacao_direta: { ...eliminacao.eliminacao_direta, ...mudancas } } });
    expect(erros(comEliminacao({ min_armadas_por_volta_para_seguir: 2 }))).toEqual(["regras.eliminacao_direta.min_armadas_por_volta_para_seguir"]);
    expect(erros(comEliminacao({ regras_por_volta: [{ numero_volta: 2, min_armadas_para_seguir: 2 }] }))).toEqual(["regras.eliminacao_direta.regras_por_volta.0.min_armadas_para_seguir"]);
    expect(erros(comEliminacao({ volta_corte_recompra: 4 }))).toEqual(["regras.eliminacao_direta.volta_corte_recompra"]);
    expect(erros(comEliminacao({ volta_corte_recompra: 0 }))).toEqual(["regras.eliminacao_direta.volta_corte_recompra"]);
    expect(erros({ ...duelo, max_recompras: 0, valor_recompra_centavos: null })).toEqual(["max_recompras", "valor_recompra_centavos"]);
    expect(erros({ ...duelo, permite_recompra: 0 })).toEqual(["max_recompras", "valor_recompra_centavos", "regras.eliminacao_direta.volta_corte_recompra"]);
    expect(erros({ ...dupla, permite_recompra: 1, max_recompras: 1, valor_recompra_centavos: 100 })).toEqual(["permite_recompra"]);
    // Por laçador, o limite é de quem tem menos armadas na volta.
    const porLacador = { ...duelo, tamanho_equipe: 2, regras: { ...eliminacao, armadas_por_volta: 3, armadas_por_integrante: [1, 2], eliminacao_direta: { ...eliminacao.eliminacao_direta, min_armadas_por_volta_para_seguir: 2, criterio_positivas: "POR_LACADOR" } } };
    expect(erros(porLacador)).toEqual(["regras.eliminacao_direta.min_armadas_por_volta_para_seguir"]);
  });
  it("normaliza o código da cancha e recusa categorias contraditórias", () => {
    expect(canchaCadastroSchema.parse({ nome: " Principal ", codigo: " vp " })).toEqual({ nome: "Principal", codigo: "VP" });
    for (const codigo of ["", "C-1", "CANCHA1", "Ç1"]) expect(canchaCadastroSchema.safeParse({ nome: "Principal", codigo }).success, codigo).toBe(false);
    expect(categoriaCadastroSchema.safeParse({ ...categoria, idade_min: 15 }).success).toBe(false);
    expect(erros({ ...dupla, categorias: [categoria, { ...categoria, nome: "GURI" }] })).toEqual(["categorias"]);
  });
});

it("só aceita lotes em ordem de data", () => {
  const lote = (ate: string, valor_centavos: number) => ({ ate, valor_centavos }), aceita = (lotes: unknown) => modalidadeCadastroSchema.safeParse({ ...dupla, lotes }).success;
  expect(aceita([lote("2027-01-10", 20000), lote("2027-02-10", 22000)])).toBe(true);
  expect(aceita([lote("2027-02-10", 20000), lote("2027-01-10", 22000)])).toBe(false);
  expect(aceita([lote("2027-01-10", 20000), lote("2027-01-10", 22000)])).toBe(false);
  expect(aceita([lote("2027-02-31", 20000)])).toBe(false);
  expect(aceita(Array.from({ length: 6 }, (_, i) => lote(`2027-0${i + 1}-10`, 20000 + i)))).toBe(false);
  expect(aceita(undefined)).toBe(false);
});
