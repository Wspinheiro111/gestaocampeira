import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
import { criarApi } from "@gestao-campeira/api";
import { audit_logs, canchas, openDatabase, preflight_checklists, rodeios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { criarHub } from "../src/app.js";

const tenant = "018f7f11-0000-7000-8000-000000000001", rodeio = "018f7f11-0000-7000-8000-000000000003";
const usuarios = { patrao: "018f7f11-0000-7000-8000-000000000064", diretor: "018f7f11-0000-7000-8000-000000000065", juiz: "018f7f11-0000-7000-8000-000000000067" };
const registro = z.record(z.string(), z.unknown());
const resumir = (texto: string | Uint8Array) => createHash("sha256").update(texto).digest("hex");

it("cenário 13: sem pré-voo aprovado o início é recusado; com os seis itens conferidos e a liberação da direção, é aceito", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-cenario-13-"));
  const urlCloud = pathToFileURL(join(pasta, "nuvem.db")).href, urlHub = pathToFileURL(join(pasta, "hub.db")).href, urlOutro = pathToFileURL(join(pasta, "outro-hub.db")).href;
  const token = "credencial-exclusiva-do-cenario-treze-em-teste", device = v7(), outroDevice = v7(), cancha = v7();
  const opcoes = { jwtSecret: "segredo-exclusivo-do-cenario-treze-com-32-bytes", webOrigin: "https://campeira.teste", portalUrl: "https://rodeio.example" };
  const sockets: Socket[] = [], pacotes: Buffer[] = [];
  let aoImprimir: (() => void) | undefined;
  const impressora = createServer((socket) => { socket.on("data", (dados: Buffer) => pacotes.push(dados)); socket.once("end", () => aoImprimir?.()); });
  const servicos: { close(): Promise<unknown> }[] = [];
  try {
    const banco = fileURLToPath(new URL("../../../packages/db/", import.meta.url));
    for (const url of [urlCloud, urlHub, urlOutro]) execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], { cwd: banco, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url } });
    execFileSync(process.execPath, ["--import", "tsx", "src/seed.ts"], { cwd: banco, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: urlCloud } });
    const { client, db } = await openDatabase({ url: urlCloud });
    servicos.push({ close: async () => { client.close(); } });
    await db.update(rodeios).set({ status: "INSCRICOES_ABERTAS" }).where(eq(rodeios.id, rodeio));
    await db.insert(canchas).values({ id: cancha, tenant_id: tenant, rodeio_id: rodeio, nome: "Cancha de teste", codigo: "CT", created_at: new Date().toISOString() });
    const cloud = await criarApi({ ...opcoes, databaseUrl: urlCloud, hubSyncCredentials: [{ tenantId: tenant, token }] });
    servicos.unshift(cloud);
    const cloudUrl = await cloud.listen({ host: "127.0.0.1", port: 0 });
    impressora.listen(0, "127.0.0.1");
    await once(impressora, "listening");
    const endereco = impressora.address();
    if (!endereco || typeof endereco === "string") throw new Error("Impressora de teste sem porta.");
    const hub = await criarHub({ ...opcoes, databaseUrl: urlHub, cloudApiUrl: cloudUrl, hubSyncToken: token, hubDeviceId: device, destinoTermico: { modo: "TCP", host: "127.0.0.1", porta: endereco.port } });
    servicos.unshift(hub);
    const outroHub = await criarHub({ ...opcoes, databaseUrl: urlOutro, cloudApiUrl: cloudUrl, hubSyncToken: token, hubDeviceId: outroDevice });
    servicos.unshift(outroHub);
    const hubUrl = await hub.listen({ host: "127.0.0.1", port: 0 });

    const assinar = (sub: string) => cloud.jwt.sign({ sub, tenant_id: tenant, rodeio_id: rodeio });
    // Cada chamada usa um IP próprio: o limite por minuto tem teste separado e aqui só atrapalharia.
    let chamadas = 0;
    const naNuvem = async (caminho: string, corpo: object, sub = usuarios.diretor) => {
      const resposta = await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${rodeio}/${caminho}`, remoteAddress: `10.0.${Math.floor(++chamadas / 250)}.${chamadas % 250 + 1}`, headers: { authorization: `Bearer ${assinar(sub)}` }, payload: corpo });
      return { status: resposta.statusCode, dados: registro.parse(resposta.json()) };
    };
    const noHub = async (servico: typeof hub, caminho: string, corpo: object) => {
      const resposta = await servico.inject({ method: "POST", url: `/api/v1/preflight/${caminho}`, headers: { authorization: `Bearer ${token}` }, payload: corpo });
      expect(resposta.statusCode, resposta.body).toBe(200);
      return registro.parse(resposta.json());
    };
    const lerChecklist = async () => { const [linha] = await db.select().from(preflight_checklists).where(eq(preflight_checklists.rodeio_id, rodeio)); if (!linha) throw new Error("Checklist ausente."); return linha; };
    const iniciar = (sub?: string) => naNuvem("iniciar-operacao", { client_mutation_id: v7() }, sub);
    const liberar = (sub?: string, client_mutation_id = v7()) => naNuvem("preflight", { client_mutation_id }, sub);

    const tecnica = (servico = hub) => noHub(servico, "coletar-e-enviar", { client_mutation_id: v7(), rodeio_id: rodeio });
    const testarImpressora = async () => {
      const autorizacao = await naNuvem("preflight/autorizar-impressao", { client_mutation_id: v7(), ticket_id: v7(), hub_device_id: device });
      const impresso = new Promise<void>((resolve) => { aoImprimir = resolve; });
      pacotes.length = 0;
      const enviado = await noHub(hub, "impressora/operador", autorizacao.dados);
      await impresso;
      const codigo = Buffer.concat(pacotes).toString("latin1").match(/PV-[0-9A-F]{16}/)?.[0];
      return naNuvem("preflight/confirmar-impressora", { client_mutation_id: v7(), prova: enviado.prova, codigo_impresso: codigo });
    };
    const testarTablet = async (origem: string, medida?: object) => {
      const sessao = await naNuvem("preflight/sessao-jurado", { client_mutation_id: v7(), cancha_id: cancha }, usuarios.juiz);
      expect(sessao.status).toBe(200);
      const socket = io(`${hubUrl}/preflight`, { auth: { sessao: sessao.dados }, transports: ["websocket"], reconnection: false, extraHeaders: { origin: origem } });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("connect_error", reject); });
      const { codigo } = z.object({ codigo: z.string() }).parse(await socket.timeout(2000).emitWithAck("preflight:ping", ...(medida ? [medida] : [])));
      const autorizacao = await naNuvem("preflight/autorizar-verificacao-tablet", { client_mutation_id: v7(), prova_id: v7(), cancha_id: cancha, hub_device_id: device, codigo_hash: resumir(codigo) });
      const { prova } = await noHub(hub, "tablet/verificar-operador", autorizacao.dados);
      socket.disconnect();
      return naNuvem("preflight/confirmar-tablet", { client_mutation_id: v7(), prova, codigo_exibido: codigo });
    };
    const completo = { contexto_seguro: true, service_worker: true, armazenamento_local: true };
    const contingenciaSchema = z.object({ prova: z.object({ conteudo: z.object({ pdf_sha256: z.string(), csv_sha256: z.string() }).loose(), assinatura: z.string() }), pdf_base64: z.string(), csv_base64: z.string(), aprova_preflight: z.literal(false) });
    const autorizarContingencia = (servico = device) => naNuvem("preflight/autorizar-coleta", { client_mutation_id: v7(), coleta_id: v7(), hub_device_id: servico });
    const gerarContingencia = async () => {
      const autorizacao = await autorizarContingencia();
      expect(autorizacao.status).toBe(200);
      const gerado = contingenciaSchema.parse(await noHub(hub, "contingencia/operador", autorizacao.dados));
      const pdf = Buffer.from(gerado.pdf_base64, "base64"), csv = Buffer.from(gerado.csv_base64, "base64");
      expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
      expect([resumir(pdf), resumir(csv)]).toEqual([gerado.prova.conteudo.pdf_sha256, gerado.prova.conteudo.csv_sha256]);
      const codigo = csv.toString("utf8").match(/CG-[0-9A-F]{16}/)?.[0];
      if (!codigo) throw new Error("Código ausente do CSV de contingência.");
      return { autorizacao: autorizacao.dados, prova: gerado.prova, codigo };
    };

    // Nada testado: não inicia, não libera e não há o que reabrir.
    expect(await iniciar()).toMatchObject({ status: 409, dados: { erro: "O pré-voo precisa ser aprovado antes do início." } });
    expect((await liberar()).status).toBe(409);
    expect((await naNuvem("preflight/reabrir", { client_mutation_id: v7(), motivo: "Troca do computador do Hub." })).status).toBe(409);

    await tecnica();
    expect((await testarImpressora()).status).toBe(200);
    // Aparelho que só respondeu ao ping, ou aberto fora do endereço HTTPS do rodeio, não comprova o uso offline.
    expect(await testarTablet("https://campeira.teste")).toMatchObject({ status: 200, dados: { tela_jurado_verificada: true, contexto_seguro_confirmado: false } });
    expect(await testarTablet("http://localhost:3000", completo)).toMatchObject({ status: 200, dados: { contexto_seguro_confirmado: false } });
    expect(await testarTablet("https://campeira.teste", { ...completo, service_worker: false })).toMatchObject({ dados: { contexto_seguro_confirmado: false } });
    expect(await liberar()).toMatchObject({ status: 409, dados: { erro: "Faltam itens do pré-voo: HTTPS e funcionamento offline, contingência PDF e CSV." } });
    expect(await testarTablet("https://campeira.teste", completo)).toMatchObject({ status: 200, dados: { contexto_seguro_confirmado: true } });

    const contingencia = await gerarContingencia(), confirmacaoId = v7();
    const confirmar = (corpo: object, sub?: string) => naNuvem("preflight/confirmar-contingencia", { client_mutation_id: confirmacaoId, prova: contingencia.prova, codigo_arquivo: contingencia.codigo, ...corpo }, sub);
    // Repetir o pedido após perder a resposta gera arquivos com o mesmo código.
    expect(Buffer.from(contingenciaSchema.parse(await noHub(hub, "contingencia/operador", contingencia.autorizacao)).csv_base64, "base64").toString("utf8")).toContain(contingencia.codigo);
    expect((await confirmar({}, usuarios.juiz)).status).toBe(403);
    expect((await confirmar({ codigo_arquivo: "CG-0000000000000000" })).status).toBe(409);
    expect((await confirmar({ prova: { ...contingencia.prova, assinatura: "0".repeat(64) } })).status).toBe(403);
    expect((await outroHub.inject({ method: "POST", url: "/api/v1/preflight/contingencia/operador", payload: contingencia.autorizacao })).statusCode).toBe(403);
    expect((await autorizarContingencia(outroDevice)).status).toBe(409);
    expect((await lerChecklist()).check_contingencia_pdf_ok).toBe(0);
    const confirmada = await confirmar({});
    expect(confirmada).toEqual({ status: 200, dados: { rodeio_id: rodeio, contingencia_confirmada: true, aprova_preflight: false } });
    expect(await confirmar({})).toEqual(confirmada);
    expect((await confirmar({ client_mutation_id: v7() })).status).toBe(409);

    // Seis itens registrados ainda não são um rodeio liberado: falta a decisão da direção.
    const pronto = await lerChecklist();
    expect(pronto).toMatchObject({ check_banco_wal_ok: 1, check_https_lan_ok: 1, check_impressora_ok: 1, check_tablet_jurado_ok: 1, check_ensaio_5_armadas_ok: 1, check_contingencia_pdf_ok: 1, aprovado: 0 });
    expect(pronto.detalhes_diagnostico_json).not.toContain(contingencia.codigo);
    expect((await iniciar()).status).toBe(409);
    expect((await liberar(usuarios.juiz)).status).toBe(403);

    // Marca sem prova assinada não libera.
    const semProva = registro.parse(JSON.parse(pronto.detalhes_diagnostico_json)); delete semProva.prova_contingencia;
    await db.update(preflight_checklists).set({ detalhes_diagnostico_json: JSON.stringify(semProva) }).where(eq(preflight_checklists.id, pronto.id));
    expect((await liberar()).status).toBe(409);
    await db.update(preflight_checklists).set({ detalhes_diagnostico_json: pronto.detalhes_diagnostico_json }).where(eq(preflight_checklists.id, pronto.id));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 73 * 60 * 60_000 });
    try { expect(await liberar()).toMatchObject({ status: 409, dados: { erro: "Testes com mais de 72 horas precisam ser repetidos: banco e ensaio, impressora térmica, tablet do jurado, contingência PDF e CSV." } }); }
    finally { vi.useRealTimers(); }

    // Reabrir zera tudo e guarda na auditoria o que valia antes.
    const reabertura = { client_mutation_id: v7(), motivo: "Troca da impressora da secretaria." };
    expect((await naNuvem("preflight/reabrir", { ...reabertura, motivo: "curto" })).status).toBe(422);
    expect((await naNuvem("preflight/reabrir", reabertura, usuarios.juiz)).status).toBe(403);
    const reaberto = await naNuvem("preflight/reabrir", reabertura);
    expect(reaberto).toEqual({ status: 200, dados: { rodeio_id: rodeio, aprovado: false } });
    expect(await naNuvem("preflight/reabrir", reabertura)).toEqual(reaberto);
    expect(await lerChecklist()).toMatchObject({ check_banco_wal_ok: 0, check_https_lan_ok: 0, check_impressora_ok: 0, check_tablet_jurado_ok: 0, check_ensaio_5_armadas_ok: 0, check_contingencia_pdf_ok: 0, aprovado: 0, detalhes_diagnostico_json: "{}" });
    expect((await liberar()).status).toBe(409);

    await tecnica();
    expect((await testarImpressora()).status).toBe(200);
    expect((await testarTablet("https://campeira.teste", completo)).status).toBe(200);
    const segunda = await gerarContingencia();
    expect(segunda.codigo).not.toBe(contingencia.codigo);
    expect((await confirmar({ client_mutation_id: v7(), prova: segunda.prova, codigo_arquivo: segunda.codigo })).status).toBe(200);
    const liberacaoId = v7(), liberado = await liberar(usuarios.patrao, liberacaoId);
    expect(liberado).toMatchObject({ status: 200, dados: { rodeio_id: rodeio, aprovado: true, hub_device_id: device } });
    expect(await liberar(usuarios.patrao, liberacaoId)).toEqual(liberado);
    expect(await liberar(usuarios.patrao)).toMatchObject({ status: 409, dados: { erro: "O pré-voo já foi liberado." } });
    const [antes] = await db.select().from(rodeios).where(eq(rodeios.id, rodeio));
    expect(antes).toMatchObject({ status: "INSCRICOES_ABERTAS", preflight_aprovado_por: usuarios.patrao, preflight_aprovado_em: liberado.dados.aprovado_em });

    expect(await iniciar(usuarios.juiz)).toMatchObject({ status: 403 });
    expect(await iniciar()).toEqual({ status: 200, dados: { status: "EM_ANDAMENTO" } });
    expect((await naNuvem("preflight/reabrir", { client_mutation_id: v7(), motivo: "Tentativa com o rodeio em andamento." })).status).toBe(409);
    const [depois] = await db.select().from(rodeios).where(eq(rodeios.id, rodeio));
    expect(depois?.status).toBe("EM_ANDAMENTO");
    const auditoria = await db.select().from(audit_logs).where(eq(audit_logs.rodeio_id, rodeio));
    expect(auditoria.map(({ acao }) => acao)).toEqual(expect.arrayContaining(["CONFIRMAR_CONTINGENCIA_PREFLIGHT", "REABRIR_PREFLIGHT", "LIBERAR_PREFLIGHT"]));
    expect(auditoria.find(({ acao }) => acao === "REABRIR_PREFLIGHT")?.valor_anterior_json).toContain("prova_contingencia");
    expect(auditoria.some(({ acao }) => acao === "OVERRIDE_PREFLIGHT")).toBe(false);
    // O ensaio trabalha com dados fictícios em pasta própria, que precisa sumir.
    expect((await readdir(pasta)).filter((nome) => nome.startsWith(".gestaocampeira"))).toEqual([]);
  } finally {
    for (const socket of sockets) socket.disconnect();
    for (const servico of servicos) await servico.close();
    if (impressora.listening) await new Promise<void>((resolve) => impressora.close(() => resolve()));
    await rm(pasta, { recursive: true, force: true });
  }
}, 90_000);
