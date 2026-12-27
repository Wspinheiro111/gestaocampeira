import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { hub_authorities, mutation_receipts, openDatabase, preflight_checklists, rodeios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { criarApi } from "../src/app.js";

it("recupera o recibo após a resposta da nuvem se perder sem duplicar a prova", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-preflight-recuperacao-"));
  const urlCloud = pathToFileURL(join(pasta, "cloud.db")).href, urlHub = pathToFileURL(join(pasta, "hub.db")).href;
  const token = "credencial-exclusiva-de-servico-para-teste-de-recuperacao";
  const tenantId = "018f7f11-0000-7000-8000-000000000001", rodeioId = "018f7f11-0000-7000-8000-000000000003", deviceId = v7();
  const opcoes = { jwtSecret: "segredo-exclusivo-de-integracao-com-mais-de-32-bytes", webOrigin: "http://localhost:3000" };
  let cloud: Awaited<ReturnType<typeof criarApi>> | undefined, hub: Awaited<ReturnType<typeof criarApi>> | undefined, segundoHub: Awaited<ReturnType<typeof criarApi>> | undefined;
  let requisicoesPost = 0, consultas = 0, interromperResposta = true;
  let cloudUrl = "";
  // Proxy TCP real: entrega o POST à nuvem, espera a confirmação e interrompe a resposta.
  const proxy = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const method = req.method ?? "GET";
      if (method === "POST") requisicoesPost++; else consultas++;
      const resposta = await fetch(new URL(req.url ?? "/", cloudUrl), { method,
        headers: { authorization: req.headers.authorization ?? "", ...(method === "POST" ? { "content-type": "application/json" } : {}) },
        ...(method === "POST" ? { body: Buffer.concat(chunks) } : {}), redirect: "error" });
      const corpo = Buffer.from(await resposta.arrayBuffer());
      if (method === "POST" && interromperResposta) { interromperResposta = false; req.socket.destroy(); return; }
      res.writeHead(resposta.status, { "content-type": resposta.headers.get("content-type") ?? "application/json" });
      res.end(corpo);
    })().catch(() => res.destroy());
  });
  try {
    for (const url of [urlCloud, urlHub]) execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url } });
    execFileSync(process.execPath, ["--import", "tsx", "src/seed.ts"], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: urlCloud } });
    const { client, db } = await openDatabase({ url: urlCloud });
    try { await db.update(rodeios).set({ status: "INSCRICOES_ABERTAS" }).where(eq(rodeios.id, rodeioId)); } finally { client.close(); }
    cloud = await criarApi({ ...opcoes, databaseUrl: urlCloud, hubSyncCredentials: [{ tenantId, token }] });
    cloudUrl = await cloud.listen({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve, reject) => { proxy.once("error", reject); proxy.listen(0, "127.0.0.1", resolve); });
    const endereco = proxy.address();
    if (!endereco || typeof endereco === "string") throw new Error("Proxy de teste sem porta.");
    hub = await criarApi({ ...opcoes, databaseUrl: urlHub, servico: "HUB", cloudApiUrl: `http://127.0.0.1:${endereco.port}`, hubSyncToken: token, hubDeviceId: deviceId });
    let hubUrl = await hub.listen({ host: "127.0.0.1", port: 0 });
    const id = v7();
    const solicitar = (body: object, credencial = token) => fetch(`${hubUrl}/api/v1/preflight/coletar-e-enviar`, { method: "POST", headers: { authorization: `Bearer ${credencial}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const pedido = { client_mutation_id: id, rodeio_id: rodeioId };
    expect((await solicitar(pedido, "credencial-invalida")).status).toBe(401);
    const primeira = await solicitar(pedido);
    expect(primeira.status).toBe(503);
    expect(requisicoesPost).toBe(1);
    await hub.close();
    hub = await criarApi({ ...opcoes, databaseUrl: urlHub, servico: "HUB", cloudApiUrl: `http://127.0.0.1:${endereco.port}`, hubSyncToken: token, hubDeviceId: deviceId });
    hubUrl = await hub.listen({ host: "127.0.0.1", port: 0 });
    const repetida = await solicitar(pedido);
    expect(repetida.status).toBe(200);
    expect(await repetida.json()).toMatchObject({ rodeio_id: rodeioId, hub_device_id: deviceId, aprova_preflight: false });
    expect(requisicoesPost).toBe(1);
    expect(consultas).toBe(2);
    expect((await solicitar({ ...pedido, rodeio_id: v7() })).status).toBe(409);
    segundoHub = await criarApi({ ...opcoes, databaseUrl: urlHub, servico: "HUB", cloudApiUrl: `http://127.0.0.1:${endereco.port}`, hubSyncToken: token, hubDeviceId: deviceId });
    const segundoHubUrl = await segundoHub.listen({ host: "127.0.0.1", port: 0 });
    const outroPedido = { client_mutation_id: v7(), rodeio_id: rodeioId };
    const concorrentes = await Promise.all([
      solicitar(outroPedido),
      fetch(`${segundoHubUrl}/api/v1/preflight/coletar-e-enviar`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(outroPedido) }),
    ]);
    expect(concorrentes.map((item) => item.status)).toEqual([200, 200]);
    expect(await concorrentes[0]?.json()).toEqual(await concorrentes[1]?.json());
    const { client: verificar, db: banco } = await openDatabase({ url: urlCloud });
    try {
      expect(await banco.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, id))).toHaveLength(1);
      expect(await banco.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, outroPedido.client_mutation_id))).toHaveLength(1);
      expect(await banco.select().from(hub_authorities).where(eq(hub_authorities.rodeio_id, rodeioId))).toHaveLength(0);
      expect(await banco.select().from(preflight_checklists).where(eq(preflight_checklists.rodeio_id, rodeioId))).toMatchObject([{ aprovado: 0, check_banco_wal_ok: 1, check_ensaio_5_armadas_ok: 1 }]);
    } finally { verificar.close(); }
    proxy.closeAllConnections();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    const indisponivel = await fetch(`${segundoHubUrl}/api/v1/preflight/coletar-e-enviar`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ client_mutation_id: v7(), rodeio_id: rodeioId }) });
    expect(indisponivel.status).toBe(503);
  } finally {
    await hub?.close();
    await segundoHub?.close();
    proxy.closeAllConnections();
    if (proxy.listening) await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await cloud?.close();
    await rm(pasta, { recursive: true, force: true });
  }
}, 45_000);
