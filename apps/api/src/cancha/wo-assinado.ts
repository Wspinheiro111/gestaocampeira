import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, julgamentos, openDatabase, ordem_chamada } from "@gestao-campeira/db";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
export const woAuditadoSchema = z.strictObject({ status: z.literal("CONCLUIDO"), resultado: z.literal("WO"), total_armadas: z.number().int().positive(), armadas: z.array(uuidV7Schema).min(1) });

/** Equipes desta volta que saíram por W.O. assinado, pelo identificador da ordem de chamada. */
export async function ordensComWo(tx: Transacao, voltaId: string): Promise<Set<string>> {
  const linhas = await tx.select({ id: ordem_chamada.id }).from(ordem_chamada)
    .innerJoin(audit_logs, and(eq(audit_logs.registro_id, ordem_chamada.id), eq(audit_logs.entidade_alvo, "ordem_chamada"), eq(audit_logs.acao, "DECLARAR_WO"), eq(audit_logs.pin_verificado, 1)))
    .where(eq(ordem_chamada.volta_id, voltaId));
  return new Set(linhas.map(({ id }) => id));
}

/** Quais destas armadas nasceram de um W.O. assinado. Só vale quando a armada, a fila e a auditoria contam a mesma história. */
export async function armadasDeWo(tx: Transacao, ids: readonly string[]): Promise<Map<string, { declarado_em: string }>> {
  if (!ids.length) return new Map();
  const linhas = await tx.select({ id: julgamentos.id, declarado_em: audit_logs.created_at, novo: audit_logs.valor_novo_json }).from(julgamentos)
    .innerJoin(ordem_chamada, and(eq(ordem_chamada.volta_id, julgamentos.volta_id), eq(ordem_chamada.inscricao_id, julgamentos.inscricao_id)))
    .innerJoin(audit_logs, and(eq(audit_logs.registro_id, ordem_chamada.id), eq(audit_logs.entidade_alvo, "ordem_chamada"), eq(audit_logs.acao, "DECLARAR_WO"), eq(audit_logs.pin_verificado, 1),
      eq(audit_logs.tenant_id, julgamentos.tenant_id), eq(audit_logs.rodeio_id, julgamentos.rodeio_id), eq(audit_logs.usuario_id, julgamentos.juiz_id), eq(audit_logs.device_id, julgamentos.device_id), eq(audit_logs.created_at, julgamentos.created_at)))
    .where(and(inArray(julgamentos.id, [...ids]), eq(julgamentos.resultado_binario, "WO")));
  return new Map(linhas.flatMap(({ id, declarado_em, novo }) => {
    let bruto: unknown;
    try { bruto = JSON.parse(novo ?? ""); } catch { return []; }
    return woAuditadoSchema.safeParse(bruto).data?.armadas.includes(id) ? [[id, { declarado_em }] as const] : [];
  }));
}
