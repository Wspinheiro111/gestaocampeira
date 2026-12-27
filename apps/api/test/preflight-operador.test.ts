import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { hub_authorities, mutation_receipts, openDatabase, preflight_checklists, rodeios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";
import { autorizacaoColetaSchema, validarAutorizacaoColeta } from "../src/preflight/autorizacao-coleta.js";
import { cadastrarComputador, prepararPacote } from "./apoio-parque.js";

it.each(["à mão", "com código"])("computador configurado %s: autoriza operador a executar provas reais no Hub sem divulgar a credencial de serviço", async (modo) => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-coleta-operador-"));
  const urlCloud = pathToFileURL(join(pasta, "cloud.db")).href, urlHub = pathToFileURL(join(pasta, "hub.db")).href;
  const manual = "credencial-exclusiva-de-servico-para-teste-de-operador";
  const tenant = "018f7f11-0000-7000-8000-000000000001", rodeio = "018f7f11-0000-7000-8000-000000000003";
  const patrao = "018f7f11-0000-7000-8000-000000000064", juiz = "018f7f11-0000-7000-8000-000000000067";
  const pacote = await prepararPacote();
  let token = manual, device = v7();
  const opcoes = { jwtSecret: "segredo-exclusivo-do-teste-do-operador-maior-que-32-bytes", webOrigin: "http://localhost:3000" };
  let cloud: Awaited<ReturnType<typeof criarApi>> | undefined, hub: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    for (const url of [urlCloud, urlHub]) execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url } });
    execFileSync(process.execPath, ["--import", "tsx", "src/seed.ts"], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: urlCloud } });
    const { client, db } = await openDatabase({ url: urlCloud });
    try {
      await db.update(rodeios).set({ status: "INSCRICOES_ABERTAS" }).where(eq(rodeios.id, rodeio));
      if (modo === "com código") ({ token, device } = await cadastrarComputador(db, tenant));
    } finally { client.close(); }
    const nuvem = modo === "com código" ? { instalacao: pacote.config } : { hubSyncCredentials: [{ tenantId: tenant, token }] };
    cloud = await criarApi({ ...opcoes, databaseUrl: urlCloud, ...nuvem });
    const cloudUrl = await cloud.listen({ host: "127.0.0.1", port: 0 });
    hub = await criarApi({ ...opcoes, databaseUrl: urlHub, servico: "HUB", cloudApiUrl: cloudUrl, hubSyncToken: token, hubDeviceId: device });
    const hubUrl = await hub.listen({ host: "127.0.0.1", port: 0 });
    const post = (url: string, body: unknown, credencial?: string) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...(credencial ? { authorization: `Bearer ${credencial}` } : {}) }, body: JSON.stringify(body) });
    const identidade = await fetch(`${hubUrl}/api/v1/preflight/identidade`);
    expect(await identidade.json()).toEqual({ hub_device_id: device });
    const usuario = cloud.jwt.sign({ sub: patrao, tenant_id: tenant, rodeio_id: rodeio });
    const naoAutorizado = cloud.jwt.sign({ sub: juiz, tenant_id: tenant, rodeio_id: rodeio });
    const pedido = { client_mutation_id: v7(), coleta_id: v7(), hub_device_id: device };
    const url = `${cloudUrl}/api/v1/rodeios/${rodeio}/preflight/autorizar-coleta`;
    expect((await post(url, pedido)).status).toBe(401);
    expect((await post(url, pedido, naoAutorizado)).status).toBe(403);
    const emitida = await post(url, pedido, usuario);
    expect(emitida.status).toBe(200);
    const autorizacao = z.object({ conteudo: z.object({ hub_device_id: z.string(), coleta_id: z.string() }).passthrough(), assinatura: z.string() }).parse(await emitida.json());
    const completa = autorizacaoColetaSchema.parse(autorizacao);
    expect(validarAutorizacaoColeta(completa, token, v7())).toBeNull();
    const expirada = { ...completa.conteudo, emitida_em: "2020-01-01T00:00:00.000Z", expira_em: "2020-01-01T00:05:00.000Z" };
    const assinaturaExpirada = createHmac("sha256", token).update(JSON.stringify(["gestao-campeira-preflight-coleta-v1", expirada.versao, expirada.client_mutation_id, expirada.coleta_id, expirada.tenant_id, expirada.rodeio_id, expirada.usuario_id, expirada.papel, expirada.hub_device_id, expirada.emitida_em, expirada.expira_em])).digest("hex");
    expect(validarAutorizacaoColeta({ conteudo: expirada, assinatura: assinaturaExpirada }, token, device)).toBeNull();
    expect(JSON.stringify(autorizacao)).not.toContain(token);
    expect(await (await post(url, pedido, usuario)).json()).toEqual(autorizacao);
    expect((await post(url, { ...pedido, coleta_id: v7() }, usuario)).status).toBe(409);
    const comando = `${hubUrl}/api/v1/preflight/coletar-operador`;
    expect((await post(comando, { ...autorizacao, assinatura: "0".repeat(64) })).status).toBe(403);
    expect((await post(comando, { ...autorizacao, conteudo: { ...autorizacao.conteudo, hub_device_id: v7() } })).status).toBe(403);
    const resultado = await post(comando, autorizacao);
    expect(resultado.status).toBe(200);
    expect(await resultado.json()).toMatchObject({ rodeio_id: rodeio, hub_device_id: device, aprova_preflight: false });
    expect((await post(comando, autorizacao)).status).toBe(200);
    expect((await post(url, { client_mutation_id: v7(), coleta_id: v7(), hub_device_id: v7() }, usuario)).status).toBe(409);
    const { client: leitor, db: banco } = await openDatabase({ url: urlCloud });
    try {
      const [lista] = await banco.select().from(preflight_checklists).where(eq(preflight_checklists.rodeio_id, rodeio));
      expect(lista).toMatchObject({ check_banco_wal_ok: 1, check_ensaio_5_armadas_ok: 1, check_https_lan_ok: 0, check_impressora_ok: 0, check_tablet_jurado_ok: 0, check_contingencia_pdf_ok: 0, aprovado: 0 });
      expect(await banco.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, pedido.coleta_id))).toHaveLength(1);
      expect(await banco.select().from(hub_authorities).where(eq(hub_authorities.rodeio_id, rodeio))).toHaveLength(0);
    } finally { leitor.close(); }
  } finally { await hub?.close(); await cloud?.close(); await rm(pasta, { recursive: true, force: true }); await pacote.apagar(); }
}, 45_000);
