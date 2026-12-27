import { eq } from "drizzle-orm";
import { syncStatusSchema } from "@gestao-campeira/contracts";
import type { SyncStatus } from "@gestao-campeira/contracts";
import { local_event_store } from "@gestao-campeira/db";
import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { prepararBancos } from "./apoio-bancos.js";
import { iniciarOperacao, RODEIO } from "./apoio-operacao.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
beforeAll(async () => { modelo = await prepararBancos("camp-sincronizacao", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterAll(() => modelo.apagar());

async function conectar(base: string, token: string) {
  const socket: Socket = io(base, { auth: { token }, transports: ["websocket"] });
  const avisos: SyncStatus[] = [];
  socket.on("sistema:sync_status", (dados: unknown) => { avisos.push(syncStatusSchema.parse(dados)); });
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("connect_error", reject); });
  return { socket, avisos, entrar: (rodeio: string) => socket.timeout(2000).emitWithAck("rodeio:entrar", rodeio) };
}

it("avisa a sala do rodeio com o que a nuvem realmente confirmou", async () => {
  const op = await iniciarOperacao(modelo);
  const { hub, cloud, local, tokens, abrirCaixa, sincronizar, reabrirHub } = op;
  const sockets: Socket[] = [];
  try {
    const base = await hub.listen({ host: "127.0.0.1", port: 0 });
    const secretaria = await conectar(base, tokens.SECRETARIA), foraDaSala = await conectar(base, tokens.JUIZ);
    sockets.push(secretaria.socket, foraDaSala.socket);
    expect(await secretaria.entrar("018f7f11-0000-7000-8000-000000000003")).toEqual({ ok: false });
    expect(await secretaria.entrar("nao-e-um-rodeio")).toEqual({ ok: false });
    await abrirCaixa();
    expect(await secretaria.entrar(RODEIO)).toEqual({ ok: true });
    // Ninguém falou com a nuvem ainda: não há horário nem suposição de que está em dia.
    await expect.poll(() => secretaria.avisos.splice(0)).toEqual([{ modo: "OFFLINE", pendingEventsCount: 1, lastSyncAt: null }]);

    await sincronizar();
    const enviadoEm = new Date().toISOString();
    await local.db.update(local_event_store).set({ sync_status: "SENT", sent_at: enviadoEm }).where(eq(local_event_store.rodeio_id, RODEIO));
    const em = new Date(Date.now() + 1000).toISOString();
    await hub.sincronizacao?.registrar({ modo: "ONLINE", em });
    await expect.poll(() => secretaria.avisos.splice(0)).toEqual([{ modo: "ONLINE", pendingEventsCount: 0, lastSyncAt: em }]);
    // Nada mudou, nada é repetido a cada ciclo.
    const confirmadoEm = new Date(Date.now() + 2000).toISOString();
    await hub.sincronizacao?.registrar({ modo: "ONLINE", em: confirmadoEm });
    await hub.sincronizacao?.registrar({ modo: "RECUSADO", em: new Date(Date.now() + 5000).toISOString() });
    await expect.poll(() => secretaria.avisos.length).toBe(1);
    const [recusa] = secretaria.avisos.splice(0);
    // O horário continua sendo o do último ciclo bom, não o da recusa.
    expect(recusa).toEqual({ modo: "RECUSADO", pendingEventsCount: 0, lastSyncAt: confirmadoEm });
    expect(foraDaSala.avisos).toEqual([]);

    const reiniciado = await reabrirHub();
    try {
      // Depois de reiniciar, a última confirmação vem do banco. Sem nuvem configurada, o modo diz isso.
      const outra = await conectar(await reiniciado.listen({ host: "127.0.0.1", port: 0 }), tokens.SECRETARIA);
      sockets.push(outra.socket);
      expect(await outra.entrar(RODEIO)).toEqual({ ok: true });
      await expect.poll(() => outra.avisos).toEqual([{ modo: "LOCAL", pendingEventsCount: 0, lastSyncAt: enviadoEm }]);
    } finally { await reiniciado.close(); }
    expect(cloud.sincronizacao).toBeNull();
  } finally {
    for (const socket of sockets) socket.disconnect();
    await op.encerrar();
  }
}, 40_000);
