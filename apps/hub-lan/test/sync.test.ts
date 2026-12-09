import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { criarApi } from "@gestao-campeira/api";
import { hub_sync_receipts, inscricoes, local_event_store, openDatabase } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { z } from "zod";
import { criarWorkerSync } from "../src/sync/worker.js";

it("retoma a fila persistente após queda real da conexão e espelha os dados na nuvem", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-sync-"));
  const nuvemDb = pathToFileURL(join(pasta, "nuvem.db")).href;
  const hubDb = pathToFileURL(join(pasta, "hub.db")).href;
  const tenantId = "018f7f11-0000-7000-8000-000000000001";
  const rodeioId = "018f7f11-0000-7000-8000-000000000002";
  const token = "credencial-de-sincronizacao-para-teste-de-integracao";
  const deviceId = v7();
  const configuracao = { jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000" };
  let nuvem: Awaited<ReturnType<typeof criarApi>> | undefined;
  let hub: Awaited<ReturnType<typeof criarApi>> | undefined;
  let worker: Awaited<ReturnType<typeof criarWorkerSync>> | undefined;
  try {
    const cwd = fileURLToPath(new URL("../../../packages/db/", import.meta.url));
    for (const url of [nuvemDb, hubDb]) {
      execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], { cwd, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url } });
    }
    execFileSync(process.execPath, ["--import", "tsx", "src/seed.ts"], { cwd, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: nuvemDb } });
    nuvem = await criarApi({ ...configuracao, databaseUrl: nuvemDb, hubSyncCredentials: [{ tenantId, token }] });
    const cloudApiUrl = await nuvem.listen({ host: "127.0.0.1", port: 0 });
    const post = (base: string, rota: string, corpo: object, credencial?: string) => fetch(`${base}/api/v1/${rota}`, {
      method: "POST", headers: { "content-type": "application/json", ...(credencial ? { authorization: `Bearer ${credencial}` } : {}) },
      body: JSON.stringify(corpo),
    });
    const loginCloud = await post(cloudApiUrl, "auth/login", { email: "patrao@sentinela.com.br", senha: "campeira123" });
    const credencialCloud = z.object({ token: z.string() }).parse(await loginCloud.json()).token;
    expect((await post(cloudApiUrl, `rodeios/${rodeioId}/iniciar-operacao`, { client_mutation_id: v7() }, credencialCloud)).status).toBe(200);
    hub = await criarApi({ ...configuracao, databaseUrl: hubDb, servico: "HUB", cloudApiUrl,
      hubSyncToken: token, hubDeviceId: deviceId, portalUrl: "https://rodeio.example" });
    const hubUrl = await hub.listen({ host: "127.0.0.1", port: 0 });
    expect((await post(hubUrl, `sync/bootstrap/${rodeioId}`, { client_mutation_id: v7() }, token)).status).toBe(200);
    const loginHub = await post(hubUrl, "auth/login-pin", { rodeio_id: rodeioId, pin: "666666" });
    const credencialHub = z.object({ token: z.string() }).parse(await loginHub.json()).token;
    const abertura = await post(hubUrl, "financeiro/caixa/abrir", {
      client_mutation_id: v7(), rodeio_id: rodeioId, device_id: deviceId, saldo_inicial_centavos: 1000,
    }, credencialHub);
    expect(abertura.status).toBe(201);
    const { sessao_id } = z.object({ sessao_id: z.string() }).parse(await abertura.json());
    expect((await post(hubUrl, `rodeios/${rodeioId}/inscricoes/turbo`, {
      client_mutation_id: v7(), codigo_curto: "M4P9", sessao_caixa_id: sessao_id, device_id: deviceId, metodo: "PIX",
    }, credencialHub)).status).toBe(201);

    const reserva = createServer();
    await new Promise<void>((resolve) => reserva.listen(0, "127.0.0.1", resolve));
    const endereco = reserva.address();
    if (!endereco || typeof endereco === "string") throw new Error("Porta de teste indisponível.");
    const porta = endereco.port;
    await new Promise<void>((resolve, reject) => reserva.close((erro) => erro ? reject(erro) : resolve()));
    worker = await criarWorkerSync({ databaseUrl: hubDb, cloudApiUrl: `http://127.0.0.1:${porta}`, token, hubDeviceId: deviceId });
    expect(await worker.executarUmaVez()).toBe(0);
    await worker.parar();
    worker = undefined;
    const { client: local, db: bancoLocal } = await openDatabase({ url: hubDb });
    let lote: object[] = [];
    try {
      const pendentes = await bancoLocal.select().from(local_event_store);
      expect(pendentes.map((evento) => evento.sync_status)).toEqual(["FAILED", "FAILED"]);
      lote = pendentes.map((evento) => ({ seq: evento.seq, client_mutation_id: evento.client_mutation_id,
        device_id: evento.device_id, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id,
        actor_user_id: evento.actor_user_id, event_type: evento.event_type, occurred_at: evento.occurred_at,
        payload: JSON.parse(evento.payload_json) }));
    } finally { local.close(); }

    // A nuvem confirma o lote, mas o Hub ainda não registrou a confirmação localmente.
    const aceita = await fetch(`${cloudApiUrl}/api/v1/sync/events`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "x-hub-device-id": deviceId, "content-type": "application/json" },
      body: JSON.stringify(lote),
    });
    expect(aceita.status).toBe(200);

    worker = await criarWorkerSync({ databaseUrl: hubDb, cloudApiUrl, token, hubDeviceId: deviceId });
    expect(await worker.executarUmaVez()).toBe(2);
    expect(await worker.executarUmaVez()).toBe(0);
    expect((await post(hubUrl, `financeiro/caixa/${sessao_id}/fechar`, {
      client_mutation_id: v7(), device_id: deviceId, saldo_declarado_centavos: 1000,
    }, credencialHub)).status).toBe(200);
    expect(await worker.executarUmaVez()).toBe(1);
    const { client: origem, db: bancoOrigem } = await openDatabase({ url: hubDb });
    const { client: destino, db: bancoDestino } = await openDatabase({ url: nuvemDb });
    try {
      expect((await bancoOrigem.select().from(local_event_store)).map((evento) => evento.sync_status)).toEqual(["SENT", "SENT", "SENT"]);
      expect(await bancoDestino.select().from(hub_sync_receipts)).toHaveLength(3);
      expect(await bancoDestino.select().from(inscricoes)).toHaveLength(39);
    } finally { origem.close(); destino.close(); }
  } finally {
    await worker?.parar();
    await hub?.close();
    await nuvem?.close();
    await rm(pasta, { recursive: true, force: true });
  }
}, 35_000);
