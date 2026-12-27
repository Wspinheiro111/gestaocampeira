import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
import { audit_logs, canchas, mutation_receipts, openDatabase, preflight_checklists, rodeios, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";
import { sessaoJuradoSchema, validarSessaoJurado } from "../src/preflight/sessao-jurado.js";
import { autorizacaoTabletSchema, validarAutorizacaoTablet } from "../src/preflight/autorizacao-tablet.js";
import { cadastrarComputador, prepararPacote } from "./apoio-parque.js";

it.each(["à mão", "com código"])("computador configurado %s: confirma presença de jurado por WebSocket real antes da importação, sem iniciar o rodeio", async (modo) => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-tablet-preflight-"));
  const urlCloud = pathToFileURL(join(pasta, "nuvem.db")).href, urlHub = pathToFileURL(join(pasta, "hub.db")).href;
  const manual = "credencial-exclusiva-para-conexao-de-jurado-em-teste";
  const tenant = "018f7f11-0000-7000-8000-000000000001", rodeio = "018f7f11-0000-7000-8000-000000000003";
  const diretor = "018f7f11-0000-7000-8000-000000000065", juiz = "018f7f11-0000-7000-8000-000000000067", cancha = v7();
  const pacote = await prepararPacote();
  let token = manual, device = v7();
  const opcoes = { jwtSecret: "segredo-exclusivo-do-teste-de-tablet-mais-de-32-bytes", webOrigin: "http://localhost:3000" };
  let cloud: Awaited<ReturnType<typeof criarApi>> | undefined, cloudOutra: Awaited<ReturnType<typeof criarApi>> | undefined, hub: Awaited<ReturnType<typeof criarApi>> | undefined;
  const sockets: Socket[] = [];
  try {
    for (const url of [urlCloud, urlHub]) execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url } });
    execFileSync(process.execPath, ["--import", "tsx", "src/seed.ts"], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: urlCloud } });
    const { client, db } = await openDatabase({ url: urlCloud });
    try {
      await db.update(rodeios).set({ status: "INSCRICOES_ABERTAS" }).where(eq(rodeios.id, rodeio));
      await db.insert(canchas).values({ id: cancha, tenant_id: tenant, rodeio_id: rodeio, nome: "Cancha de teste", codigo: "CT", created_at: new Date().toISOString() });
      if (modo === "com código") ({ token, device } = await cadastrarComputador(db, tenant));
    } finally { client.close(); }
    const nuvem = modo === "com código" ? { instalacao: pacote.config } : { hubSyncCredentials: [{ tenantId: tenant, token }] };
    cloud = await criarApi({ ...opcoes, databaseUrl: urlCloud, ...nuvem });
    const cloudUrl = await cloud.listen({ host: "127.0.0.1", port: 0 });
    hub = await criarApi({ ...opcoes, databaseUrl: urlHub, servico: "HUB", cloudApiUrl: cloudUrl, hubSyncToken: token, hubDeviceId: device });
    const hubUrl = await hub.listen({ host: "127.0.0.1", port: 0 });
    const tecnico = await hub.inject({ method: "POST", url: "/api/v1/preflight/coletar-e-enviar", headers: { authorization: `Bearer ${token}` }, payload: { client_mutation_id: v7(), rodeio_id: rodeio } });
    expect(tecnico.statusCode, tecnico.body).toBe(200);
    const tokenJuiz = cloud.jwt.sign({ sub: juiz, tenant_id: tenant, rodeio_id: rodeio });
    const tokenDiretor = cloud.jwt.sign({ sub: diretor, tenant_id: tenant, rodeio_id: rodeio });
    const solicitar = (url: string, auth: string, payload: object) => fetch(`${cloudUrl}${url}`, { method: "POST", headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, body: JSON.stringify(payload) });
    const pedidoSessao = { client_mutation_id: v7(), cancha_id: cancha };
    expect((await solicitar(`/api/v1/rodeios/${rodeio}/preflight/sessao-jurado`, tokenDiretor, pedidoSessao)).status).toBe(403);
    const [emitida, repetida] = await Promise.all([
      solicitar(`/api/v1/rodeios/${rodeio}/preflight/sessao-jurado`, tokenJuiz, pedidoSessao),
      solicitar(`/api/v1/rodeios/${rodeio}/preflight/sessao-jurado`, tokenJuiz, pedidoSessao),
    ]);
    if (!emitida || !repetida) throw new Error("As solicitações de sessão não retornaram.");
    expect(emitida.status).toBe(200);
    const sessao = sessaoJuradoSchema.parse(await emitida.json());
    expect(repetida.status).toBe(200);
    expect(await repetida.json()).toEqual(sessao);
    expect((await solicitar(`/api/v1/rodeios/${rodeio}/preflight/sessao-jurado`, tokenJuiz, { ...pedidoSessao, cancha_id: v7() })).status).toBe(409);
    expect(sessao.conteudo.hub_device_id).toBe(device);
    expect(validarSessaoJurado(sessao, token, device)).not.toBeNull();
    expect(validarSessaoJurado(sessao, token, v7())).toBeNull();
    const expirada = { ...sessao.conteudo, emitida_em: "2020-01-01T00:00:00.000Z", expira_em: "2020-01-01T00:05:00.000Z" };
    const assinaturaExpirada = createHmac("sha256", token).update(JSON.stringify(["gestao-campeira-preflight-jurado-v1", expirada.versao, expirada.client_mutation_id, expirada.tenant_id, expirada.rodeio_id, expirada.cancha_id, expirada.usuario_id, expirada.papel, expirada.hub_device_id, expirada.emitida_em, expirada.expira_em])).digest("hex");
    expect(validarSessaoJurado({ conteudo: expirada, assinatura: assinaturaExpirada }, token, device)).toBeNull();
    const invalido = io(`${hubUrl}/preflight`, { auth: { sessao: { ...sessao, assinatura: "0".repeat(64) } }, transports: ["websocket"], reconnection: false });
    sockets.push(invalido);
    await new Promise<void>((resolve, reject) => { invalido.once("connect", () => reject(new Error("Sessão adulterada foi aceita."))); invalido.once("connect_error", () => resolve()); });
    const operacional = io(hubUrl, { auth: { token: sessao }, transports: ["websocket"], reconnection: false });
    sockets.push(operacional);
    await new Promise<void>((resolve, reject) => { operacional.once("connect", () => reject(new Error("Sessão de pré-voo entrou na sala operacional."))); operacional.once("connect_error", () => resolve()); });
    const tablet = io(`${hubUrl}/preflight`, { auth: { sessao }, transports: ["websocket"], reconnection: false });
    sockets.push(tablet);
    await new Promise<void>((resolve, reject) => { tablet.once("connect", resolve); tablet.once("connect_error", reject); });
    const buscar = () => {
      if (!hub) throw new Error("Hub de teste indisponível.");
      return hub.inject({ method: "POST", url: "/api/v1/preflight/tablet/verificar", headers: { authorization: `Bearer ${token}` }, payload: { client_mutation_id: v7(), rodeio_id: rodeio, cancha_id: cancha } });
    };
    expect((await buscar()).statusCode).toBe(409);
    const ping = z.object({ ok: z.literal(true), codigo: z.string().regex(/^TC-[0-9A-F]{16}$/) }).parse(await tablet.timeout(2000).emitWithAck("preflight:ping"));
    const outroTablet = io(`${hubUrl}/preflight`, { auth: { sessao }, transports: ["websocket"], reconnection: false });
    sockets.push(outroTablet);
    await new Promise<void>((resolve, reject) => { outroTablet.once("connect", resolve); outroTablet.once("connect_error", reject); });
    const outroPing = z.object({ ok: z.literal(true), codigo: z.string() }).parse(await outroTablet.timeout(2000).emitWithAck("preflight:ping"));
    expect(outroPing.codigo).not.toBe(ping.codigo);
    const pedidoAutorizacao = { client_mutation_id: v7(), prova_id: v7(), cancha_id: cancha, hub_device_id: device, codigo_hash: createHash("sha256").update(ping.codigo).digest("hex") };
    const urlAutorizacao = `/api/v1/rodeios/${rodeio}/preflight/autorizar-verificacao-tablet`;
    expect((await solicitar(urlAutorizacao, tokenJuiz, pedidoAutorizacao)).status).toBe(403);
    const autorizada = await solicitar(urlAutorizacao, tokenDiretor, pedidoAutorizacao);
    expect(autorizada.status).toBe(200);
    const autorizacao = z.object({ conteudo: z.object({ prova_id: z.string() }).passthrough(), assinatura: z.string() }).parse(await autorizada.json());
    const completa = autorizacaoTabletSchema.parse(autorizacao);
    expect(validarAutorizacaoTablet(completa, token, v7())).toBeNull();
    const autorizacaoExpirada = { ...completa.conteudo, emitida_em: "2020-01-01T00:00:00.000Z", expira_em: "2020-01-01T00:05:00.000Z" };
    const assinaturaOperadorExpirada = createHmac("sha256", token).update(JSON.stringify(["gestao-campeira-preflight-tablet-operador-v1", autorizacaoExpirada.versao, autorizacaoExpirada.client_mutation_id, autorizacaoExpirada.prova_id, autorizacaoExpirada.tenant_id, autorizacaoExpirada.rodeio_id, autorizacaoExpirada.usuario_id, autorizacaoExpirada.papel, autorizacaoExpirada.hub_device_id, autorizacaoExpirada.cancha_id, autorizacaoExpirada.codigo_hash, autorizacaoExpirada.emitida_em, autorizacaoExpirada.expira_em])).digest("hex");
    expect(validarAutorizacaoTablet({ conteudo: autorizacaoExpirada, assinatura: assinaturaOperadorExpirada }, token, device)).toBeNull();
    expect(JSON.stringify(autorizacao)).not.toContain(ping.codigo);
    expect(JSON.stringify(autorizacao)).not.toContain(token);
    expect(await (await solicitar(urlAutorizacao, tokenDiretor, pedidoAutorizacao)).json()).toEqual(autorizacao);
    expect((await solicitar(urlAutorizacao, tokenDiretor, { ...pedidoAutorizacao, codigo_hash: "0".repeat(64) })).status).toBe(409);
    const codigoErrado = await solicitar(urlAutorizacao, tokenDiretor, { ...pedidoAutorizacao, client_mutation_id: v7(), prova_id: v7(), codigo_hash: "0".repeat(64) });
    expect(codigoErrado.status).toBe(200);
    const autorizacaoErrada = z.object({ conteudo: z.object({ prova_id: z.string() }).passthrough(), assinatura: z.string() }).parse(await codigoErrado.json());
    expect((await hub.inject({ method: "POST", url: "/api/v1/preflight/tablet/verificar-operador", payload: autorizacaoErrada })).statusCode).toBe(409);
    expect((await hub.inject({ method: "POST", url: "/api/v1/preflight/tablet/verificar-operador", payload: { ...autorizacao, assinatura: "0".repeat(64) } })).statusCode).toBe(403);
    const verificada = await hub.inject({ method: "POST", url: "/api/v1/preflight/tablet/verificar-operador", payload: autorizacao });
    expect(verificada.statusCode, verificada.body).toBe(200);
    expect(verificada.body).not.toContain(ping.codigo);
    const prova = z.object({ prova: z.object({ conteudo: z.object({ client_mutation_id: z.string() }).passthrough(), assinatura: z.string() }), aprova_preflight: z.literal(false) }).parse(verificada.json()).prova;
    tablet.disconnect();
    outroTablet.disconnect();
    let statusDesconectado = 0;
    for (let tentativa = 0; tentativa < 5; tentativa++) {
      statusDesconectado = (await buscar()).statusCode;
      if (statusDesconectado === 409) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(statusDesconectado).toBe(409);
    const mutation = v7();
    const confirmar = (payload: object, auth = tokenDiretor) => solicitar(`/api/v1/rodeios/${rodeio}/preflight/confirmar-tablet`, auth, payload);
    const pedido = { client_mutation_id: mutation, prova, codigo_exibido: ping.codigo };
    const recuperar = (payload: object, auth = tokenDiretor) => solicitar(`/api/v1/rodeios/${rodeio}/preflight/recuperar-confirmacao-tablet`, auth, payload);
    const consulta = { client_mutation_id: mutation, prova };
    expect((await recuperar(consulta, tokenJuiz)).status).toBe(403);
    expect((await recuperar(consulta)).status).toBe(404);
    expect((await confirmar(pedido, tokenJuiz)).status).toBe(403);
    expect((await confirmar({ ...pedido, codigo_exibido: "TC-0000000000000000" })).status).toBe(409);
    const { client: desativar, db: bancoAlteracao } = await openDatabase({ url: urlCloud });
    try {
      await bancoAlteracao.update(usuarios).set({ ativo: 0 }).where(eq(usuarios.id, juiz));
      expect((await confirmar(pedido)).status).toBe(409);
      await bancoAlteracao.update(usuarios).set({ ativo: 1 }).where(eq(usuarios.id, juiz));
    } finally { desativar.close(); }
    const resposta = await confirmar(pedido);
    expect(resposta.status).toBe(200);
    const dados = await resposta.json();
    expect(dados).toEqual({ rodeio_id: rodeio, conexao_jurado_confirmada: true, tela_jurado_verificada: true, contexto_seguro_confirmado: false, aprova_preflight: false });
    expect(await (await confirmar(pedido)).json()).toEqual(dados);
    const reciboRecuperado = await recuperar(consulta);
    expect(reciboRecuperado.status).toBe(200);
    expect(reciboRecuperado.headers.get("cache-control")).toBe("no-store");
    expect(await reciboRecuperado.json()).toEqual(dados);
    expect((await recuperar({ ...consulta, prova: { ...prova, assinatura: "0".repeat(64) } })).status).toBe(409);
    const outroOperador = cloud.jwt.sign({ sub: "018f7f11-0000-7000-8000-000000000064", tenant_id: tenant, rodeio_id: rodeio });
    expect((await recuperar(consulta, outroOperador)).status).toBe(409);
    const { client: alterarDepois, db: bancoDepois } = await openDatabase({ url: urlCloud });
    try {
      await bancoDepois.update(usuarios).set({ ativo: 0 }).where(eq(usuarios.id, juiz));
      expect(await (await recuperar(consulta)).json()).toEqual(dados);
      await bancoDepois.update(usuarios).set({ ativo: 1 }).where(eq(usuarios.id, juiz));
    } finally { alterarDepois.close(); }
    cloudOutra = await criarApi({ ...opcoes, databaseUrl: urlCloud, ...nuvem });
    const outraUrl = await cloudOutra.listen({ host: "127.0.0.1", port: 0 });
    const duplicada = await fetch(`${outraUrl}/api/v1/rodeios/${rodeio}/preflight/confirmar-tablet`, { method: "POST", headers: { authorization: `Bearer ${tokenDiretor}`, "content-type": "application/json" }, body: JSON.stringify({ ...pedido, client_mutation_id: v7() }) });
    expect(duplicada.status).toBe(409);
    const inicio = await solicitar(`/api/v1/rodeios/${rodeio}/iniciar-operacao`, tokenDiretor, { client_mutation_id: v7() });
    expect(inicio.status).toBe(409);
    const { client: leitor, db: banco } = await openDatabase({ url: urlCloud });
    try {
      const [checklist] = await banco.select().from(preflight_checklists).where(eq(preflight_checklists.rodeio_id, rodeio));
      if (!checklist) throw new Error("Checklist ausente.");
      expect(checklist).toMatchObject({ check_banco_wal_ok: 1, check_ensaio_5_armadas_ok: 1, check_tablet_jurado_ok: 1, check_https_lan_ok: 0, check_contingencia_pdf_ok: 0, aprovado: 0 });
      expect(checklist.detalhes_diagnostico_json).not.toContain(ping.codigo);
      const auditoria = await banco.select().from(audit_logs).where(eq(audit_logs.registro_id, checklist.id));
      expect(auditoria).toMatchObject([{ acao: "CONFIRMAR_CONEXAO_JURADO_PREFLIGHT", usuario_id: diretor, device_id: device }]);
      expect(JSON.stringify(auditoria)).not.toContain(ping.codigo);
      expect(await banco.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, mutation))).toHaveLength(1);
      expect(await banco.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, prova.conteudo.client_mutation_id))).toHaveLength(1);
    } finally { leitor.close(); }
  } finally { for (const socket of sockets) socket.disconnect(); await hub?.close(); await cloudOutra?.close(); await cloud?.close(); await rm(pasta, { recursive: true, force: true }); await pacote.apagar(); }
}, 45_000);
