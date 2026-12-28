import { expect, it } from "vitest";
import { checkoutSchema, cobrancaPublicaSchema } from "../src/index.js";

const id = "018f7f11-0000-7000-8000-000000000001";
const pedido = {
  client_mutation_id: id, modalidade_id: id, membros: [{ cpf: "52998224725", nome: " Laçador " }], pagador: { nome: "Pagador", cpf: "11144477735" },
  termo_aceite_versao: "1", ciente_sem_reembolso: true,
};

it("normaliza o pedido e assume Pix", () => {
  expect(checkoutSchema.parse(pedido)).toMatchObject({ metodo: "PIX", membros: [{ cpf: "52998224725", nome: "Laçador" }], pagador: { cpf: "11144477735" } });
});

it("exige aceite, ciência, pagador válido e nenhum campo a mais", () => {
  const recusados = [
    { ciente_sem_reembolso: false }, { ciente_sem_reembolso: undefined }, { termo_aceite_versao: " " }, { metodo: "DINHEIRO" }, { membros: [] },
    { pagador: { nome: "Pagador", cpf: "11111111111" } }, { pagador: { nome: "Pagador", cpf: "111.444.777-35" } }, { pagador: { nome: "Pagador", cpf: "11144477735", telefone: "5" } }, { valor_centavos: 1 }, { client_mutation_id: "123" },
  ];
  for (const mudanca of recusados) expect(checkoutSchema.safeParse({ ...pedido, ...mudanca }).success, JSON.stringify(mudanca)).toBe(false);
});

it("não deixa a cobrança pública carregar dado pessoal", () => {
  const cobranca = { inscricao_id: id, codigo_formacao: "ON-0001", modalidade: "Laço", situacao: "PAGA", metodo: "PIX", valor_inscricao_centavos: 1, valor_total_centavos: 2, vence_em: "2026-12-24", pix_copia_e_cola: null, url_pagamento: null, demonstracao: false, provedor: "MERCADO_PAGO", forma: "UNICA", partes: [{ numero: 1, parcelas: 1, situacao: "PAGA", valor_total_centavos: 2, vence_em: "2026-12-24", pix_copia_e_cola: null, url_pagamento: null }] };
  expect(cobrancaPublicaSchema.safeParse(cobranca).success).toBe(true);
  expect(cobrancaPublicaSchema.safeParse({ ...cobranca, cpf: "52998224725" }).success).toBe(false);
});

it("aceita o e-mail de quem paga, em minúsculas, e recusa o que não é e-mail", () => {
  expect(checkoutSchema.parse({ ...pedido, email_pagador: " Ana@Exemplo.com.br " }).email_pagador).toBe("ana@exemplo.com.br");
  expect(checkoutSchema.safeParse({ ...pedido, email_pagador: "ana@" }).success).toBe(false);
});

it("confere se o plano combina com o meio de pagamento e com a equipe", () => {
  const dupla = { ...pedido, membros: [{ cpf: "52998224725", nome: "Ana" }, { cpf: "39053344705", nome: "Bento" }] }, demais_pagadores = [{ nome: "Bento", cpf: "39053344705" }];
  const aceita = (mudanca: object) => checkoutSchema.safeParse({ ...dupla, ...mudanca }).success;
  expect(checkoutSchema.parse(pedido).plano).toEqual({ forma: "UNICA" });
  expect(aceita({ plano: { forma: "PIX_DIVIDIDO", demais_pagadores } })).toBe(true);
  expect(aceita({ plano: { forma: "PIX_DIVIDIDO", demais_pagadores: [...demais_pagadores, ...demais_pagadores] } })).toBe(false);
  expect(aceita({ metodo: "CARTAO_CREDITO", plano: { forma: "PIX_DIVIDIDO", demais_pagadores } })).toBe(false);
  expect(aceita({ metodo: "CARTAO_CREDITO", plano: { forma: "CARTAO_PARCELADO", parcelas: 6 } })).toBe(true);
  expect(aceita({ plano: { forma: "CARTAO_PARCELADO", parcelas: 6 } })).toBe(false);
  for (const parcelas of [1, 7, 2.5]) expect(aceita({ plano: { forma: "PIX_PARCELADO", parcelas } })).toBe(false);
});
