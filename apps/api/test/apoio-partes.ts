import { asc, eq } from "drizzle-orm";
import { cobrancaPublicaSchema, fechamentoFinanceiroSchema, TERMO_INSCRICAO } from "@gestao-campeira/contracts";
import { rodeios, transacoes_financeiras } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect } from "vitest";
import { TESOUREIRO } from "./apoio-creditos.js";
import { DUPLA, RODEIO, SLUG, TENANT } from "./apoio-operacao.js";
import type { Banco, Operacao } from "./apoio-operacao.js";

type Parte = { id: string; valor: number };
export type Dividida = { inscricao_id: string; codigo: string; partes: [Parte, Parte] };
const pessoa = (cpf: string, nome: string) => ({ cpf, nome, data_nascimento: "1990-05-10", genero: "M" });
export const ANA = pessoa("52998224725", "Ana Prates"), BENTO = pessoa("39053344705", "Bento Dorneles"), CAIO = pessoa("11144477735", "Caio Rolim"), DAVI = pessoa("15350946056", "Davi Rosa");

/** Compra em dupla com o Pix dividido: uma cobrança para cada integrante, ainda sem pagamento. */
export async function dividir(cloud: Operacao["cloud"], db: Banco["db"], equipe: [typeof ANA, typeof ANA]): Promise<Dividida> {
  await db.update(rodeios).set({ pix_dividido: 1 }).where(eq(rodeios.id, RODEIO));
  const [primeiro, segundo] = equipe.map(({ nome, cpf }) => ({ nome, cpf }));
  const resposta = await cloud.inject({ method: "POST", url: `/api/v1/publico/rodeios/${SLUG}/checkout`, payload: { client_mutation_id: v7(), modalidade_id: DUPLA, membros: equipe, metodo: "PIX", pagador: primeiro, plano: { forma: "PIX_DIVIDIDO", demais_pagadores: [segundo] }, termo_aceite_versao: TERMO_INSCRICAO.versao, ciente_sem_reembolso: true } });
  expect(resposta.statusCode, resposta.body).toBe(201);
  const { inscricao_id, codigo_formacao: codigo } = cobrancaPublicaSchema.parse(resposta.json());
  const [a, b] = await db.select().from(transacoes_financeiras).where(eq(transacoes_financeiras.inscricao_id, inscricao_id)).orderBy(asc(transacoes_financeiras.parcela_numero));
  if (!a || !b) throw new Error("Partes ausentes.");
  return { inscricao_id, codigo, partes: [{ id: a.id, valor: a.valor_bruto_centavos }, { id: b.id, valor: b.valor_bruto_centavos }] };
}
export const fechamento = async (api: Operacao["hub"]) => {
  const token = api.jwt.sign({ sub: TESOUREIRO, tenant_id: TENANT, rodeio_id: RODEIO });
  const resposta = await api.inject({ method: "GET", url: `/api/v1/relatorios/rodeios/${RODEIO}/fechamento-financeiro`, headers: { authorization: `Bearer ${token}` } });
  expect(resposta.statusCode, resposta.body).toBe(200);
  return fechamentoFinanceiroSchema.parse(resposta.json());
};
