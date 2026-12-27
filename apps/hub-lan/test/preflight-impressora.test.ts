import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { openDatabase, preflight_impressoes } from "@gestao-campeira/db";
import { imprimirPreVoo } from "@gestao-campeira/thermal";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { criarHub } from "../src/app.js";

it("envia ticket por TCP real uma única vez e preserva o recibo após reiniciar o Hub", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-teste-impressora-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const token = "credencial-exclusiva-da-impressora-de-ensaio";
  const device = v7(), rodeio = v7(), mutation = v7();
  const pacotes: Buffer[] = [];
  let conexoes = 0, recebeu: (() => void) | undefined;
  const recebido = new Promise<void>((resolve) => { recebeu = resolve; });
  const impressora = createServer((socket) => { conexoes++; socket.on("data", (chunk: Buffer) => pacotes.push(chunk)); socket.once("end", () => recebeu?.()); });
  let hub: Awaited<ReturnType<typeof criarHub>> | undefined;
  try {
    execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl } });
    impressora.listen(0, "127.0.0.1");
    await once(impressora, "listening");
    const endereco = impressora.address();
    if (!endereco || typeof endereco === "string") throw new Error("Porta de teste indisponível.");
    const opcoes = { databaseUrl, jwtSecret: "segredo-exclusivo-de-impressao-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", portalUrl: "https://rodeio.example", hubSyncToken: token, hubDeviceId: device,
      perfilTermico: { larguraMm: 58 as const, codificacao: "cp860" as const }, destinoTermico: { modo: "TCP" as const, host: "127.0.0.1", porta: endereco.port } };
    hub = await criarHub(opcoes);
    const corpo = { client_mutation_id: mutation, rodeio_id: rodeio, entidade: "CTG de teste", evento: "Rodeio de teste" };
    const solicitar = (payload: object, credencial = token) => {
      if (!hub) throw new Error("Hub de teste indisponível.");
      return hub.inject({ method: "POST", url: "/api/v1/preflight/impressora/enviar", headers: { authorization: `Bearer ${credencial}` }, payload });
    };
    expect((await solicitar(corpo, "credencial-incorreta")).statusCode).toBe(401);
    expect((await solicitar({ ...corpo, evento: "Teste\u001b@" })).statusCode).toBe(422);
    const concorrentes = await Promise.all([solicitar(corpo), solicitar(corpo)]);
    expect(concorrentes.map((item) => item.statusCode)).toEqual([200, 200]);
    const primeira = concorrentes.find((item) => item.json().estado === "ENVIADO");
    if (!primeira) throw new Error("Nenhuma chamada concluiu o envio.");
    expect(concorrentes.every((item) => ["EM_ENVIO", "ENVIADO"].includes(item.json().estado))).toBe(true);
    const resultado = primeira.json();
    expect(resultado).toMatchObject({ client_mutation_id: mutation, rodeio_id: rodeio, hub_device_id: device, estado: "ENVIADO", comprovada_fisicamente: false, aprova_preflight: false });
    await recebido;
    expect(conexoes).toBe(1);
    expect(await (await solicitar(corpo)).json()).toEqual(resultado);
    expect((await solicitar({ ...corpo, evento: "Outro rodeio" })).statusCode).toBe(409);
    await hub.close();
    hub = await criarHub(opcoes);
    expect(await (await solicitar(corpo)).json()).toEqual(resultado);
    expect(conexoes).toBe(1);
    await hub.close();
    const { destinoTermico: _destino, ...semDestino } = opcoes;
    hub = await criarHub(semDestino);
    expect(await (await solicitar(corpo)).json()).toEqual(resultado);
    expect((await solicitar({ ...corpo, client_mutation_id: v7() })).statusCode).toBe(503);
    expect(conexoes).toBe(1);
    // Sem o endereço que vai no comprovante, o teste do pré-voo não passa: nada é impresso e o ticket antigo continua consultável.
    await hub.close();
    const { portalUrl: _portal, ...semPortal } = opcoes;
    hub = await criarHub(semPortal);
    expect(await (await solicitar(corpo)).json()).toEqual(resultado);
    const recusado = await solicitar({ ...corpo, client_mutation_id: v7() });
    expect([recusado.statusCode, recusado.json().erro]).toEqual([503, expect.stringContaining("endereço público do portal")]);
    expect(conexoes).toBe(1);
    const { client, db } = await openDatabase({ url: databaseUrl });
    try {
      const [registro] = await db.select().from(preflight_impressoes).where(eq(preflight_impressoes.client_mutation_id, mutation));
      if (!registro) throw new Error("Recibo de impressão ausente.");
      expect(Buffer.concat(pacotes)).toEqual(Buffer.from(imprimirPreVoo(opcoes.perfilTermico, { entidade: corpo.entidade, evento: corpo.evento, referencia: registro.referencia, solicitadoEm: registro.criado_em })));
      await client.execute("PRAGMA recursive_triggers = OFF");
      await expect(client.execute({ sql: "DELETE FROM preflight_impressoes WHERE client_mutation_id = ?", args: [mutation] })).rejects.toThrow();
      await expect(client.execute({ sql: "UPDATE preflight_impressoes SET status = 'EM_ENVIO' WHERE client_mutation_id = ?", args: [mutation] })).rejects.toThrow();
      await expect(client.execute({ sql: "INSERT OR REPLACE INTO preflight_impressoes (client_mutation_id, rodeio_id, device_id, request_hash, referencia, status, criado_em, atualizado_em) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", args: [mutation, rodeio, device, "outro", registro.referencia, "EM_ENVIO", registro.criado_em, registro.criado_em] })).rejects.toThrow();
      await expect(client.execute({ sql: "INSERT INTO mutation_receipts (client_mutation_id, tenant_id, request_hash, result_json, created_at) VALUES (?, ?, ?, ?, ?)", args: [mutation, v7(), "x", "{}", registro.criado_em] })).rejects.toThrow();
    } finally { client.close(); }
  } finally { await hub?.close(); if (impressora.listening) await new Promise<void>((resolve) => impressora.close(() => resolve())); await rm(pasta, { recursive: true, force: true }); }
}, 30_000);

it("não declara impressão física quando somente existe pré-visualização", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-previa-impressora-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href, token = "credencial-exclusiva-de-previsualizacao-para-o-teste";
  let hub: Awaited<ReturnType<typeof criarHub>> | undefined;
  try {
    execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl } });
    hub = await criarHub({ databaseUrl, jwtSecret: "segredo-exclusivo-de-previsualizacao-com-32-bytes", webOrigin: "http://localhost:3000", portalUrl: "https://rodeio.example", hubSyncToken: token, hubDeviceId: v7(), destinoTermico: { modo: "PREVIEW_ONLY" } });
    const resposta = await hub.inject({ method: "POST", url: "/api/v1/preflight/impressora/enviar", headers: { authorization: `Bearer ${token}` }, payload: { client_mutation_id: v7(), rodeio_id: v7(), entidade: "Entidade de teste", evento: "Rodeio de teste" } });
    expect(resposta.statusCode).toBe(200);
    expect(resposta.json()).toMatchObject({ estado: "PREVIA", prova: null, comprovada_fisicamente: false, aprova_preflight: false });
  } finally { await hub?.close(); await rm(pasta, { recursive: true, force: true }); }
}, 30_000);

it("não reenvia automaticamente quando o resultado do transporte é incerto", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-impressora-incerta-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href, token = "credencial-exclusiva-para-teste-de-transporte-incerto";
  const deviceId = v7(), mutationId = v7(), rodeioId = v7();
  const portaTemporaria = createServer();
  let hub: Awaited<ReturnType<typeof criarHub>> | undefined;
  let recebimentos = 0;
  const impressora = createServer((socket) => { recebimentos++; socket.resume(); });
  try {
    execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl } });
    portaTemporaria.listen(0, "127.0.0.1");
    await once(portaTemporaria, "listening");
    const endereco = portaTemporaria.address();
    if (!endereco || typeof endereco === "string") throw new Error("Porta de teste indisponível.");
    await new Promise<void>((resolve) => portaTemporaria.close(() => resolve()));
    const opcoes = { databaseUrl, jwtSecret: "segredo-exclusivo-de-incerteza-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", portalUrl: "https://rodeio.example", hubSyncToken: token, hubDeviceId: deviceId,
      destinoTermico: { modo: "TCP" as const, host: "127.0.0.1", porta: endereco.port } };
    hub = await criarHub(opcoes);
    const payload = { client_mutation_id: mutationId, rodeio_id: rodeioId, entidade: "CTG de teste", evento: "Rodeio de teste" };
    const primeira = await hub.inject({ method: "POST", url: "/api/v1/preflight/impressora/enviar", headers: { authorization: `Bearer ${token}` }, payload });
    expect(primeira.statusCode).toBe(200);
    expect(primeira.json()).toMatchObject({ estado: "INCERTO", prova: null, comprovada_fisicamente: false, aprova_preflight: false });
    impressora.listen(endereco.port, "127.0.0.1");
    await once(impressora, "listening");
    await hub.close();
    hub = await criarHub(opcoes);
    const repetida = await hub.inject({ method: "POST", url: "/api/v1/preflight/impressora/enviar", headers: { authorization: `Bearer ${token}` }, payload });
    expect(repetida.json()).toEqual(primeira.json());
    expect(recebimentos).toBe(0);
  } finally {
    await hub?.close();
    if (portaTemporaria.listening) await new Promise<void>((resolve) => portaTemporaria.close(() => resolve()));
    if (impressora.listening) await new Promise<void>((resolve) => impressora.close(() => resolve()));
    await rm(pasta, { recursive: true, force: true });
  }
}, 30_000);
