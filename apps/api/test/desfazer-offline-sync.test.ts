import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq } from "drizzle-orm";
import { audit_logs, inscricoes, julgamentos, local_event_store, modalidades, openDatabase, ordem_chamada, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";

it("espelha julgamento desfeito como um único evento atômico e aceita replay", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-desfazer-sync-"));
  const cloudUrl = pathToFileURL(join(pasta, "cloud.db")).href, hubUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const syncToken = "credencial-de-sincronizacao-exclusiva-para-teste";
  const hubDeviceId = v7(), rodeioId = "018f7f11-0000-7000-8000-000000000002", canchaId = "018f7f11-0000-7000-8000-000000000004";
  let cloud: Awaited<ReturnType<typeof criarApi>> | undefined, hub: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    const cwd = fileURLToPath(new URL("../../../packages/db/", import.meta.url));
    for (const tarefa of ["migrate", "seed"]) execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], { cwd, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: cloudUrl } });
    execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], { cwd, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: hubUrl } });
    const base = await openDatabase({ url: cloudUrl });
    let modalidadeId: string, tenantId: string, juizId: string, diretorId: string;
    try {
      const [modalidade] = await base.db.select().from(modalidades).where(eq(modalidades.nome, "Laço Dupla"));
      const [juiz] = await base.db.select().from(usuarios).where(eq(usuarios.role, "JUIZ"));
      const [diretor] = await base.db.select().from(usuarios).where(eq(usuarios.role, "DIRETOR_CAMPEIRO"));
      if (!modalidade || !juiz || !diretor) throw new Error("Fixtures ausentes.");
      modalidadeId = modalidade.id; tenantId = modalidade.tenant_id; juizId = juiz.id; diretorId = diretor.id;
      const candidatas = await base.db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidadeId)).orderBy(asc(inscricoes.id)).limit(2);
      for (const item of candidatas) await base.db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(eq(inscricoes.id, item.id));
      const regras = z.record(z.string(), z.unknown()).parse(JSON.parse(modalidade.config_regras_json));
      await base.db.update(modalidades).set({ intervalo_minimo_descanso: 0, config_regras_json: JSON.stringify({ ...regras, armadas_por_volta: 2, armadas_por_integrante: [1, 1] }) }).where(eq(modalidades.id, modalidadeId));
    } finally { base.client.close(); }
    const opcoes = { jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000" };
    cloud = await criarApi({ ...opcoes, databaseUrl: cloudUrl, hubSyncCredentials: [{ tenantId, token: syncToken }] });
    const urlCloud = await cloud.listen({ host: "127.0.0.1", port: 0 });
    const login = await cloud.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: "patrao@sentinela.com.br", senha: "campeira123" } });
    const inicio = await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${rodeioId}/iniciar-operacao`, headers: { authorization: `Bearer ${login.json().token}` }, payload: { client_mutation_id: v7() } });
    expect(inicio.statusCode, inicio.body).toBe(200);
    hub = await criarApi({ ...opcoes, databaseUrl: hubUrl, servico: "HUB", cloudApiUrl: urlCloud, hubSyncToken: syncToken, hubDeviceId, portalUrl: "https://rodeio.example" });
    const bootstrap = await hub.inject({ method: "POST", url: `/api/v1/sync/bootstrap/${rodeioId}`, headers: { authorization: `Bearer ${syncToken}` }, payload: { client_mutation_id: v7() } });
    expect(bootstrap.statusCode, bootstrap.body).toBe(200);
    const juizToken = hub.jwt.sign({ sub: juizId, tenant_id: tenantId, rodeio_id: rodeioId });
    const diretorToken = hub.jwt.sign({ sub: diretorId, tenant_id: tenantId, rodeio_id: rodeioId });
    const post = (url: string, token: string, payload: object) => hub!.inject({ method: "POST", url: `/api/v1/${url}`, headers: { authorization: `Bearer ${token}` }, payload });
    const ordem = await post(`modalidades/${modalidadeId}/voltas/gerar-ordem`, diretorToken, { client_mutation_id: v7(), cancha_id: canchaId, device_id: "diretor" });
    expect(ordem.statusCode, ordem.body).toBe(201);
    const voltaId: string = ordem.json().volta_id;
    const chamada = await post(`canchas/${canchaId}/chamar-proximo`, diretorToken, { client_mutation_id: v7(), device_id: "diretor" });
    expect(chamada.statusCode, chamada.body).toBe(200);
    const hubDb = await openDatabase({ url: hubUrl });
    try {
      const [fila] = await hubDb.db.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, voltaId)).orderBy(asc(ordem_chamada.posicao));
      if (!fila?.competidor_atual_id) throw new Error("Brete ausente.");
      const instante = new Date();
      const julgamento = { client_mutation_id: v7(), volta_id: voltaId, inscricao_id: fila.inscricao_id, competidor_id: fila.competidor_atual_id, numero_tentativa: 1, resultado_binario: "POSITIVA", device_id: "tablet", occurred_at: instante.toISOString() };
      const cancelamento = { client_mutation_id: v7(), ocorrido_no_dispositivo_em: new Date(instante.getTime() + 1000).toISOString() };
      const par = await post(`canchas/${canchaId}/julgamentos-desfeitos-offline`, juizToken, { julgamento, cancelamento });
      expect(par.statusCode, par.body).toBe(201);
      const registros = await hubDb.db.select().from(local_event_store).orderBy(asc(local_event_store.seq));
      const eventos = registros.map(item => ({ seq: item.seq, client_mutation_id: item.client_mutation_id, device_id: item.device_id, tenant_id: item.tenant_id, rodeio_id: item.rodeio_id, ...(item.cancha_id ? { cancha_id: item.cancha_id } : {}), actor_user_id: item.actor_user_id, event_type: item.event_type, occurred_at: item.occurred_at, payload: JSON.parse(item.payload_json) }));
      expect(eventos.at(-1)?.event_type).toBe("JULGAMENTO_OFFLINE_DESFEITO");
      const enviar = (payload: object[]) => cloud!.inject({ method: "POST", url: "/api/v1/sync/events", headers: { authorization: `Bearer ${syncToken}`, "x-hub-device-id": hubDeviceId }, payload });
      for (const evento of eventos) {
        if (evento.event_type === "JULGAMENTO_OFFLINE_DESFEITO") {
          const adulterado = structuredClone(evento);
          adulterado.payload.desfazer.ocorrido_no_dispositivo_em = new Date(instante.getTime() + 5001).toISOString();
          expect((await enviar([adulterado])).statusCode).toBe(422);
        }
        const resposta = await enviar([evento]); expect(resposta.statusCode, resposta.body).toBe(200);
      }
      const repetido = await enviar([eventos.at(-1)!]); expect(repetido.statusCode, repetido.body).toBe(200);
      const ultimo = eventos.at(-1)!;
      const idReutilizado = await enviar([{ ...ultimo, seq: ultimo.seq + 1, client_mutation_id: cancelamento.client_mutation_id }]);
      expect(idReutilizado.statusCode).toBe(409);
      const ativa = await post(`canchas/${canchaId}/julgamentos`, juizToken, { ...julgamento, client_mutation_id: v7() });
      expect(ativa.statusCode, ativa.body).toBe(201);
      const conflito = await post(`canchas/${canchaId}/julgamentos-desfeitos-offline`, juizToken, { julgamento: { ...julgamento, client_mutation_id: v7() }, cancelamento: { ...cancelamento, client_mutation_id: v7() } });
      expect(conflito.statusCode, conflito.body).toBe(201);
      expect(conflito.json()).toMatchObject({ conflito: true, desfeito: false });
      const novos = await hubDb.db.select().from(local_event_store).orderBy(asc(local_event_store.seq));
      for (const item of novos.filter(item => item.seq > ultimo.seq)) {
        const envelope = { seq: item.seq, client_mutation_id: item.client_mutation_id, device_id: item.device_id, tenant_id: item.tenant_id, rodeio_id: item.rodeio_id, ...(item.cancha_id ? { cancha_id: item.cancha_id } : {}), actor_user_id: item.actor_user_id, event_type: item.event_type, occurred_at: item.occurred_at, payload: JSON.parse(item.payload_json) };
        const resposta = await enviar([envelope]); expect(resposta.statusCode, resposta.body).toBe(200);
      }
      const filas = await hubDb.db.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, voltaId)).orderBy(asc(ordem_chamada.posicao));
      const atual = filas[0], seguinte = filas[1];
      if (!atual?.competidor_atual_id || !seguinte) throw new Error("Equipes ausentes.");
      const final = new Date();
      const ultimoPar = await post(`canchas/${canchaId}/julgamentos-desfeitos-offline`, juizToken, { julgamento: { ...julgamento, client_mutation_id: v7(), competidor_id: atual.competidor_atual_id, occurred_at: final.toISOString() }, cancelamento: { client_mutation_id: v7(), ocorrido_no_dispositivo_em: new Date(final.getTime() + 1000).toISOString() } });
      expect(ultimoPar.statusCode, ultimoPar.body).toBe(201);
      const [seguinteHub] = await hubDb.db.select().from(inscricoes).where(eq(inscricoes.id, seguinte.inscricao_id));
      expect(seguinteHub?.check_in_cancha_em).toBeNull();
      const ultimoSeq = novos.at(-1)?.seq ?? ultimo.seq;
      const posteriores = await hubDb.db.select().from(local_event_store).orderBy(asc(local_event_store.seq));
      for (const item of posteriores.filter(item => item.seq > ultimoSeq)) {
        const envelope = { seq: item.seq, client_mutation_id: item.client_mutation_id, device_id: item.device_id, tenant_id: item.tenant_id, rodeio_id: item.rodeio_id, ...(item.cancha_id ? { cancha_id: item.cancha_id } : {}), actor_user_id: item.actor_user_id, event_type: item.event_type, occurred_at: item.occurred_at, payload: JSON.parse(item.payload_json) };
        const resposta = await enviar([envelope]); expect(resposta.statusCode, resposta.body).toBe(200);
      }
      const espelho = await openDatabase({ url: cloudUrl });
      try {
        const [reflexo] = await espelho.db.select().from(julgamentos).where(eq(julgamentos.client_mutation_id, julgamento.client_mutation_id));
        expect(reflexo).toMatchObject({ is_superseded: 1 });
        if (!reflexo) throw new Error("Julgamento não foi espelhado.");
        const [auditoria] = await espelho.db.select().from(audit_logs).where(eq(audit_logs.registro_id, reflexo.id));
        expect(auditoria?.valor_novo_json).toContain(cancelamento.ocorrido_no_dispositivo_em);
        const [conflitoEspelhado] = await espelho.db.select().from(julgamentos).where(eq(julgamentos.id, conflito.json().julgamento_id));
        expect(conflitoEspelhado).toMatchObject({ is_superseded: 1, conflict_review_required: 1, superseded_by: ativa.json().julgamento_id });
        const [seguinteCloud] = await espelho.db.select().from(inscricoes).where(eq(inscricoes.id, seguinte.inscricao_id));
        expect(seguinteCloud?.check_in_cancha_em).toBeNull();
        const [filaEspelho] = await espelho.db.select().from(ordem_chamada).where(eq(ordem_chamada.inscricao_id, fila.inscricao_id));
        expect(filaEspelho?.status).toBe("NA_BRETE");
      } finally { espelho.client.close(); }
    } finally { hubDb.client.close(); }
  } finally { await hub?.close(); await cloud?.close(); await rm(pasta, { recursive: true, force: true }); }
}, 45_000);
