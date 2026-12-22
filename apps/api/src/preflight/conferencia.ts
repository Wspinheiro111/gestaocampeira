import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { mutation_receipts, openDatabase, preflight_checklists, rodeios, tenants, usuarios } from "@gestao-campeira/db";
import { evidenciaSchema, hashEvidencia, verificarEvidencia } from "./evidencias.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
export type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Papel = typeof usuarios.$inferSelect.role;
type Sessao = { actorId: string; tenantId: string; papel: Papel };
export type Checklist = typeof preflight_checklists.$inferSelect;
export const ITENS_PREVOO = {
  check_banco_wal_ok: "banco de dados", check_https_lan_ok: "HTTPS e funcionamento offline", check_impressora_ok: "impressora térmica",
  check_tablet_jurado_ok: "tablet do jurado", check_ensaio_5_armadas_ok: "ensaio de cinco armadas", check_contingencia_pdf_ok: "contingência PDF e CSV",
} as const satisfies Partial<Record<keyof Checklist, string>>;

export class ErroPreVoo extends Error { constructor(readonly status: 403 | 404 | 409, texto: string) { super(texto); } }

const tecnicaSchema = z.object({ versao: z.literal(1), hub_device_id: uuidV7Schema, client_mutation_id: uuidV7Schema, assinatura: z.string().regex(/^[0-9a-f]{64}$/) });

/** O perfil é relido dentro da transação: quem perdeu o acesso depois de entrar não decide nada. */
export async function conferirAtor(tx: Transacao, sessao: Sessao, papeis: readonly Papel[]): Promise<void> {
  const [ator] = await tx.select({ papel: usuarios.role }).from(usuarios).innerJoin(tenants, eq(tenants.id, usuarios.tenant_id))
    .where(and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1), eq(tenants.ativo, 1)));
  if (!ator || ator.papel !== sessao.papel || !papeis.includes(ator.papel)) throw new ErroPreVoo(403, "Perfil sem autorização para esta decisão do pré-voo.");
}

export async function lerEmPreparacao(tx: Transacao, tenantId: string, rodeioId: string) {
  const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, rodeioId), eq(rodeios.tenant_id, tenantId)));
  if (!rodeio) throw new ErroPreVoo(404, "Rodeio não encontrado.");
  if (!["RASCUNHO", "INSCRICOES_ABERTAS"].includes(rodeio.status)) throw new ErroPreVoo(409, "O rodeio não está em preparação.");
  const [checklist] = await tx.select().from(preflight_checklists).where(and(eq(preflight_checklists.rodeio_id, rodeio.id), eq(preflight_checklists.tenant_id, tenantId)));
  return { rodeio, checklist };
}

export function lerDetalhes(checklist: Checklist): Record<string, unknown> {
  try { return z.record(z.string(), z.unknown()).parse(JSON.parse(checklist.detalhes_diagnostico_json)); }
  catch { throw new ErroPreVoo(409, "Os detalhes do pré-voo precisam de conferência."); }
}

/** Refaz a conferência da prova assinada pelo Hub, em vez de confiar só no que está marcado no checklist. */
export async function conferirProvaTecnica(tx: Transacao, tenantId: string, rodeioId: string, checklist: Checklist | undefined, segredo: string) {
  if (!checklist || checklist.check_banco_wal_ok !== 1 || checklist.check_ensaio_5_armadas_ok !== 1) throw new ErroPreVoo(409, "Execute as provas de banco e ensaio primeiro.");
  if (checklist.aprovado === 1) throw new ErroPreVoo(409, "O pré-voo já foi liberado.");
  const detalhes = lerDetalhes(checklist), divergente = () => new ErroPreVoo(409, "A evidência técnica precisa de conferência.");
  const tecnica = tecnicaSchema.safeParse(detalhes.provas_tecnicas);
  if (!tecnica.success) throw divergente();
  const [registro] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, tecnica.data.client_mutation_id));
  if (!registro || registro.tenant_id !== tenantId) throw divergente();
  let evidencia: z.infer<typeof evidenciaSchema>;
  try { evidencia = z.object({ evidencia: evidenciaSchema }).parse(JSON.parse(registro.result_json)).evidencia; }
  catch { throw divergente(); }
  if (registro.request_hash !== hashEvidencia(evidencia) || evidencia.assinatura !== tecnica.data.assinatura || evidencia.conteudo.client_mutation_id !== tecnica.data.client_mutation_id
    || evidencia.conteudo.rodeio_id !== rodeioId || evidencia.conteudo.device_id !== tecnica.data.hub_device_id || !verificarEvidencia(evidencia.conteudo, evidencia.assinatura, segredo)) throw divergente();
  return { checklist, detalhes, evidencia: evidencia.conteudo };
}
