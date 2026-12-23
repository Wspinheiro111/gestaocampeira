import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { hub_authorities, hub_sync_receipts, mutation_receipts, openDatabase } from "@gestao-campeira/db";
import { jsonCanonico } from "../prefila/rotas.js";
import { avisarLote } from "../midia/sincronia.js";
import { aplicarEvento, ErroSync, eventoSchema, recusaDoEvento } from "./aplicar.js";
import type { EventoDoHub } from "./aplicar.js";
import { dispensarRecuperacao, guardarEvento } from "./carga.js";
import { conferirToken, ultimaSequencia } from "./snapshot.js";
import { avisoDeTroca, trocaDe } from "./troca-registro.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const loteSchema = z.array(eventoSchema).min(1).max(100);

export function registrarEventos(api: FastifyInstance, banco: Banco, credenciais: readonly { tenantId: string; token: string }[]): void {
  api.post("/api/v1/sync/events", async (request, reply) => {
    if (!credenciais.length) return reply.code(503).send({ erro: "Sincronização do Hub não configurada." });
    const credencial = credenciais.find((item) => conferirToken(request.headers.authorization, item.token));
    if (!credencial) return reply.code(401).send({ erro: "Credencial de sincronização inválida." });
    const hub = uuidV7Schema.safeParse(request.headers["x-hub-device-id"]);
    const lote = loteSchema.safeParse(request.body);
    if (!hub.success || !lote.success) return reply.code(422).send({ erro: "Lote de sincronização inválido." });

    const aplicados: EventoDoHub[] = [];
    try {
      const recebidos = await banco.transaction(async (tx) => {
        const troca = await trocaDe(tx, credencial.tenantId, hub.data);
        if (troca) return avisoDeTroca(troca);
        let sequencia = await ultimaSequencia(tx, credencial.tenantId, hub.data);
        const respostas: { client_mutation_id: string; seq: number }[] = [];
        for (const evento of lote.data) {
          if (evento.tenant_id !== credencial.tenantId) throw new ErroSync(409, "Evento fora da entidade autorizada.");
          const [autoridade] = await tx.select().from(hub_authorities).where(and(
            eq(hub_authorities.rodeio_id, evento.rodeio_id), eq(hub_authorities.tenant_id, evento.tenant_id),
            eq(hub_authorities.device_id, hub.data),
          ));
          if (!autoridade) throw new ErroSync(409, "Hub sem autoridade para o rodeio.");
          const hash = createHash("sha256").update(jsonCanonico(["sync-event", hub.data, evento])).digest("hex");
          const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, evento.client_mutation_id));
          if (recibo) {
            if (recibo.tenant_id !== evento.tenant_id || recibo.request_hash !== hash) throw new ErroSync(409, "Identificador de evento já utilizado.");
            const ack = z.object({ client_mutation_id: uuidV7Schema, seq: z.number().int().positive() }).parse(JSON.parse(recibo.result_json));
            respostas.push(ack);
            continue;
          }
          if (evento.seq !== sequencia + 1) throw new ErroSync(409, "Os eventos devem chegar na sequência do Hub.");
          // O recibo é sobre o evento original; os cadastros da nuvem entram só na aplicação.
          const aplicado = await aplicarEvento(tx, evento, "NUVEM");
          const ack = { client_mutation_id: evento.client_mutation_id, seq: evento.seq };
          const agora = new Date().toISOString();
          await tx.insert(hub_sync_receipts).values({
            client_mutation_id: evento.client_mutation_id, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id,
            hub_seq: evento.seq, event_type: evento.event_type, received_at: agora,
          });
          await tx.insert(mutation_receipts).values({
            client_mutation_id: evento.client_mutation_id, tenant_id: evento.tenant_id,
            request_hash: hash, result_json: JSON.stringify(ack), created_at: agora,
          });
          if (aplicado.tipo === "DESFEITO_OFFLINE") {
            const { client_mutation_id } = aplicado.desfazer;
            await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id: evento.tenant_id, request_hash: createHash("sha256").update(jsonCanonico(["sync-desfazer-offline", hub.data, evento])).digest("hex"),
              result_json: JSON.stringify({ client_mutation_id, seq: evento.seq }), created_at: agora });
          }
          await guardarEvento(tx, evento);
          sequencia = evento.seq;
          respostas.push(ack);
          aplicados.push(evento);
        }
        for (const rodeioId of new Set(aplicados.map(({ rodeio_id }) => rodeio_id))) await dispensarRecuperacao(tx, credencial.tenantId, rodeioId);
        return respostas;
      });
      if ("codigo" in recebidos) return reply.code(409).send(recebidos);
      await avisarLote(api, banco, aplicados);
      return reply.header("cache-control", "no-store").send({ recebidos });
    } catch (erro) {
      const recusa = recusaDoEvento(erro);
      if (recusa) return reply.code(recusa.status).send({ erro: recusa.mensagem });
      throw erro;
    }
  });
}
