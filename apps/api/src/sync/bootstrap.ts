import { createHash } from "node:crypto";
import { desc, eq, ne } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { local_event_store, mutation_receipts, openDatabase, rodeios } from "@gestao-campeira/db";
import { snapshotSchema } from "./contrato.js";
import { ConflitoSnapshot, importarSnapshot } from "./importar.js";
import { conferirToken } from "./snapshot.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const resultadoSchema = z.strictObject({ rodeio_id: uuidV7Schema, tenant_id: uuidV7Schema });

/** A nuvem explica o que fazer; sem uma explicação legível, vale o aviso genérico. */
export async function motivoDaRecusa(resposta: Response, generico = "A nuvem recusou a autoridade deste Hub para o rodeio."): Promise<string> {
  const corpo = z.object({ erro: z.string().min(1).max(500) }).safeParse(await resposta.json().catch(() => null));
  return corpo.success ? corpo.data.erro : generico;
}

export function registrarBootstrap(api: FastifyInstance, banco: Banco, cloudUrl?: string, token?: string, deviceId?: string): void {
  api.post("/api/v1/sync/bootstrap/:rodeioId", {
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    if (!cloudUrl || !token || !deviceId) return reply.code(503).send({ erro: "Sincronização do Hub não configurada." });
    if (!conferirToken(request.headers.authorization, token)) return reply.code(401).send({ erro: "Credencial de sincronização inválida." });
    const params = z.object({ rodeioId: uuidV7Schema }).safeParse(request.params);
    const body = z.strictObject({ client_mutation_id: uuidV7Schema }).safeParse(request.body);
    if (!params.success || !body.success) return reply.code(422).send({ erro: "Confira os dados da transferência." });
    const { rodeioId } = params.data;
    const { client_mutation_id } = body.data;
    const hash = createHash("sha256").update(JSON.stringify(["bootstrap", rodeioId])).digest("hex");
    const [anterior] = await banco.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
    if (anterior) {
      if (anterior.request_hash !== hash) return reply.code(409).send({ erro: "Identificador da solicitação já utilizado." });
      return reply.header("cache-control", "no-store").send(resultadoSchema.parse(JSON.parse(anterior.result_json)));
    }
    const [jaImportado] = await banco.select({ id: rodeios.id }).from(rodeios).where(eq(rodeios.id, rodeioId));
    if (jaImportado) return reply.code(409).send({ erro: "Este rodeio já existe no Hub. Preserve o banco para retomar a operação existente." });

    // Registro ainda não enviado pode mudar cadastro ou criar crédito que este rodeio precisa levar.
    const [porEnviar] = await banco.select({ seq: local_event_store.seq }).from(local_event_store).where(ne(local_event_store.sync_status, "SENT")).limit(1);
    if (porEnviar) return reply.code(409).send({ erro: "Este Hub ainda tem registros que a nuvem não recebeu. Espere o envio terminar e tente de novo." });
    const [ultimo] = await banco.select({ seq: local_event_store.seq }).from(local_event_store).orderBy(desc(local_event_store.seq)).limit(1);

    let resposta: Response;
    try {
      const autoridade = await fetch(new URL(`/api/v1/sync/claim/${rodeioId}`, cloudUrl), {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ client_mutation_id, device_id: deviceId, ultima_seq: ultimo?.seq ?? 0 }), redirect: "error", signal: AbortSignal.timeout(15_000),
      });
      if (autoridade.status === 409) return reply.code(409).send({ erro: await motivoDaRecusa(autoridade) });
      if (!autoridade.ok) return reply.code(502).send({ erro: "A nuvem não liberou a autoridade do Hub." });
      resposta = await fetch(new URL(`/api/v1/sync/snapshot/${rodeioId}`, cloudUrl), {
        headers: { authorization: `Bearer ${token}`, "x-hub-device-id": deviceId }, redirect: "error", signal: AbortSignal.timeout(15_000),
      });
    } catch {
      return reply.code(503).send({ erro: "Não foi possível acessar a nuvem para carregar o rodeio." });
    }
    if (!resposta.ok) return reply.code(502).send({ erro: "A nuvem não liberou o snapshot do rodeio." });
    let snapshot;
    try {
      snapshot = snapshotSchema.parse(await resposta.json());
      if (snapshot.rodeio.id !== rodeioId) throw new Error("Rodeio divergente.");
    } catch {
      return reply.code(502).send({ erro: "O snapshot recebido da nuvem é inválido." });
    }

    try {
      const dados = await banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
        if (recibo) {
          if (recibo.request_hash !== hash || recibo.tenant_id !== snapshot.tenant.id) throw new ConflitoSnapshot("Identificador da solicitação já utilizado.");
          return resultadoSchema.parse(JSON.parse(recibo.result_json));
        }
        const [existente] = await tx.select({ id: rodeios.id }).from(rodeios).where(eq(rodeios.id, rodeioId));
        if (existente) throw new ConflitoSnapshot("Este rodeio já existe no Hub. Preserve o banco para retomar a operação existente.");

        await importarSnapshot(tx, snapshot);
        const resultado = { rodeio_id: rodeioId, tenant_id: snapshot.tenant.id };
        await tx.insert(mutation_receipts).values({
          client_mutation_id, tenant_id: snapshot.tenant.id, request_hash: hash,
          result_json: JSON.stringify(resultado), created_at: new Date().toISOString(),
        });
        return resultado;
      });
      return reply.header("cache-control", "no-store").send(dados);
    } catch (erro) {
      if (erro instanceof ConflitoSnapshot) return reply.code(409).send({ erro: erro.message });
      throw erro;
    }
  });
}
