import { and, eq } from "drizzle-orm";
import { audit_logs, homologacao_pin, openDatabase, voltas_baterias } from "@gestao-campeira/db";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Volta = typeof voltas_baterias.$inferSelect;

// O status isolado não é prova de assinatura: os três registros precisam coincidir.
export async function obterHomologacao(tx: Transacao, volta: Volta, rodeioId: string): Promise<{ valor_novo_json: string | null } | null> {
  if (volta.status !== "HOMOLOGADA" || !volta.homologada_por || !volta.homologada_por_pin_em) return null;
  const [evidencia] = await tx.select({ id: homologacao_pin.id, motivo: audit_logs.motivo, valor_novo_json: audit_logs.valor_novo_json }).from(homologacao_pin)
    .innerJoin(audit_logs, eq(audit_logs.id, homologacao_pin.audit_log_id))
    .where(and(eq(homologacao_pin.tenant_id, volta.tenant_id), eq(homologacao_pin.rodeio_id, rodeioId), eq(homologacao_pin.volta_id, volta.id),
      eq(homologacao_pin.usuario_id, volta.homologada_por), eq(homologacao_pin.verificado_em, volta.homologada_por_pin_em), eq(homologacao_pin.acao, "HOMOLOGAR_VOLTA"),
      eq(audit_logs.tenant_id, volta.tenant_id), eq(audit_logs.rodeio_id, rodeioId), eq(audit_logs.usuario_id, volta.homologada_por),
      eq(audit_logs.registro_id, volta.id), eq(audit_logs.entidade_alvo, "voltas_baterias"), eq(audit_logs.acao, "HOMOLOGAR_VOLTA"),
      eq(audit_logs.pin_verificado, 1), eq(audit_logs.created_at, volta.homologada_por_pin_em))).limit(1);
  return evidencia && evidencia.motivo.trim().length > 0 ? { valor_novo_json: evidencia.valor_novo_json } : null;
}

export async function possuiHomologacao(tx: Transacao, volta: Volta, rodeioId: string): Promise<boolean> {
  return !!await obterHomologacao(tx, volta, rodeioId);
}
