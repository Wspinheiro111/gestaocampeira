import { asc, count, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { situacaoHubSchema } from "@gestao-campeira/contracts";
import { local_event_store, openDatabase, rodeios } from "@gestao-campeira/db";
import { conferirToken } from "./snapshot.js";
import { foiTrocado } from "./troca-registro.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];

/**
 * O que o próprio computador do parque precisa saber do Hub que roda nele: que rodeios estão aqui e o que a nuvem ainda não recebeu. Responde mesmo sem
 * rodeio e mesmo depois de trocado, que é quando a pergunta mais importa. Só para quem tem a credencial de sincronização.
 */
export function registrarSituacaoDoHub(api: FastifyInstance, banco: Banco, token?: string, deviceId?: string): void {
  api.get("/api/v1/sync/situacao", async (request, reply) => {
    if (!token || !deviceId) return reply.code(503).send({ erro: "Sincronização do Hub não configurada." });
    if (!conferirToken(request.headers.authorization, token)) return reply.code(401).send({ erro: "Credencial de sincronização inválida." });
    const dados = await banco.transaction(async (tx) => ({
      device_id: deviceId, trocado: await foiTrocado(tx, deviceId),
      rodeios: await tx.select({ id: rodeios.id, nome: rodeios.nome, status: rodeios.status }).from(rodeios).orderBy(asc(rodeios.data_inicio), asc(rodeios.nome)),
      por_enviar: (await tx.select({ total: count() }).from(local_event_store).where(inArray(local_event_store.sync_status, ["PENDING", "FAILED"])))[0]?.total,
    }));
    return reply.header("cache-control", "no-store").send(situacaoHubSchema.parse(dados));
  });
}
