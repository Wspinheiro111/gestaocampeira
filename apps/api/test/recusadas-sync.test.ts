import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq } from "drizzle-orm";
import { audit_logs, inscricoes, julgamentos, local_event_store, modalidades, openDatabase, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { criarApi } from "../src/app.js";

it("espelha na nuvem a decisão sobre a armada recusada, com o mesmo registro de auditoria e sem julgamento", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-recusadas-sync-"));
  const cloudUrl = pathToFileURL(join(pasta, "cloud.db")).href, hubUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const syncToken = "credencial-de-sincronizacao-exclusiva-para-teste";
  const hubDeviceId = v7(), rodeioId = "018f7f11-0000-7000-8000-000000000002", canchaId = "018f7f11-0000-7000-8000-000000000004";
  let cloud: Awaited<ReturnType<typeof criarApi>> | undefined, hub: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    const cwd = fileURLToPath(new URL("../../../packages/db/", import.meta.url));
    for (const tarefa of ["migrate", "seed"]) execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], { cwd, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: cloudUrl } });
    execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], { cwd, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: hubUrl } });
    const base = await openDatabase({ url: cloudUrl });
    const [modalidade] = await base.db.select().from(modalidades).where(eq(modalidades.nome, "Laço Dupla"));
    const contas = await base.db.select().from(usuarios);
    if (!modalidade) throw new Error("Fixtures ausentes.");
    for (const item of await base.db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidade.id)).orderBy(asc(inscricoes.id)).limit(2)) await base.db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(eq(inscricoes.id, item.id));
    await base.db.update(modalidades).set({ intervalo_minimo_descanso: 0, config_regras_json: JSON.stringify({ ...JSON.parse(modalidade.config_regras_json), armadas_por_volta: 2, armadas_por_integrante: [1, 1] }) }).where(eq(modalidades.id, modalidade.id));
    base.client.close();
    const conta = (papel: string) => { const achada = contas.find((item) => item.role === papel && item.tenant_id === modalidade.tenant_id); if (!achada) throw new Error("Fixture ausente."); return achada.id; };
    const opcoes = { jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000" };
    cloud = await criarApi({ ...opcoes, databaseUrl: cloudUrl, hubSyncCredentials: [{ tenantId: modalidade.tenant_id, token: syncToken }] });
    const urlCloud = await cloud.listen({ host: "127.0.0.1", port: 0 });
    const login = await cloud.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: "patrao@sentinela.com.br", senha: "campeira123" } });
    expect((await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${rodeioId}/iniciar-operacao`, headers: { authorization: `Bearer ${login.json().token}` }, payload: { client_mutation_id: v7() } })).statusCode).toBe(200);
    hub = await criarApi({ ...opcoes, databaseUrl: hubUrl, servico: "HUB", cloudApiUrl: urlCloud, hubSyncToken: syncToken, hubDeviceId, portalUrl: "https://rodeio.example" });
    expect((await hub.inject({ method: "POST", url: `/api/v1/sync/bootstrap/${rodeioId}`, headers: { authorization: `Bearer ${syncToken}` }, payload: { client_mutation_id: v7() } })).statusCode).toBe(200);
    const operar = hub;
    const post = (url: string, papel: string, payload: object) => operar.inject({ method: "POST", url: `/api/v1/${url}`, headers: { authorization: `Bearer ${operar.jwt.sign({ sub: conta(papel), tenant_id: modalidade.tenant_id, rodeio_id: rodeioId })}` }, payload });
    expect((await post(`modalidades/${modalidade.id}/voltas/gerar-ordem`, "DIRETOR_CAMPEIRO", { client_mutation_id: v7(), cancha_id: canchaId, device_id: "diretor" })).statusCode).toBe(201);
    const chamada = await post(`canchas/${canchaId}/chamar-proximo`, "DIRETOR_CAMPEIRO", { client_mutation_id: v7(), device_id: "diretor" });
    expect(chamada.statusCode, chamada.body).toBe(200);
    const estado = await operar.inject({ method: "GET", url: `/api/v1/canchas/${canchaId}/estado-jurado`, headers: { authorization: `Bearer ${operar.jwt.sign({ sub: conta("JUIZ"), tenant_id: modalidade.tenant_id, rodeio_id: rodeioId })}` } });
    const brete = estado.json().fila[0];
    const julgamento = { client_mutation_id: v7(), volta_id: estado.json().volta.id, inscricao_id: brete.inscricao_id, competidor_id: brete.ponteiro.competidor_id, numero_tentativa: 1, resultado_binario: "POSITIVA", device_id: "tablet", occurred_at: new Date().toISOString() };
    expect((await post(`canchas/${canchaId}/pular`, "NARRADOR", { client_mutation_id: v7(), device_id: "narrador", volta_id: julgamento.volta_id, inscricao_id: julgamento.inscricao_id, motivo: "Não se apresentou" })).statusCode).toBe(200);
    expect((await post(`canchas/${canchaId}/julgamentos`, "JUIZ", julgamento)).statusCode).toBe(409);
    const decisao = await post(`canchas/${canchaId}/armadas-recusadas/desconsiderar`, "JUIZ_CHEFE", { client_mutation_id: v7(), pin: "333333", motivo: "Equipe não estava na brete", device_id: "tablet", armadas: [{ juiz_id: conta("JUIZ"), julgamento, cancelamento: null }] });
    expect(decisao.statusCode, decisao.body).toBe(200);

    const hubDb = await openDatabase({ url: hubUrl });
    const registros = await hubDb.db.select().from(local_event_store).orderBy(asc(local_event_store.seq));
    const [local] = await hubDb.db.select().from(audit_logs).where(eq(audit_logs.registro_id, julgamento.client_mutation_id));
    hubDb.client.close();
    const enviar = (payload: object[]) => cloud!.inject({ method: "POST", url: "/api/v1/sync/events", headers: { authorization: `Bearer ${syncToken}`, "x-hub-device-id": hubDeviceId }, payload });
    for (const item of registros) {
      const evento = { seq: item.seq, client_mutation_id: item.client_mutation_id, device_id: item.device_id, tenant_id: item.tenant_id, rodeio_id: item.rodeio_id, ...(item.cancha_id ? { cancha_id: item.cancha_id } : {}), actor_user_id: item.actor_user_id, event_type: item.event_type, occurred_at: item.occurred_at, payload: JSON.parse(item.payload_json) };
      if (evento.event_type === "ARMADA_RECUSADA_DESCONSIDERADA") {
        // A decisão é da comissão: um evento assinado por jurado comum ou sem cancha não é aceito pela nuvem.
        const semPerfil = await enviar([{ ...evento, actor_user_id: conta("JUIZ") }]);
        expect([403, 409, 422]).toContain(semPerfil.statusCode);
        expect([409, 422]).toContain((await enviar([{ ...evento, cancha_id: undefined }])).statusCode);
      }
      const resposta = await enviar([evento]); expect(resposta.statusCode, resposta.body).toBe(200);
      if (evento.event_type === "ARMADA_RECUSADA_DESCONSIDERADA") expect((await enviar([evento])).statusCode).toBe(200);
    }
    expect(registros.at(-1)?.event_type).toBe("ARMADA_RECUSADA_DESCONSIDERADA");
    const espelho = await openDatabase({ url: cloudUrl });
    const auditorias = await espelho.db.select().from(audit_logs).where(eq(audit_logs.registro_id, julgamento.client_mutation_id));
    const espelhados = await espelho.db.select().from(julgamentos).where(eq(julgamentos.client_mutation_id, julgamento.client_mutation_id));
    espelho.client.close();
    expect(auditorias).toEqual([local]); expect(espelhados).toHaveLength(0);
  } finally { await hub?.close(); await cloud?.close(); await rm(pasta, { recursive: true, force: true }); }
}, 45_000);
