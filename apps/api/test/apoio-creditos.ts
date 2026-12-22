import { and, asc, eq } from "drizzle-orm";
import { hash } from "bcryptjs";
import { v7 } from "uuid";
import { expect } from "vitest";
import { previaCreditosSchema } from "@gestao-campeira/contracts";
import type { PreviaCreditos } from "@gestao-campeira/contracts";
import { cobrancas_online, creditos_competidores, inscricoes, transacoes_financeiras, usuarios } from "@gestao-campeira/db";
import { RODEIO, TENANT } from "./apoio-operacao.js";
import type { Banco, Operacao } from "./apoio-operacao.js";

export const TESOUREIRO = v7(), QUANDO = "2026-12-01T12:00:00.000Z", MOTIVO = "Temporal alagou a cancha principal";
type Api = Operacao["hub"];
export type Pagas = { inscricao_id: string; transacao_id: string; valor: number };

/** Pagamento online já compensado antes do rodeio, com taxa, como o webhook deixaria no banco. */
export async function pagarAntes(db: Banco["db"], modalidadeId: string, valores: readonly number[], statusTransacao: "PAGO" | "ESTORNADO" = "PAGO"): Promise<Pagas[]> {
  const livres = await db.select({ id: inscricoes.id }).from(inscricoes).where(and(eq(inscricoes.modalidade_id, modalidadeId), eq(inscricoes.status_pagamento, "PENDENTE"))).orderBy(asc(inscricoes.id)).limit(valores.length);
  expect(livres).toHaveLength(valores.length);
  const pagas: Pagas[] = [];
  for (const [indice, { id }] of livres.entries()) {
    const valor = valores[indice] ?? 0, transacao_id = v7();
    await db.update(inscricoes).set({ status_pagamento: "PAGO", valor_pago_centavos: valor }).where(eq(inscricoes.id, id));
    if (valor > 0) await db.insert(transacoes_financeiras).values({ id: transacao_id, client_mutation_id: v7(), tenant_id: TENANT, rodeio_id: RODEIO, inscricao_id: id, tipo: "INSCRICAO", origem: "ONLINE", metodo: "PIX", status: statusTransacao,
      valor_bruto_centavos: valor + 199, taxa_gateway_centavos: 199, valor_liquido_ctg_centavos: valor, gateway_payment_id: `sbx_${transacao_id}`, created_at: QUANDO });
    if (valor > 0) await db.insert(cobrancas_online).values({ transacao_id, tenant_id: TENANT, rodeio_id: RODEIO, inscricao_id: id, provider: "SANDBOX", status: "ENCERRADA", vence_em: QUANDO, created_at: QUANDO, updated_at: QUANDO });
    pagas.push({ inscricao_id: id, transacao_id, valor });
  }
  return pagas;
}
export const criarTesoureiro = async (db: Banco["db"]) => { await db.insert(usuarios).values({ id: TESOUREIRO, tenant_id: TENANT, nome: "Tesouraria", role: "TESOUREIRO", pin_cancha_hash: await hash("777777", 4), created_at: QUANDO }); };

/** Prévia e assinatura contra qualquer um dos dois serviços; o endereço varia para o limite de tentativas não interferir. */
export function conversor(api: Api, token: string) {
  let endereco = 0;
  const caminho = `/api/v1/rodeios/${RODEIO}/converter-creditos-chuva`, headers = { authorization: `Bearer ${token}` };
  const consultar = () => api.inject({ method: "GET", url: caminho, headers });
  const previa = async (): Promise<PreviaCreditos> => { const resposta = await consultar(); expect(resposta.statusCode, resposta.body).toBe(200); return previaCreditosSchema.parse(resposta.json()); };
  const corpo = async (deixar: readonly string[] = [], extra: object = {}) => {
    const { versao, modalidades } = await previa();
    return { client_mutation_id: v7(), device_id: "secretaria", pin: "777777", motivo: MOTIVO, versao_previa: versao, modalidades: modalidades.map(({ modalidade_id }) => ({ modalidade_id, converter: !deixar.includes(modalidade_id) })), ...extra };
  };
  const converter = (payload: object, credencial = token) => api.inject({ method: "POST", url: caminho, remoteAddress: `10.4.0.${++endereco}`, headers: { authorization: `Bearer ${credencial}` }, payload });
  const listar = async () => (await api.inject({ method: "GET", url: `/api/v1/rodeios/${RODEIO}/creditos`, headers })).json().creditos;
  return { consultar, previa, corpo, converter, listar };
}
export const creditosDe = (db: Banco["db"], inscricaoId: string) => db.select().from(creditos_competidores).where(eq(creditos_competidores.inscricao_origem_id, inscricaoId));
