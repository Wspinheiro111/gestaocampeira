import { and, asc, eq, gt } from "drizzle-orm";
import { createSelectSchema } from "drizzle-zod";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, competidores_vinculos_hub, hub_cargas, hub_eventos, hub_substituicoes, hub_sync_receipts, openDatabase, pre_inscricoes_fila, rodeios, transacoes_financeiras } from "@gestao-campeira/db";
import type { Transacao } from "../inscricoes/equipe.js";
import { eventoSchema } from "./aplicar.js";
import { autoridadeDoRodeio } from "./carga.js";
import { snapshotSchema } from "./contrato.js";
import { conferirToken } from "./snapshot.js";
import { impedimento, recebidos } from "./troca.js";
import { avisoDeTroca, trocaDe } from "./troca-registro.js";
import type { AvisoDeTroca } from "./troca-registro.js";

/*
 * O que o computador novo baixa para refazer o banco do que se perdeu: a carga do início, tudo o que a nuvem guardou por fora dela e,
 * em páginas, os eventos como o antigo os enviou. A nuvem só entrega ao computador que assumiu numa troca assinada pela direção.
 */
type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
export const LOTE_EVENTOS = 200;
export const recuperacaoSchema = z.strictObject({
  versao: z.literal(1), carga: snapshotSchema,
  trocas: z.array(z.strictObject({ troca: createSelectSchema(hub_substituicoes).strict(), auditoria: createSelectSchema(audit_logs).strict() })).min(1),
  // Códigos já usados, como estavam antes do resgate: cada um volta ao banco logo antes do evento que o usou.
  prefilas: z.array(createSelectSchema(pre_inscricoes_fila).strict()),
  pagamentos: z.array(createSelectSchema(transacoes_financeiras).strict()),
  vinculos: z.array(createSelectSchema(competidores_vinculos_hub).strict()),
  ultima_seq: z.number().int().nonnegative().safe(), eventos: z.number().int().nonnegative().safe(),
});
export type Recuperacao = z.infer<typeof recuperacaoSchema>;
export const paginaEventosSchema = z.strictObject({ eventos: z.array(z.strictObject({ evento: eventoSchema, recebido_em: utcTimestampSchema })).max(LOTE_EVENTOS) });
export type EventoGuardado = z.infer<typeof paginaEventosSchema>["eventos"][number];

type Recusa = { status: 403 | 404 | 409; corpo: { erro: string } | AvisoDeTroca };
const recusar = (status: Recusa["status"], erro: string): Recusa => ({ status, corpo: { erro } });

/** Confere se quem pede é o computador que assumiu, e se ele ainda está no começo. */
async function conferirPedido(tx: Transacao, tenant_id: string, rodeio_id: string, hub: string): Promise<Recusa | null> {
  const [rodeio] = await tx.select({ status: rodeios.status }).from(rodeios).where(and(eq(rodeios.id, rodeio_id), eq(rodeios.tenant_id, tenant_id)));
  if (!rodeio) return recusar(404, "Rodeio não encontrado.");
  const trocado = await trocaDe(tx, tenant_id, hub);
  if (trocado) return { status: 409, corpo: avisoDeTroca(trocado) };
  if ((await autoridadeDoRodeio(tx, tenant_id, rodeio_id))?.device_id !== hub) return recusar(403, "A direção ainda não passou este rodeio para este computador. Faça a troca no painel e confira a identificação.");
  const [entrada] = await tx.select({ ultima_seq: hub_substituicoes.ultima_seq }).from(hub_substituicoes).where(and(eq(hub_substituicoes.device_novo, hub), eq(hub_substituicoes.rodeio_id, rodeio_id)));
  if (!entrada) return recusar(409, "Este computador é o que começou o rodeio, e não há troca registrada. Se o banco dele se perdeu, faça a troca no painel.");
  const { total, ultima_seq } = await recebidos(tx, { tenant_id, rodeio_id });
  // Um banco que já enviou registros e sumiu pode ter perdido outros: refazer com a mesma identidade repetiria números e códigos já usados.
  if (ultima_seq !== entrada.ultima_seq) return recusar(409, "Este computador já assumiu o rodeio e enviou registros. Se o banco dele se perdeu, faça outra troca no painel, com uma identificação nova.");
  const falta = await impedimento(tx, { tenant_id, rodeio_id }, rodeio.status, total);
  return falta ? recusar(409, falta) : null;
}

async function reunir(tx: Transacao, tenant_id: string, rodeio_id: string): Promise<Recuperacao | null> {
  const [carga] = await tx.select({ snapshot_json: hub_cargas.snapshot_json }).from(hub_cargas).where(and(eq(hub_cargas.rodeio_id, rodeio_id), eq(hub_cargas.tenant_id, tenant_id)));
  if (!carga) return null;
  const inicial = snapshotSchema.parse(JSON.parse(carga.snapshot_json)), noInicio = new Set(inicial.prefila.map(({ id }) => id));
  const usadas = await tx.select().from(pre_inscricoes_fila).where(and(eq(pre_inscricoes_fila.rodeio_id, rodeio_id), eq(pre_inscricoes_fila.tenant_id, tenant_id), eq(pre_inscricoes_fila.status, "RESGATADA")));
  const { total, ultima_seq } = await recebidos(tx, { tenant_id, rodeio_id });
  return {
    versao: 1, carga: inicial, eventos: total, ultima_seq,
    trocas: await tx.select({ troca: hub_substituicoes, auditoria: audit_logs }).from(hub_substituicoes).innerJoin(audit_logs, eq(audit_logs.id, hub_substituicoes.audit_log_id))
      .where(and(eq(hub_substituicoes.rodeio_id, rodeio_id), eq(hub_substituicoes.tenant_id, tenant_id))).orderBy(asc(hub_substituicoes.ultima_seq), asc(hub_substituicoes.criado_em)),
    prefilas: usadas.filter(({ id }) => !noInicio.has(id)).map((prefila) => ({ ...prefila, status: "AGUARDANDO_BALCAO", inscricao_gerada_id: null })),
    pagamentos: await tx.select().from(transacoes_financeiras).where(and(eq(transacoes_financeiras.rodeio_id, rodeio_id), eq(transacoes_financeiras.tenant_id, tenant_id), eq(transacoes_financeiras.origem, "ONLINE")))
      .orderBy(asc(transacoes_financeiras.created_at), asc(transacoes_financeiras.id)),
    vinculos: await tx.select().from(competidores_vinculos_hub).where(eq(competidores_vinculos_hub.tenant_id, tenant_id)),
  };
}

export function registrarRecuperacaoNuvem(api: FastifyInstance, banco: Banco, credenciais: readonly { tenantId: string; token: string }[]): void {
  const caminho = "/api/v1/sync/recuperacao/:rodeioId";
  const paramsSchema = z.strictObject({ rodeioId: uuidV7Schema });

  api.get(caminho, { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!credenciais.length) return reply.code(503).send({ erro: "Sincronização do Hub não configurada." });
    const credencial = credenciais.find((item) => conferirToken(request.headers.authorization, item.token));
    if (!credencial) return reply.code(401).send({ erro: "Credencial de sincronização inválida." });
    const params = paramsSchema.safeParse(request.params), hub = uuidV7Schema.safeParse(request.headers["x-hub-device-id"]);
    if (!params.success || !hub.success) return reply.code(422).send({ erro: "Confira o rodeio e a identificação do computador." });
    const { rodeioId } = params.data;
    const resultado = await banco.transaction(async (tx) => await conferirPedido(tx, credencial.tenantId, rodeioId, hub.data) ?? await reunir(tx, credencial.tenantId, rodeioId));
    if (!resultado) throw new Error("Carga do rodeio ausente depois da conferência.");
    if ("status" in resultado) return reply.code(resultado.status).send(resultado.corpo);
    return reply.header("cache-control", "no-store").send(resultado);
  });

  api.get(`${caminho}/eventos`, { config: { rateLimit: { max: 600, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!credenciais.length) return reply.code(503).send({ erro: "Sincronização do Hub não configurada." });
    const credencial = credenciais.find((item) => conferirToken(request.headers.authorization, item.token));
    if (!credencial) return reply.code(401).send({ erro: "Credencial de sincronização inválida." });
    const params = paramsSchema.safeParse(request.params), hub = uuidV7Schema.safeParse(request.headers["x-hub-device-id"]);
    const consulta = z.strictObject({ desde: z.coerce.number().int().nonnegative().safe() }).safeParse(request.query);
    if (!params.success || !hub.success || !consulta.success) return reply.code(422).send({ erro: "Confira o rodeio, a identificação do computador e a posição de leitura." });
    const { rodeioId } = params.data;
    const resultado = await banco.transaction(async (tx) => {
      const recusa = await conferirPedido(tx, credencial.tenantId, rodeioId, hub.data);
      if (recusa) return recusa;
      const linhas = await tx.select({ evento_json: hub_eventos.evento_json, recebido_em: hub_sync_receipts.received_at }).from(hub_eventos).innerJoin(hub_sync_receipts, eq(hub_sync_receipts.client_mutation_id, hub_eventos.client_mutation_id))
        .where(and(eq(hub_eventos.rodeio_id, rodeioId), eq(hub_eventos.tenant_id, credencial.tenantId), gt(hub_eventos.hub_seq, consulta.data.desde))).orderBy(asc(hub_eventos.hub_seq)).limit(LOTE_EVENTOS);
      return paginaEventosSchema.parse({ eventos: linhas.map(({ evento_json, recebido_em }) => ({ evento: JSON.parse(evento_json), recebido_em })) });
    });
    if ("status" in resultado) return reply.code(resultado.status).send(resultado.corpo);
    return reply.header("cache-control", "no-store").send(resultado);
  });
}
