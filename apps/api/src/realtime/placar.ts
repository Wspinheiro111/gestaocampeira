import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { resultadoBinarioSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { julgamentos, local_event_store, openDatabase } from "@gestao-campeira/db";
import { prazoJulgamento } from "./validar-julgamento.js";

export type PlacarEvento = { seq: number; julgamento_id: string; volta_id: string; inscricao_id: string; resultado_binario: string };

// A mídia recebe apenas dados esportivos permitidos, após o intervalo de conferência.
export function criarPlacar(api: FastifyInstance, banco: Awaited<ReturnType<typeof openDatabase>>["db"]) {
  const pendentes = new Map<string, NodeJS.Timeout>();
  function cancelar(id: string): boolean {
    const timer = pendentes.get(id);
    if (!timer) return false;
    clearTimeout(timer);
    pendentes.delete(id);
    return true;
  }
  api.addHook("onClose", () => { for (const timer of pendentes.values()) clearTimeout(timer); pendentes.clear(); });
  const servico = {
    agendar(canchaId: string, dados: PlacarEvento, exibirEm: string) {
      const prazo = Date.parse(exibirEm);
      const timer = setTimeout(async () => {
        try {
          if (Date.now() < prazo) {
            if (pendentes.get(dados.julgamento_id) === timer) servico.agendar(canchaId, dados, exibirEm);
            return;
          }
          const [ativo] = await banco.select({ id: julgamentos.id }).from(julgamentos).where(and(eq(julgamentos.id, dados.julgamento_id), eq(julgamentos.cancha_id, canchaId), eq(julgamentos.is_superseded, 0)));
          if (pendentes.get(dados.julgamento_id) === timer && ativo) { api.salas.to(`cancha:${canchaId}`).emit("midia:placar_atualizado", dados); api.midia.avisar(canchaId); }
        } catch { api.log.error("Não foi possível atualizar o placar da cancha."); }
        finally { if (pendentes.get(dados.julgamento_id) === timer) pendentes.delete(dados.julgamento_id); }
      }, Math.min(Math.max(0, prazo - Date.now()), 2147483647));
      timer.unref();
      pendentes.set(dados.julgamento_id, timer);
    },
    desfazer(canchaId: string, julgamentoId: string, seq: number) {
      const publicado = !cancelar(julgamentoId);
      if (publicado) api.salas.to(`cancha:${canchaId}`).emit("midia:placar_atualizado", { seq, julgamento_id: julgamentoId, removido: true, revisado: true });
      api.midia.avisar(canchaId, publicado);
    },
    revisar(canchaId: string, anteriorId: string, dados: PlacarEvento) {
      cancelar(anteriorId);
      api.salas.to(`cancha:${canchaId}`).emit("midia:placar_atualizado", { ...dados, anterior_id: anteriorId, revisado: true });
      api.midia.avisar(canchaId, true);
    },
    /** Decisão assinada da comissão: não espera o intervalo de conferência, que existe para o dedo errado do jurado. */
    declararWo(canchaId: string, armadas: readonly PlacarEvento[]) {
      for (const dados of armadas) api.salas.to(`cancha:${canchaId}`).emit("midia:placar_atualizado", dados);
      api.midia.avisar(canchaId);
    },
    async restaurar() {
      const linhas = await banco.select({ evento: local_event_store, julgamento: julgamentos }).from(local_event_store)
        .innerJoin(julgamentos, and(eq(julgamentos.client_mutation_id, local_event_store.client_mutation_id), eq(julgamentos.tenant_id, local_event_store.tenant_id), eq(julgamentos.rodeio_id, local_event_store.rodeio_id), eq(julgamentos.cancha_id, local_event_store.cancha_id)))
        .where(and(eq(local_event_store.event_type, "JULGAMENTO_REGISTRADO"), eq(julgamentos.is_superseded, 0)));
      for (const { evento, julgamento } of linhas) {
        const exibirEm = prazoJulgamento(evento, julgamento);
        if (!exibirEm) continue;
        const prazo = Date.parse(exibirEm) - Date.now();
        if (prazo <= 0) continue;
        const cancha = uuidV7Schema.parse(evento.cancha_id);
        const resultado = resultadoBinarioSchema.parse(julgamento.resultado_binario);
        servico.agendar(cancha, { seq: evento.seq, julgamento_id: julgamento.id, volta_id: julgamento.volta_id, inscricao_id: julgamento.inscricao_id, resultado_binario: resultado }, exibirEm);
      }
    },
  };
  return servico;
}
export type Placar = ReturnType<typeof criarPlacar>;
