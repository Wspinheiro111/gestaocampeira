import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { canchas, openDatabase, voltas_baterias } from "@gestao-campeira/db";
import { descreverBrete } from "../cancha/fila.js";
import { repetirTransacao } from "../db/transacao.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];

/**
 * Avisa a sala da cancha sobre quem está na brete, sem mencionar resultado.
 * Lê o banco depois da confirmação: avisos simultâneos sempre descrevem o estado mais novo, nunca um intermediário.
 */
export async function avisarBrete(api: FastifyInstance, banco: Banco, canchaId: string): Promise<void> {
  api.midia.avisar(canchaId);
  try {
    const brete = await repetirTransacao(() => banco.transaction(async (tx) => {
      const [volta] = await tx.select({ id: voltas_baterias.id }).from(canchas)
        .innerJoin(voltas_baterias, and(eq(voltas_baterias.id, canchas.volta_ativa_id), eq(voltas_baterias.cancha_id, canchas.id), eq(voltas_baterias.status, "EM_ANDAMENTO")))
        .where(and(eq(canchas.id, canchaId), eq(canchas.ativa, 1)));
      return volta ? descreverBrete(tx, canchaId, volta.id, new Date().toISOString()) : null;
    }));
    if (brete) api.salas.to(`cancha:${canchaId}`).emit("cancha:brete_atualizada", brete);
  } catch { api.log.error("Não foi possível avisar a atualização da brete."); }
}
