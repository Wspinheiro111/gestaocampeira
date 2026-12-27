import { describe, expect, it } from "vitest";
import { cnpjSchema, cnpjValido, entidadeCadastroSchema } from "../src/index.js";

const entidade = { nome_entidade: "CTG Teste", slug: "ctg-teste", cnpj: null, regiao_tradicionalista: null, cidade: "São Borja", uf: "RS", modelo_cobranca_padrao: "SPLIT_COM_PISO", piso_minimo_rodeio_centavos: 40000, taxa_split_padrao_bps: 400, repassar_taxa_competidor: 1 };
const erros = (mudancas: object) => {
  const lido = entidadeCadastroSchema.safeParse({ ...entidade, ...mudancas });
  return lido.success ? [] : lido.error.issues.map(({ path }) => path.join("."));
};

describe("Cadastro de entidade", () => {
  it("confere o CNPJ de números e o CNPJ com letras", () => {
    // Exemplo publicado pela Receita Federal para o formato com letras.
    expect(cnpjSchema.parse(" 12.abc.345/01de-35 ")).toBe("12ABC34501DE35");
    // CNPJs públicos do Banco do Brasil e da Caixa.
    for (const cnpj of ["00.000.000/0001-91", "00.360.305/0001-04"]) expect(cnpjSchema.safeParse(cnpj).success, cnpj).toBe(true);
    for (const cnpj of ["12.ABC.345/01DE-36", "12.ABC.345/01DF-35", "00.000.000/0001-92", "11111111111111", "00000000000000", "0000000000019", "12ABC34501DEA5", ""]) expect(cnpjSchema.safeParse(cnpj).success, cnpj).toBe(false);
    expect(cnpjValido("12abc34501de35")).toBe(false);
  });
  it("recusa identificador reservado e acordo fora do limite", () => {
    expect(erros({})).toEqual([]);
    expect(erros({ slug: "plataforma" })).toEqual(["slug"]);
    expect(erros({ slug: "CTG Teste" })).toEqual(["slug"]);
    expect(erros({ taxa_split_padrao_bps: 3001 })).toEqual(["taxa_split_padrao_bps"]);
    expect(erros({ taxa_split_padrao_bps: 4.5 })).toEqual(["taxa_split_padrao_bps"]);
    expect(erros({ piso_minimo_rodeio_centavos: -1 })).toEqual(["piso_minimo_rodeio_centavos"]);
    expect(erros({ cnpj: "123" })).toEqual(["cnpj"]);
    expect(erros({ gateway_subaccount_id: "carteira" })).toEqual([""]);
  });
});
