import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { criarApi } from "@gestao-campeira/api";
import { TERMO_INSCRICAO } from "@gestao-campeira/contracts";
import { entradas_hub_cursores, hub_sync_receipts, inscricoes, local_event_store, openDatabase, pre_inscricoes_fila } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import type { ContatoNuvem } from "@gestao-campeira/api";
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
  let intermediario: ReturnType<typeof createHttpServer> | undefined;
  const contatos: string[] = [];
  const anotar = async ({ modo }: ContatoNuvem) => { contatos.push(modo); };
  const registro = vi.spyOn(console, "error").mockImplementation(() => undefined);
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
    worker = await criarWorkerSync({ databaseUrl: hubDb, cloudApiUrl: `http://127.0.0.1:${porta}`, token, hubDeviceId: deviceId }, anotar);
    expect(await worker.executarUmaVez()).toBe(0);
    await worker.parar();
    worker = undefined;
    expect(contatos.splice(0)).toEqual(["OFFLINE"]);
    // Credencial errada não é falta de internet: a nuvem respondeu e recusou.
    worker = await criarWorkerSync({ databaseUrl: hubDb, cloudApiUrl, token: "credencial-que-a-nuvem-nao-reconhece-de-jeito-nenhum", hubDeviceId: deviceId }, anotar);
    expect(await worker.executarUmaVez()).toBe(0);
    await worker.parar();
    worker = undefined;
    expect(contatos.splice(0)).toEqual(["RECUSADO"]);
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

    // Um código pedido pelo celular depois do início nasce na nuvem e o Hub ainda não o conhece.
    const pedido = await post(cloudApiUrl, "publico/rodeios/38-rodeio-santo-angelo/pre-fila", { client_mutation_id: v7(), modalidade_id: "018f7f11-0000-7000-8000-000000000018",
      membros: [{ cpf: "52998224725", nome: "Maria Aparecida Rolim", data_nascimento: "1990-05-10", genero: "F" }], termo_aceite_versao: TERMO_INSCRICAO.versao });
    expect(pedido.status).toBe(201);
    const { codigo_curto } = z.object({ codigo_curto: z.string() }).parse(await pedido.json());
    const noHub = async () => {
      const { client, db } = await openDatabase({ url: hubDb });
      try { return { codigos: (await db.select().from(pre_inscricoes_fila)).map((item) => item.codigo_curto), cursor: (await db.select().from(entradas_hub_cursores))[0]?.seq ?? 0 }; }
      finally { client.close(); }
    };

    // Conexão ruim de verdade: o intermediário entrega os eventos e derruba só a leitura. O envio não pode parar por isso.
    let leituras = 0;
    intermediario = createHttpServer((requisicao, resposta) => {
      if (requisicao.url?.startsWith("/api/v1/sync/entradas/")) { leituras++; requisicao.socket.destroy(); return; }
      const partes: Buffer[] = [];
      requisicao.on("data", (parte: Buffer) => partes.push(parte));
      requisicao.on("end", () => {
        void fetch(`${cloudApiUrl}${requisicao.url ?? ""}`, { method: requisicao.method ?? "GET", ...(partes.length ? { body: Buffer.concat(partes) } : {}), headers: { "content-type": "application/json", authorization: requisicao.headers.authorization ?? "", "x-hub-device-id": deviceId } })
          .then(async (origem) => { resposta.writeHead(origem.status, { "content-type": "application/json" }).end(await origem.text()); });
      });
    });
    await new Promise<void>((resolve) => intermediario?.listen(0, "127.0.0.1", resolve));
    const meio = intermediario.address();
    if (!meio || typeof meio === "string") throw new Error("Porta de teste indisponível.");
    registro.mockClear();
    worker = await criarWorkerSync({ databaseUrl: hubDb, cloudApiUrl: `http://127.0.0.1:${meio.port}`, token, hubDeviceId: deviceId }, anotar);
    expect(await worker.executarUmaVez()).toBe(2);
    expect(await worker.executarUmaVez()).toBe(0);
    expect(leituras).toBeGreaterThanOrEqual(2);
    // O envio deu certo, a leitura não: enquanto faltar uma das direções, não conta como sincronizado.
    expect(contatos.splice(0)).toEqual(["OFFLINE", "OFFLINE"]);
    expect(registro.mock.calls).toEqual([["Leitura de pré-filas e pagamentos online interrompida: Falha de conexão ou resposta inválida da nuvem."]]);
    expect(await noHub()).toMatchObject({ cursor: 0, codigos: expect.not.arrayContaining([codigo_curto]) });
    await worker.parar();

    worker = await criarWorkerSync({ databaseUrl: hubDb, cloudApiUrl, token, hubDeviceId: deviceId }, anotar);
    expect(await worker.executarUmaVez()).toBe(0);
    expect(contatos.splice(0)).toEqual(["ONLINE"]);
    const recebido = await noHub();
    expect(recebido.codigos).toContain(codigo_curto);
    expect(recebido.cursor).toBeGreaterThan(0);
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
    registro.mockRestore();
    await worker?.parar();
    intermediario?.closeAllConnections();
    intermediario?.close();
    await hub?.close();
    await nuvem?.close();
    await rm(pasta, { recursive: true, force: true });
  }
}, 35_000);
