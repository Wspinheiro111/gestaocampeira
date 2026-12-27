import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
import { openDatabase, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";
import { emitirInterno } from "../src/realtime/salas.js";
import { eq } from "drizzle-orm";

it("entrega eventos apenas à cancha autorizada e rejeita assinaturas fora do rodeio", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-salas-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  let api: Awaited<ReturnType<typeof criarApi>> | undefined;
  const sockets: Socket[] = [];
  try {
    for (const tarefa of ["migrate", "seed"]) {
      execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], {
        cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)),
        env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl },
      });
    }
    const tenantId = "018f7f11-0000-7000-8000-000000000001";
    const midiaId = v7();
    const { client, db } = await openDatabase({ url: databaseUrl });
    try { await db.insert(usuarios).values({ id: midiaId, tenant_id: tenantId, nome: "Mídia", role: "MIDIA", created_at: new Date().toISOString() }); }
    finally { client.close(); }
    api = await criarApi({ databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB" });
    const base = await api.listen({ host: "127.0.0.1", port: 0 });
    const login = await fetch(`${base}/api/v1/auth/login-pin`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ rodeio_id: "018f7f11-0000-7000-8000-000000000002", pin: "444444" }),
    });
    const { token } = z.object({ token: z.string() }).parse(await login.json());
    for (let i = 0; i < 2; i++) {
      const socket = io(base, { auth: { token }, transports: ["websocket"] });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("connect_error", reject); });
    }
    const [c1, c2] = sockets;
    if (!c1 || !c2) throw new Error("Tablets de teste indisponíveis.");
    const cancha1 = "018f7f11-0000-7000-8000-000000000004";
    const cancha2 = "018f7f11-0000-7000-8000-000000000005";
    expect(await c1.timeout(2000).emitWithAck("cancha:entrar", cancha1)).toEqual({ ok: true });
    expect(await c2.timeout(2000).emitWithAck("cancha:entrar", cancha2)).toEqual({ ok: true });
    const midia = io(base, { auth: { token: api.jwt.sign({ sub: midiaId, tenant_id: tenantId, rodeio_id: "018f7f11-0000-7000-8000-000000000002" }) }, transports: ["websocket"] });
    sockets.push(midia);
    await new Promise<void>((resolve, reject) => { midia.once("connect", resolve); midia.once("connect_error", reject); });
    expect(await midia.timeout(2000).emitWithAck("cancha:entrar", cancha1)).toEqual({ ok: true });
    expect(await c1.timeout(2000).emitWithAck("cancha:entrar", "018f7f11-0000-7000-8000-000000000099")).toEqual({ ok: false });
    // O terceiro dado vem de fora e pode não ser uma função. Uma tela com defeito não pode derrubar o servidor de todas.
    for (const evento of ["cancha:entrar", "rodeio:entrar"]) for (const alvo of ["nada", cancha1]) c1.emit(evento, alvo, "não é função");
    expect(await c1.timeout(2000).emitWithAck("cancha:entrar", cancha1)).toEqual({ ok: true });
    const recebida = new Promise<unknown>((resolve) => c1.once("cancha:julgamento_interno", resolve));
    let vazou = false;
    let vazouParaMidia = false;
    c2.on("cancha:julgamento_interno", () => { vazou = true; });
    midia.on("cancha:julgamento_interno", () => { vazouParaMidia = true; });
    api.salas.to(`cancha:${cancha1}:interno`).emit("cancha:julgamento_interno", { resultado: "POSITIVA" });
    expect(await recebida).toEqual({ resultado: "POSITIVA" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(vazou).toBe(false);
    expect(vazouParaMidia).toBe(false);
    const juizId = z.object({ sub: z.string() }).parse(api.jwt.verify(token)).sub;
    const { client: atualizacao, db: bancoAtualizado } = await openDatabase({ url: databaseUrl });
    try {
      await bancoAtualizado.update(usuarios).set({ role: "MIDIA" }).where(eq(usuarios.id, juizId));
      let recebidoAposMudanca = false;
      c1.once("cancha:conflito_julgamento", () => { recebidoAposMudanca = true; });
      await emitirInterno(api, bancoAtualizado, cancha1, "cancha:conflito_julgamento", { resultado: "NEGATIVA" });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(recebidoAposMudanca).toBe(false);
    } finally { atualizacao.close(); }
    const desconectado = new Promise<void>((resolve) => c1.once("disconnect", () => resolve()));
    await api.close();
    await desconectado;
    api = undefined;
  } finally {
    for (const socket of sockets) socket.disconnect();
    await api?.close();
    await rm(pasta, { recursive: true, force: true });
  }
}, 20_000);
