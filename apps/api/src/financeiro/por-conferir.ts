import { and, asc, eq, inArray } from "drizzle-orm";
import { valorQueRestou } from "@gestao-campeira/engines";
import { inscricoes, transacoes_financeiras, webhooks_gateway } from "@gestao-campeira/db";
import type { Transacao } from "../inscricoes/equipe.js";

export const ESTORNO_DE_CREDITO = "Estorno de uma inscrição já convertida em crédito; confira se os integrantes usaram o crédito.";
type AvisoPorConferir = Pick<typeof webhooks_gateway.$inferSelect, "id" | "transacao_id" | "valor_centavos" | "detalhe">;

/**
 * Avisos do provedor que a tesouraria precisa olhar, inclusive os que já tiveram baixa.
 * O estorno pode chegar à nuvem depois de o Hub converter a inscrição em crédito e antes de a nuvem saber disso. O aviso guardado não muda,
 * então a pendência é apurada aqui: falta dinheiro para cobrir o crédito, e os estornos mais novos explicam a falta.
 */
export async function avisosPorConferir(tx: Transacao, { tenant_id, rodeio_id }: { tenant_id: string; rodeio_id: string }): Promise<AvisoPorConferir[]> {
  const guardados = await tx.select().from(webhooks_gateway)
    .where(and(eq(webhooks_gateway.tenant_id, tenant_id), eq(webhooks_gateway.rodeio_id, rodeio_id), inArray(webhooks_gateway.situacao, ["CONFERIR", "AGUARDANDO_HUB"]))).orderBy(asc(webhooks_gateway.recebido_em), asc(webhooks_gateway.id));
  const linhas = await tx.select({ devido: inscricoes.valor_devido_centavos, transacao: transacoes_financeiras }).from(transacoes_financeiras).innerJoin(inscricoes, eq(inscricoes.id, transacoes_financeiras.inscricao_id))
    .where(and(eq(transacoes_financeiras.tenant_id, tenant_id), eq(transacoes_financeiras.rodeio_id, rodeio_id), eq(inscricoes.status_pagamento, "CONVERTIDO_CREDITO"))).orderBy(asc(transacoes_financeiras.created_at), asc(transacoes_financeiras.id));
  const equipes = new Map<string, { devido: number; transacoes: (typeof transacoes_financeiras.$inferSelect)[] }>();
  for (const { devido, transacao } of linhas) {
    const id = transacao.inscricao_id ?? "", equipe = equipes.get(id) ?? { devido, transacoes: [] };
    equipe.transacoes.push(transacao);
    equipes.set(id, equipe);
  }
  const semCobertura = new Set<string>();
  for (const { devido, transacoes } of equipes.values()) {
    const credito = transacoes.find(({ tipo }) => tipo === "CREDITO_CHUVA")?.valor_bruto_centavos ?? 0;
    let falta = credito - valorQueRestou(devido, transacoes.filter(({ tipo }) => tipo === "INSCRICAO"));
    for (const estorno of transacoes.filter(({ tipo, origem }) => tipo === "ESTORNO" && origem === "ONLINE").reverse()) {
      if (falta <= 0) break;
      falta -= estorno.valor_bruto_centavos;
      // O lançamento do estorno nasce junto com o aviso que o trouxe: mesma cobrança e mesmo instante.
      const aviso = guardados.find(({ gateway_payment_id, recebido_em }) => `${gateway_payment_id}:estorno` === estorno.gateway_payment_id && recebido_em === estorno.created_at);
      if (aviso) semCobertura.add(aviso.id);
    }
  }
  return guardados.flatMap(({ id, transacao_id, valor_centavos, detalhe, situacao }) => situacao === "CONFERIR" ? [{ id, transacao_id, valor_centavos, detalhe }]
    : semCobertura.has(id) ? [{ id, transacao_id, valor_centavos, detalhe: ESTORNO_DE_CREDITO }] : []);
}
