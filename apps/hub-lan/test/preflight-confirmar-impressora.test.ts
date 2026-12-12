import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { criarApi } from "@gestao-campeira/api";
import { audit_logs, mutation_receipts, openDatabase, preflight_checklists, rodeios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { z } from "zod";
import { criarHub } from "../src/app.js";

it("confirma o código do ticket recebido por TCP, com autorização e auditoria sem liberar o rodeio", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-confirmar-ticket-"));
  const urlCloud = pathToFileURL(join(pasta, "nuvem.db")).href, urlHub = pathToFileURL(join(pasta, "hub.db")).href;
  const token = "credencial-exclusiva-de-impressao-para-integracao-real";
  const tenant = "018f7f11-0000-7000-8000-000000000001", rodeio = "018f7f11-0000-7000-8000-000000000003";
  const diretor = "018f7f11-0000-7000-8000-000000000065", juiz = "018f7f11-0000-7000-8000-000000000067", device = v7();
  const opcoes = { jwtSecret: "segredo-exclusivo-do-teste-de-impressora-32-bytes", webOrigin: "http://localhost:3000" };
  const pacotes: Buffer[] = [];
  let notificar: (() => void) | undefined;
  const recebido = new Promise<void>((resolve) => { notificar = resolve; });
  const impressora = createServer((socket) => { socket.on("data", (dados: Buffer) => pacotes.push(dados)); socket.once("end", () => notificar?.()); });
  let cloud: Awaited<ReturnType<typeof criarApi>> | undefined, cloudOutra: Awaited<ReturnType<typeof criarApi>> | undefined, hub: Awaited<ReturnType<typeof criarHub>> | undefined;
  try {
    for (const url of [urlCloud, urlHub]) execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url } });
    execFileSync(process.execPath, ["--import", "tsx", "src/seed.ts"], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: urlCloud } });
    const { client, db } = await openDatabase({ url: urlCloud });
    try { await db.update(rodeios).set({ status: "INSCRICOES_ABERTAS" }).where(eq(rodeios.id, rodeio)); } finally { client.close(); }
    cloud = await criarApi({ ...opcoes, databaseUrl: urlCloud, hubSyncCredentials: [{ tenantId: tenant, token }] });
    const cloudUrl = await cloud.listen({ host: "127.0.0.1", port: 0 });
    impressora.listen(0, "127.0.0.1");
    await once(impressora, "listening");
    const endereco = impressora.address();
    if (!endereco || typeof endereco === "string") throw new Error("Impressora de teste sem porta.");
    hub = await criarHub({ ...opcoes, databaseUrl: urlHub, cloudApiUrl: cloudUrl, hubSyncToken: token, hubDeviceId: device,
      destinoTermico: { modo: "TCP", host: "127.0.0.1", porta: endereco.port } });
    const tecnico = await hub.inject({ method: "POST", url: "/api/v1/preflight/coletar-e-enviar", headers: { authorization: `Bearer ${token}` }, payload: { client_mutation_id: v7(), rodeio_id: rodeio } });
    expect(tecnico.statusCode, tecnico.body).toBe(200);
    const enviado = await hub.inject({ method: "POST", url: "/api/v1/preflight/impressora/enviar", headers: { authorization: `Bearer ${token}` },
      payload: { client_mutation_id: v7(), rodeio_id: rodeio, entidade: "CTG Sentinela das Missões", evento: "Rodeio de ensaio — Pré-Voo pendente" } });
    expect(enviado.statusCode, enviado.body).toBe(200);
    expect(enviado.json()).toMatchObject({ estado: "ENVIADO", comprovada_fisicamente: false, aprova_preflight: false });
    await recebido;
    const codigo = Buffer.concat(pacotes).toString("latin1").match(/PV-[0-9A-F]{16}/)?.[0];
    if (!codigo) throw new Error("Código não encontrado nos bytes recebidos pela impressora de teste.");
    expect(enviado.body).not.toContain(codigo);
    const prova = z.object({ prova: z.object({ conteudo: z.object({ client_mutation_id: z.string() }).passthrough(), assinatura: z.string() }) }).parse(enviado.json()).prova;
    const mutation = v7(), usuario = cloud.jwt.sign({ sub: diretor, tenant_id: tenant, rodeio_id: rodeio });
    const usuarioJuiz = cloud.jwt.sign({ sub: juiz, tenant_id: tenant, rodeio_id: rodeio });
    const confirmar = (payload: object, auth = usuario) => fetch(`${cloudUrl}/api/v1/rodeios/${rodeio}/preflight/confirmar-impressora`, { method: "POST", headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, body: JSON.stringify(payload) });
    const pedido = { client_mutation_id: mutation, prova, codigo_impresso: codigo };
    cloudOutra = await criarApi({ ...opcoes, databaseUrl: urlCloud, hubSyncCredentials: [{ tenantId: tenant, token }] });
    const outroUrl = await cloudOutra.listen({ host: "127.0.0.1", port: 0 });
    const { client: troca, db: bancoTroca } = await openDatabase({ url: urlCloud });
    try {
      await bancoTroca.update(rodeios).set({ nome: "Outro nome de evento" }).where(eq(rodeios.id, rodeio));
      const divergente = await fetch(`${outroUrl}/api/v1/rodeios/${rodeio}/preflight/confirmar-impressora`, { method: "POST", headers: { authorization: `Bearer ${usuario}`, "content-type": "application/json" }, body: JSON.stringify(pedido) });
      expect(divergente.status).toBe(409);
      await bancoTroca.update(rodeios).set({ nome: "Rodeio de ensaio — Pré-Voo pendente" }).where(eq(rodeios.id, rodeio));
    } finally { troca.close(); }
    expect((await confirmar(pedido, usuarioJuiz)).status).toBe(403);
    expect((await confirmar({ ...pedido, codigo_impresso: "PV-0000000000000000" })).status).toBe(409);
    const confirmacao = await confirmar(pedido);
    expect(confirmacao.status).toBe(200);
    const resposta = await confirmacao.json();
    expect(resposta).toEqual({ rodeio_id: rodeio, impressora_confirmada: true, aprova_preflight: false });
    expect(await (await confirmar(pedido)).json()).toEqual(resposta);
    expect((await confirmar({ ...pedido, client_mutation_id: v7() })).status).toBe(409);
    const inicio = await fetch(`${cloudUrl}/api/v1/rodeios/${rodeio}/iniciar-operacao`, { method: "POST", headers: { authorization: `Bearer ${usuario}`, "content-type": "application/json" }, body: JSON.stringify({ client_mutation_id: v7() }) });
    expect(inicio.status).toBe(409);
    const { client: leitor, db: banco } = await openDatabase({ url: urlCloud });
    try {
      const [checklist] = await banco.select().from(preflight_checklists).where(eq(preflight_checklists.rodeio_id, rodeio));
      if (!checklist) throw new Error("Checklist ausente.");
      expect(checklist).toMatchObject({ check_banco_wal_ok: 1, check_ensaio_5_armadas_ok: 1, check_impressora_ok: 1, check_https_lan_ok: 0, check_tablet_jurado_ok: 0, check_contingencia_pdf_ok: 0, aprovado: 0 });
      expect(checklist.detalhes_diagnostico_json).not.toContain(codigo);
      const auditoria = await banco.select().from(audit_logs).where(eq(audit_logs.registro_id, checklist.id));
      expect(auditoria).toMatchObject([{ acao: "CONFIRMAR_IMPRESSORA_PREFLIGHT", usuario_id: diretor, pin_verificado: 0, device_id: device }]);
      expect(JSON.stringify(auditoria)).not.toContain(codigo);
      const recibo = await banco.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, mutation));
      expect(recibo).toHaveLength(1);
      expect(JSON.stringify(recibo)).not.toContain(codigo);
      const reciboTicket = await banco.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, prova.conteudo.client_mutation_id));
      expect(reciboTicket).toHaveLength(1);
      expect(JSON.stringify(reciboTicket)).not.toContain(codigo);
    } finally { leitor.close(); }
  } finally { await hub?.close(); await cloudOutra?.close(); await cloud?.close(); if (impressora.listening) await new Promise<void>((resolve) => impressora.close(() => resolve())); await rm(pasta, { recursive: true, force: true }); }
}, 45_000);
