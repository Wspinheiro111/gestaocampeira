import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { julgamentos, openDatabase } from "@gestao-campeira/db";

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
  return {
    agendar(canchaId: string, dados: PlacarEvento, atraso: number) {
      const timer = setTimeout(async () => {
        try {
          const [ativo] = await banco.select({ id: julgamentos.id }).from(julgamentos).where(and(eq(julgamentos.id, dados.julgamento_id), eq(julgamentos.cancha_id, canchaId), eq(julgamentos.is_superseded, 0)));
          if (pendentes.get(dados.julgamento_id) === timer && ativo) api.salas.to(`cancha:${canchaId}`).emit("midia:placar_atualizado", dados);
        } catch { api.log.error("Não foi possível atualizar o placar da cancha."); }
        finally { if (pendentes.get(dados.julgamento_id) === timer) pendentes.delete(dados.julgamento_id); }
      }, atraso);
      timer.unref();
      pendentes.set(dados.julgamento_id, timer);
    },
    desfazer(canchaId: string, julgamentoId: string, seq: number) {
      if (!cancelar(julgamentoId)) api.salas.to(`cancha:${canchaId}`).emit("midia:placar_atualizado", { seq, julgamento_id: julgamentoId, removido: true, revisado: true });
    },
    revisar(canchaId: string, anteriorId: string, dados: PlacarEvento) {
      cancelar(anteriorId);
      api.salas.to(`cancha:${canchaId}`).emit("midia:placar_atualizado", { ...dados, anterior_id: anteriorId, revisado: true });
    },
  };
}
export type Placar = ReturnType<typeof criarPlacar>;
