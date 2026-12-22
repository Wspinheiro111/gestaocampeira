import { and, eq, inArray, max } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { syncStatusSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { SyncStatus } from "@gestao-campeira/contracts";
import { entradas_hub_cursores, local_event_store, openDatabase } from "@gestao-campeira/db";

/*
 * Conta a quem está na rede do parque se os dados já chegaram à nuvem. É só um aviso: nenhuma decisão da prova depende dele.
 * Sem contato confirmado o modo é OFFLINE, nunca ONLINE por suposição.
 */
type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
export type ContatoNuvem = { modo: Exclude<SyncStatus["modo"], "LOCAL">; em: string };
export type Sincronizacao = { ler: (rodeioId: string) => Promise<SyncStatus>; registrar: (contato: ContatoNuvem) => Promise<void> };
declare module "fastify" {
  // Nulo na nuvem: só o Hub tem fila de envio.
  interface FastifyInstance { sincronizacao: Sincronizacao | null }
}
const REENVIO_MS = 30_000;
const SALA = /^rodeio:(.+)$/;

export function criarSincronizacao(api: FastifyInstance, banco: Banco, nuvemConfigurada: boolean): Sincronizacao {
  let modo: SyncStatus["modo"] = nuvemConfigurada ? "OFFLINE" : "LOCAL";
  let completaEm: string | null = null;
  const avisados = new Map<string, { chave: string; em: number }>();

  /** O horário sai do banco quando o Hub acaba de reiniciar, então a última confirmação não se perde. */
  async function ler(rodeioId: string): Promise<SyncStatus> {
    const doRodeio = eq(local_event_store.rodeio_id, rodeioId);
    const pendingEventsCount = await banco.$count(local_event_store, and(doRodeio, inArray(local_event_store.sync_status, ["PENDING", "FAILED"])));
    const [envio] = await banco.select({ em: max(local_event_store.sent_at) }).from(local_event_store).where(and(doRodeio, eq(local_event_store.sync_status, "SENT")));
    const [leitura] = await banco.select({ em: entradas_hub_cursores.atualizado_em }).from(entradas_hub_cursores).where(eq(entradas_hub_cursores.rodeio_id, rodeioId));
    const lastSyncAt = [completaEm, envio?.em ?? null, leitura?.em ?? null].reduce((maior, atual) => atual && (!maior || atual > maior) ? atual : maior, null);
    return syncStatusSchema.parse({ modo, pendingEventsCount, lastSyncAt });
  }

  async function registrar(contato: ContatoNuvem): Promise<void> {
    modo = contato.modo;
    // Só um ciclo inteiro sem falha conta como sincronizado; ler a nuvem com o envio recusado não conta.
    if (contato.modo === "ONLINE") completaEm = contato.em;
    try {
      for (const sala of api.salas.sockets.adapter.rooms.keys()) {
        const rodeioId = uuidV7Schema.safeParse(SALA.exec(sala)?.[1]);
        if (!rodeioId.success) continue;
        const status = await ler(rodeioId.data), chave = `${status.modo}:${status.pendingEventsCount}`, anterior = avisados.get(sala);
        if (anterior?.chave === chave && Date.now() - anterior.em < REENVIO_MS) continue;
        avisados.set(sala, { chave, em: Date.now() });
        api.salas.to(sala).emit("sistema:sync_status", status);
      }
    } catch { api.log.error("Não foi possível avisar o estado da sincronização."); }
  }
  return { ler, registrar };
}
