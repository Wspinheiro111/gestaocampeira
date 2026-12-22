import { and, asc, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { resultadoBinarioSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, canchas, homologacao_pin, julgamentos, local_event_store, openDatabase } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { revisaoEventoSchema } from "../cancha/revisar.js";
import { prazoJulgamento } from "./validar-julgamento.js";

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
      for (const { julgamento, evento, pin, auditoria } of linhas) {
        const resultado = resultadoBinarioSchema.safeParse(julgamento.resultado_binario);
        if (!resultado.success) continue;
        if (!evento) { legadosSemPrazo++; continue; }
        let exibirEm: string | undefined;
        if (evento.event_type === "JULGAMENTO_REVISADO") {
          try {
            const revisao = revisaoEventoSchema.parse(JSON.parse(evento.payload_json));
            if (revisao.substituto_id !== julgamento.id || revisao.resultado_binario !== julgamento.resultado_binario
              || revisao.revisado_em !== evento.occurred_at || revisao.revisado_em !== julgamento.created_at
              || evento.actor_user_id !== julgamento.juiz_id || evento.device_id !== julgamento.device_id
              || !pin || pin.id !== revisao.pin_evidencia_id || pin.audit_log_id !== revisao.audit_id || pin.acao !== "REVISAR_JULGAMENTO"
              || pin.tenant_id !== julgamento.tenant_id || pin.rodeio_id !== julgamento.rodeio_id || pin.volta_id !== julgamento.volta_id
              || pin.usuario_id !== evento.actor_user_id || pin.verificado_em !== revisao.revisado_em
              || !auditoria || auditoria.acao !== "REVISAR_JULGAMENTO" || auditoria.pin_verificado !== 1
              || auditoria.tenant_id !== julgamento.tenant_id || auditoria.rodeio_id !== julgamento.rodeio_id
              || auditoria.usuario_id !== evento.actor_user_id || auditoria.registro_id !== revisao.julgamento_id
              || auditoria.entidade_alvo !== "julgamentos" || auditoria.device_id !== evento.device_id || auditoria.motivo !== revisao.motivo
              || auditoria.created_at !== revisao.revisado_em) throw new Error("Evidência de revisão inconsistente.");
            const publicado = z.strictObject({ julgamento_id: uuidV7Schema, resultado_binario: resultadoBinarioSchema }).parse(JSON.parse(auditoria.valor_novo_json ?? ""));
            if (publicado.julgamento_id !== julgamento.id || publicado.resultado_binario !== julgamento.resultado_binario) throw new Error("Resultado auditado inconsistente.");
            exibirEm = revisao.revisado_em;
          } catch { legadosSemPrazo++; continue; }
        }
        else if (evento.event_type === "JULGAMENTO_REGISTRADO") {
          exibirEm = prazoJulgamento(evento, julgamento) ?? undefined;
          if (!exibirEm) { legadosSemPrazo++; continue; }
        } else { legadosSemPrazo++; continue; }
        if (exibirEm < evento.occurred_at || Date.parse(exibirEm) - Date.parse(evento.occurred_at) > 2147483647) { legadosSemPrazo++; continue; }
        if (exibirEm > agora) pendentes.push({ seq: evento.seq, julgamento_id: julgamento.id, exibir_em: exibirEm });
        else publicados.push({ seq: evento.seq, julgamento_id: julgamento.id, volta_id: julgamento.volta_id, inscricao_id: julgamento.inscricao_id, resultado_binario: resultado.data });
      }
      return { cancha_id: cancha.id, volta_ativa_id: canchaAtual?.volta_ativa_id ?? null, cursor_seq: Number(cursor?.seq ?? 0), gerado_em: agora, publicados, pendentes, legados_sem_prazo: legadosSemPrazo };
    });
    return reply.header("cache-control", "no-store").send(dados);
  });
}
