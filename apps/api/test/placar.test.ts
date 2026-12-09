import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq } from "drizzle-orm";
import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
import { inscricoes, modalidades, openDatabase, ordem_chamada, rodeios, usuarios } from "@gestao-campeira/db";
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
    const juizToken = token(juizId), diretorToken = token(diretorId);
    for (const sessao of [juizToken, token(midiaId)]) {
      const socket = io(base, { auth: { token: sessao }, transports: ["websocket"] });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("connect_error", reject); });
      expect(await socket.timeout(2000).emitWithAck("cancha:entrar", canchaId)).toEqual({ ok: true });
    }
    const [juiz, midia] = sockets;
    if (!juiz || !midia) throw new Error("Conexões indisponíveis.");
    const eventos: unknown[] = [], internosMidia: unknown[] = [], internosJuiz: unknown[] = [];
    midia.on("midia:placar_atualizado", (valor: unknown) => eventos.push(valor));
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
    const primeiro = z.object({ julgamento_id: z.string() }).parse(await (await julgar("POSITIVA")).json()).julgamento_id;
    expect((await desfazer(primeiro)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 1400));
    expect(eventos).toHaveLength(0);
    expect(internosMidia).toHaveLength(0);
    expect(internosJuiz).toHaveLength(1);
    const segundo = z.object({ julgamento_id: z.string() }).parse(await (await julgar("NEGATIVA")).json()).julgamento_id;
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(eventos).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(eventos).toMatchObject([{ seq: expect.any(Number), julgamento_id: segundo, volta_id, inscricao_id, resultado_binario: "NEGATIVA" }]);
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
