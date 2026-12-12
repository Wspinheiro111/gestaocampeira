import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq } from "drizzle-orm";
import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
import { inscricao_membros, inscricoes, julgamentos, local_event_store, modalidades, openDatabase, ordem_chamada, rodeios, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";

it("atrasa a mídia, cancela o lançamento desfeito e identifica correções já publicadas", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-placar-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const rodeioId = "018f7f11-0000-7000-8000-000000000002";
  const canchaId = "018f7f11-0000-7000-8000-000000000004";
  const sockets: Socket[] = [];
  let api: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    for (const tarefa of ["migrate", "seed"]) execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], {
      cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl },
    });
    const { client, db } = await openDatabase({ url: databaseUrl });
    let modalidadeId: string; let tenantId: string; let juizId: string; let diretorId: string;
    const midiaId = v7();
    try {
      const [modalidade] = await db.select().from(modalidades).where(eq(modalidades.nome, "Tiro de Laço Individual"));
      const [juiz] = await db.select().from(usuarios).where(eq(usuarios.role, "JUIZ"));
      const [diretor] = await db.select().from(usuarios).where(eq(usuarios.role, "DIRETOR_CAMPEIRO"));
      if (!modalidade || !juiz || !diretor) throw new Error("Fixtures ausentes.");
      modalidadeId = modalidade.id; tenantId = modalidade.tenant_id; juizId = juiz.id; diretorId = diretor.id;
      const [inscricao] = await db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidadeId)).orderBy(asc(inscricoes.id)).limit(1);
      if (!inscricao) throw new Error("Inscrição ausente.");
      await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(eq(inscricoes.id, inscricao.id));
      await db.update(rodeios).set({ status: "EM_ANDAMENTO", config_midia_json: JSON.stringify({ intervaloRotacaoSegundos: 10, broadcastDelayMs: 1200, mostrarPatrocinadoresOverlay: true }) }).where(eq(rodeios.id, rodeioId));
      await db.insert(usuarios).values({ id: midiaId, tenant_id: tenantId, nome: "Mídia de teste", role: "MIDIA", created_at: new Date().toISOString() });
    } finally { client.close(); }
    api = await criarApi({ databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB" });
    const base = await api.listen({ host: "127.0.0.1", port: 0 });
    const token = (sub: string) => api!.jwt.sign({ sub, tenant_id: tenantId, rodeio_id: rodeioId });
    const juizToken = token(juizId), diretorToken = token(diretorId), midiaToken = token(midiaId);
    for (const sessao of [juizToken, midiaToken]) {
      const socket = io(base, { auth: { token: sessao }, transports: ["websocket"] });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("connect_error", reject); });
      expect(await socket.timeout(2000).emitWithAck("cancha:entrar", canchaId)).toEqual({ ok: true });
    }
    const [juiz, midia] = sockets;
    if (!juiz || !midia) throw new Error("Conexões indisponíveis.");
    const eventos: unknown[] = [], recebidosEm: number[] = [], internosMidia: unknown[] = [], internosJuiz: unknown[] = [];
    midia.on("midia:placar_atualizado", (valor: unknown) => { eventos.push(valor); recebidosEm.push(Date.now()); });
    midia.on("cancha:julgamento_interno", (valor: unknown) => internosMidia.push(valor));
    juiz.on("cancha:julgamento_interno", (valor: unknown) => internosJuiz.push(valor));
    const post = (rota: string, credencial: string, payload: object) => fetch(`${base}/api/v1/${rota}`, { method: "POST", headers: { authorization: `Bearer ${credencial}`, "content-type": "application/json" }, body: JSON.stringify(payload) });
    const ordem = await post(`modalidades/${modalidadeId}/voltas/gerar-ordem`, diretorToken, { client_mutation_id: v7(), cancha_id: canchaId, device_id: "diretor" });
    expect(ordem.status).toBe(201);
    const { volta_id } = z.object({ volta_id: z.string() }).parse(await ordem.json());
    const chamada = await post(`canchas/${canchaId}/chamar-proximo`, diretorToken, { client_mutation_id: v7(), device_id: "diretor" });
    const { inscricao_id } = z.object({ inscricao_id: z.string() }).parse(await chamada.json());
    const { client: consulta, db: banco } = await openDatabase({ url: databaseUrl });
    let competidorId: string;
    try {
      const [linha] = await banco.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, volta_id));
      if (!linha?.competidor_atual_id) throw new Error("Integrante ausente.");
      competidorId = linha.competidor_atual_id;
    } finally { consulta.close(); }
    const julgar = (resultado_binario: string) => post(`canchas/${canchaId}/julgamentos`, juizToken, { client_mutation_id: v7(), volta_id, inscricao_id, competidor_id: competidorId, numero_tentativa: 1, resultado_binario, device_id: "tablet", occurred_at: new Date().toISOString() });
    const desfazer = (id: string) => post(`canchas/${canchaId}/julgamentos/${id}/desfazer`, juizToken, { client_mutation_id: v7(), device_id: "tablet" });
    const snapshot = () => fetch(`${base}/api/v1/canchas/${canchaId}/placar`, { headers: { authorization: `Bearer ${midiaToken}` } });
    expect((await fetch(`${base}/api/v1/canchas/${canchaId}/placar`)).status).toBe(401);
    const outroRodeio = api.jwt.sign({ sub: midiaId, tenant_id: tenantId, rodeio_id: "018f7f11-0000-7000-8000-000000000003" });
    expect((await fetch(`${base}/api/v1/canchas/${canchaId}/placar`, { headers: { authorization: `Bearer ${outroRodeio}` } })).status).toBe(404);
    const primeiro = z.object({ julgamento_id: z.string() }).parse(await (await julgar("POSITIVA")).json()).julgamento_id;
    const pendente = await (await snapshot()).json();
    expect(pendente).toMatchObject({ publicados: [], pendentes: [{ julgamento_id: primeiro, seq: expect.any(Number), exibir_em: expect.any(String) }], legados_sem_prazo: 0 });
    const cursorPendente = z.object({ cursor_seq: z.number(), pendentes: z.array(z.object({ seq: z.number() })).length(1) }).parse(pendente);
    expect(cursorPendente.cursor_seq).toBeGreaterThanOrEqual(cursorPendente.pendentes[0]?.seq ?? Infinity);
    expect(JSON.stringify(pendente)).not.toContain("POSITIVA");
    expect(JSON.stringify(pendente)).not.toMatch(/cpf|telefone|nascimento|responsavel|email/i);
    const { client: alterarConfig, db: bancoConfig } = await openDatabase({ url: databaseUrl });
    try {
      await bancoConfig.update(rodeios).set({ config_midia_json: JSON.stringify({ intervaloRotacaoSegundos: 10, broadcastDelayMs: 0, mostrarPatrocinadoresOverlay: true }) }).where(eq(rodeios.id, rodeioId));
      expect(await (await snapshot()).json()).toMatchObject({ publicados: [], pendentes: [{ julgamento_id: primeiro }] });
      await bancoConfig.update(rodeios).set({ config_midia_json: JSON.stringify({ intervaloRotacaoSegundos: 10, broadcastDelayMs: 1200, mostrarPatrocinadoresOverlay: true }) }).where(eq(rodeios.id, rodeioId));
    } finally { alterarConfig.close(); }
    expect((await desfazer(primeiro)).status).toBe(200);
    expect(await (await snapshot()).json()).toMatchObject({ publicados: [], pendentes: [] });
    await new Promise((resolve) => setTimeout(resolve, 1400));
    expect(eventos).toHaveLength(0);
    expect(internosMidia).toHaveLength(0);
    expect(internosJuiz).toHaveLength(1);
    const segundo = z.object({ julgamento_id: z.string() }).parse(await (await julgar("NEGATIVA")).json()).julgamento_id;
    const prazoSegundo = z.object({ pendentes: z.array(z.object({ julgamento_id: z.string(), exibir_em: z.string() })) }).parse(await (await snapshot()).json()).pendentes.find((item) => item.julgamento_id === segundo)?.exibir_em;
    if (!prazoSegundo) throw new Error("Prazo do segundo julgamento ausente.");
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(eventos).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(eventos).toMatchObject([{ seq: expect.any(Number), julgamento_id: segundo, volta_id, inscricao_id, resultado_binario: "NEGATIVA" }]);
    expect(recebidosEm[0]).toBeGreaterThanOrEqual(Date.parse(prazoSegundo));
    expect(await (await snapshot()).json()).toMatchObject({ publicados: [{ julgamento_id: segundo, resultado_binario: "NEGATIVA" }], pendentes: [] });
    expect((await desfazer(segundo)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(eventos[1]).toMatchObject({ seq: expect.any(Number), julgamento_id: segundo, removido: true, revisado: true });
    const terceiro = z.object({ julgamento_id: z.string() }).parse(await (await julgar("NEGATIVA")).json()).julgamento_id;
    const revisao = await post(`canchas/${canchaId}/julgamentos/${terceiro}/revisar`, diretorToken, { client_mutation_id: v7(), pin: "222222", motivo: "Conferência da marcação", resultado_binario: "POSITIVA", device_id: "diretor" });
    expect(revisao.status).toBe(200);
    const revisado = z.object({ julgamento_id: z.string() }).parse(await revisao.json()).julgamento_id;
    await new Promise((resolve) => setTimeout(resolve, 1400));
    expect(eventos).toHaveLength(3);
    expect(eventos[2]).toMatchObject({ seq: expect.any(Number), julgamento_id: revisado, anterior_id: terceiro, volta_id, inscricao_id, resultado_binario: "POSITIVA", revisado: true });
    expect(await (await snapshot()).json()).toMatchObject({ publicados: [{ julgamento_id: revisado, resultado_binario: "POSITIVA" }], pendentes: [] });
    const sequencias = z.array(z.object({ seq: z.number().int().positive() })).parse(eventos).map((evento) => evento.seq);
    expect(sequencias[1]).toBeGreaterThan(sequencias[0] ?? 0);
    expect(sequencias[2]).toBeGreaterThan(sequencias[1] ?? 0);
    expect(JSON.stringify(eventos)).not.toMatch(/cpf|telefone|nascimento|responsavel|email/i);
  } finally {
    for (const socket of sockets) socket.disconnect();
    await api?.close();
    await rm(pasta, { recursive: true, force: true });
  }
}, 40_000);

it("restaura o atraso pendente após reiniciar o Hub e permite reconstruir o placar", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-placar-retomada-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const rodeioId = "018f7f11-0000-7000-8000-000000000002";
  const canchaId = "018f7f11-0000-7000-8000-000000000004";
  const opcoes = { databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB" as const };
  let api: Awaited<ReturnType<typeof criarApi>> | undefined;
  let socket: Socket | undefined;
  try {
    for (const tarefa of ["migrate", "seed"]) execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], {
      cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl },
    });
    const { client, db } = await openDatabase({ url: databaseUrl });
    let modalidadeId: string; let tenantId: string; let juizId: string; let diretorId: string;
    const midiaId = v7();
    try {
      const [modalidade] = await db.select().from(modalidades).where(eq(modalidades.nome, "Tiro de Laço Individual"));
      const [juiz] = await db.select().from(usuarios).where(eq(usuarios.role, "JUIZ"));
      const [diretor] = await db.select().from(usuarios).where(eq(usuarios.role, "DIRETOR_CAMPEIRO"));
      if (!modalidade || !juiz || !diretor) throw new Error("Fixtures ausentes.");
      modalidadeId = modalidade.id; tenantId = modalidade.tenant_id; juizId = juiz.id; diretorId = diretor.id;
      const [inscricao] = await db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidadeId)).orderBy(asc(inscricoes.id)).limit(1);
      if (!inscricao) throw new Error("Inscrição ausente.");
      await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(eq(inscricoes.id, inscricao.id));
      await db.update(rodeios).set({ status: "EM_ANDAMENTO", config_midia_json: JSON.stringify({ intervaloRotacaoSegundos: 10, broadcastDelayMs: 6000, mostrarPatrocinadoresOverlay: true }) }).where(eq(rodeios.id, rodeioId));
      await db.insert(usuarios).values({ id: midiaId, tenant_id: tenantId, nome: "Mídia de teste", role: "MIDIA", created_at: new Date().toISOString() });
    } finally { client.close(); }
    api = await criarApi(opcoes);
    const diretorToken = api.jwt.sign({ sub: diretorId, tenant_id: tenantId, rodeio_id: rodeioId });
    const juizToken = api.jwt.sign({ sub: juizId, tenant_id: tenantId, rodeio_id: rodeioId });
    const midiaToken = api.jwt.sign({ sub: midiaId, tenant_id: tenantId, rodeio_id: rodeioId });
    const post = (url: string, token: string, payload: object) => api!.inject({ method: "POST", url: `/api/v1/${url}`, headers: { authorization: `Bearer ${token}` }, payload });
    const sorteio = await post(`modalidades/${modalidadeId}/voltas/gerar-ordem`, diretorToken, { client_mutation_id: v7(), cancha_id: canchaId, device_id: "diretor" });
    const { volta_id } = z.object({ volta_id: z.string() }).parse(sorteio.json());
    const chamada = await post(`canchas/${canchaId}/chamar-proximo`, diretorToken, { client_mutation_id: v7(), device_id: "diretor" });
    const { inscricao_id } = z.object({ inscricao_id: z.string() }).parse(chamada.json());
    const { client: consulta, db: banco } = await openDatabase({ url: databaseUrl });
    let competidorId: string;
    try {
      const [linha] = await banco.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, volta_id));
      if (!linha?.competidor_atual_id) throw new Error("Integrante ausente.");
      competidorId = linha.competidor_atual_id;
    } finally { consulta.close(); }
    const lancamento = await post(`canchas/${canchaId}/julgamentos`, juizToken, { client_mutation_id: v7(), volta_id, inscricao_id, competidor_id: competidorId, numero_tentativa: 1, resultado_binario: "POSITIVA", device_id: "tablet", occurred_at: new Date().toISOString() });
    expect(lancamento.statusCode).toBe(201);
    const { julgamento_id } = z.object({ julgamento_id: z.string() }).parse(lancamento.json());
    await api.close(); api = undefined;
    api = await criarApi(opcoes);
    const base = await api.listen({ host: "127.0.0.1", port: 0 });
    socket = io(base, { auth: { token: midiaToken }, transports: ["websocket"] });
    await new Promise<void>((resolve, reject) => { socket?.once("connect", resolve); socket?.once("connect_error", reject); });
    expect(await socket.timeout(2000).emitWithAck("cancha:entrar", canchaId)).toEqual({ ok: true });
    const entregue = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Evento pendente não foi retomado.")), 9000);
      socket?.once("midia:placar_atualizado", (valor: unknown) => { clearTimeout(timer); resolve(valor); });
    });
    const primeiro = await fetch(`${base}/api/v1/canchas/${canchaId}/placar`, { headers: { authorization: `Bearer ${midiaToken}` } });
    expect(await primeiro.json()).toMatchObject({ publicados: [], pendentes: [{ julgamento_id }], legados_sem_prazo: 0 });
    expect(await entregue).toMatchObject({ julgamento_id, resultado_binario: "POSITIVA", seq: expect.any(Number) });
    const depois = await fetch(`${base}/api/v1/canchas/${canchaId}/placar`, { headers: { authorization: `Bearer ${midiaToken}` } });
    expect(await depois.json()).toMatchObject({ publicados: [{ julgamento_id, resultado_binario: "POSITIVA" }], pendentes: [] });
    const { client: legadoClient, db: bancoLegado } = await openDatabase({ url: databaseUrl });
    try {
      const candidatas = await bancoLegado.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidadeId)).orderBy(asc(inscricoes.id)).limit(4);
      const outras = candidatas.filter((item) => item.id !== inscricao_id);
      if (outras.length !== 3) throw new Error("Inscrições legadas ausentes.");
      const idsLegados: string[] = [];
      for (const [indice, outra] of outras.entries()) {
        const [membro] = await bancoLegado.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, outra.id));
        if (!membro) throw new Error("Integrante legado ausente.");
        const id = v7(), mutacao = v7(), criado = new Date().toISOString();
        idsLegados.push(id);
        await bancoLegado.insert(julgamentos).values({ id, client_mutation_id: mutacao, tenant_id: tenantId, rodeio_id: rodeioId, cancha_id: canchaId, volta_id, inscricao_id: outra.id, competidor_id: membro.competidor_id, numero_tentativa: 1, resultado_binario: "NEGATIVA", juiz_id: juizId, device_id: "tablet", occurred_at: criado, created_at: criado });
        const payload = indice === 0 ? {} : { id, client_mutation_id: mutacao, volta_id, inscricao_id: outra.id, competidor_id: membro.competidor_id,
          numero_tentativa: 1, resultado_binario: "NEGATIVA", device_id: "tablet", occurred_at: criado, created_at: criado,
          media_exibir_em: new Date(Date.parse(criado) + (indice === 1 ? -1000 : 2147483648)).toISOString() };
        await bancoLegado.insert(local_event_store).values({ tenant_id: tenantId, rodeio_id: rodeioId, cancha_id: canchaId, actor_user_id: juizId, device_id: "tablet", client_mutation_id: mutacao, event_type: "JULGAMENTO_REGISTRADO", payload_json: JSON.stringify(payload), occurred_at: criado });
      }
      const resposta = await fetch(`${base}/api/v1/canchas/${canchaId}/placar`, { headers: { authorization: `Bearer ${midiaToken}` } });
      const snapshotLegado = await resposta.json();
      expect(snapshotLegado).toMatchObject({ legados_sem_prazo: 3, publicados: [{ julgamento_id }] });
      for (const id of idsLegados) expect(JSON.stringify(snapshotLegado)).not.toContain(id);
    } finally { legadoClient.close(); }
  } finally {
    socket?.disconnect(); await api?.close(); await rm(pasta, { recursive: true, force: true });
  }
}, 30_000);
