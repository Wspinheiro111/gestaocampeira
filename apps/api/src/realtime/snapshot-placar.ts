import { and, asc, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { resultadoBinarioSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, canchas, homologacao_pin, julgamentos, local_event_store, openDatabase } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { armadasDeWo } from "../cancha/wo-assinado.js";
import { woEventoSchema } from "../cancha/wo.js";
import { momentoDeExibicao } from "./exibicao.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];

// O consumidor mescla eventos por seq; pendências anteriores ao cursor também devem ser aceitas.
export function registrarSnapshotPlacar(api: FastifyInstance, banco: Banco): void {
  api.get("/api/v1/canchas/:canchaId/placar", async (request, reply) => {
    const params = z.strictObject({ canchaId: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Cancha inválida." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const sessao = await exigirSessao(banco, request, ["SUPER_ADMIN", "PATRAO", "DIRETOR_CAMPEIRO", "JUIZ_CHEFE", "JUIZ", "NARRADOR", "MIDIA", "SECRETARIA"], cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const dados = await banco.transaction(async (tx) => {
      const agora = new Date().toISOString();
      const [cursor] = await tx.select({ seq: sql<number>`coalesce(max(${local_event_store.seq}), 0)` }).from(local_event_store);
      const [canchaAtual] = await tx.select({ volta_ativa_id: canchas.volta_ativa_id }).from(canchas)
        .where(and(eq(canchas.id, cancha.id), eq(canchas.tenant_id, sessao.tenantId), eq(canchas.rodeio_id, cancha.rodeio_id)));
      const linhas = await tx.select({ julgamento: julgamentos, evento: local_event_store, pin: homologacao_pin, auditoria: audit_logs }).from(julgamentos)
        .leftJoin(local_event_store, and(eq(local_event_store.client_mutation_id, julgamentos.client_mutation_id), eq(local_event_store.tenant_id, julgamentos.tenant_id), eq(local_event_store.rodeio_id, julgamentos.rodeio_id), eq(local_event_store.cancha_id, julgamentos.cancha_id)))
        .leftJoin(homologacao_pin, eq(homologacao_pin.client_mutation_id, julgamentos.client_mutation_id))
        .leftJoin(audit_logs, eq(audit_logs.id, homologacao_pin.audit_log_id))
        .where(and(eq(julgamentos.tenant_id, sessao.tenantId), eq(julgamentos.rodeio_id, cancha.rodeio_id), eq(julgamentos.cancha_id, cancha.id), eq(julgamentos.is_superseded, 0)))
        .orderBy(asc(local_event_store.seq));
      const publicados: Array<{ seq: number; julgamento_id: string; volta_id: string; inscricao_id: string; resultado_binario: string }> = [];
      const pendentes: Array<{ seq: number; julgamento_id: string; exibir_em: string }> = [];
      let legadosSemPrazo = 0;
      const assinadas = await armadasDeWo(tx, linhas.flatMap(({ julgamento, evento }) => evento || julgamento.resultado_binario !== "WO" ? [] : [julgamento.id]));
      const decisoes = assinadas.size ? await tx.select({ seq: local_event_store.seq, payload: local_event_store.payload_json }).from(local_event_store)
        .where(and(eq(local_event_store.event_type, "INSCRICAO_WO_PIN"), eq(local_event_store.tenant_id, sessao.tenantId), eq(local_event_store.rodeio_id, cancha.rodeio_id), eq(local_event_store.cancha_id, cancha.id))) : [];
      const seqDoWo = new Map(decisoes.flatMap(({ seq, payload }) => woEventoSchema.parse(JSON.parse(payload)).armadas.map(({ id }) => [id, seq] as const)));
      for (const { julgamento, evento, pin, auditoria } of linhas) {
        const resultado = resultadoBinarioSchema.safeParse(julgamento.resultado_binario);
        if (!resultado.success) continue;
        const seqAssinado = assinadas.has(julgamento.id) ? seqDoWo.get(julgamento.id) : undefined;
        if (seqAssinado !== undefined) { publicados.push({ seq: seqAssinado, julgamento_id: julgamento.id, volta_id: julgamento.volta_id, inscricao_id: julgamento.inscricao_id, resultado_binario: resultado.data }); continue; }
        if (!evento) { legadosSemPrazo++; continue; }
        const exibirEm = momentoDeExibicao({ julgamento, evento, pin, auditoria });
        if (!exibirEm) { legadosSemPrazo++; continue; }
        if (exibirEm > agora) pendentes.push({ seq: evento.seq, julgamento_id: julgamento.id, exibir_em: exibirEm });
        else publicados.push({ seq: evento.seq, julgamento_id: julgamento.id, volta_id: julgamento.volta_id, inscricao_id: julgamento.inscricao_id, resultado_binario: resultado.data });
      }
      publicados.sort((a, b) => a.seq - b.seq);
      return { cancha_id: cancha.id, volta_ativa_id: canchaAtual?.volta_ativa_id ?? null, cursor_seq: Number(cursor?.seq ?? 0), gerado_em: agora, publicados, pendentes, legados_sem_prazo: legadosSemPrazo };
    });
    return reply.header("cache-control", "no-store").send(dados);
  });
}
