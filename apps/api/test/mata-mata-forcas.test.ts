import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq } from "drizzle-orm";
import { audit_logs, inscricoes, local_event_store, modalidades, openDatabase, ordem_chamada, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { criarApi } from "../src/app.js";

it("mantém mata-matas de forças distintas independentes no Hub e na nuvem", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-forcas-"));
  const databaseUrl = pathToFileURL(join(pasta, "cloud.db")).href;
  const hubUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const syncToken = "credencial-de-sincronizacao-para-teste-de-integracao";
  const hubDeviceId = v7();
  let cloud: Awaited<ReturnType<typeof criarApi>> | undefined;
  const rodeioId = "018f7f11-0000-7000-8000-000000000002", canchaId = "018f7f11-0000-7000-8000-000000000004";
  let api: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    for (const tarefa of ["migrate", "seed"]) execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl } });
    execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: hubUrl } });
    let { client, db } = await openDatabase({ url: databaseUrl });
    try {
      const [modalidade] = await db.select().from(modalidades).where(eq(modalidades.nome, "Tiro de Laço Individual"));
      const [diretor] = await db.select().from(usuarios).where(eq(usuarios.role, "DIRETOR_CAMPEIRO"));
      const [juiz] = await db.select().from(usuarios).where(eq(usuarios.role, "JUIZ"));
      if (!modalidade || !diretor || !juiz) throw new Error("Fixtures ausentes");
      const inscritas = await db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidade.id)).orderBy(asc(inscricoes.id)).limit(4);
      expect(inscritas).toHaveLength(4);
      // O pagamento é preparado no banco isolado como dado da fixture, sem simular gateway.
      for (const item of inscritas) await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(eq(inscricoes.id, item.id));
      const regras = { modo_avaliacao: "ACUMULATIVO_FORCAS", armadas_por_volta: 1, voltas_classificatorias: 1, forcas: [{ nome: "A", min_armadas: 1, max_armadas: 1 }, { nome: "B", min_armadas: 0, max_armadas: 0 }], desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: false, premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { 1: 10000 } } };
      await db.update(modalidades).set({ modo_avaliacao: "ACUMULATIVO_FORCAS", intervalo_minimo_descanso: 0, config_regras_json: JSON.stringify(regras) }).where(eq(modalidades.id, modalidade.id));
      client.close();
      const opcoes = { jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000" };
      cloud = await criarApi({ ...opcoes, databaseUrl, hubSyncCredentials: [{ tenantId: modalidade.tenant_id, token: syncToken }] });
      const cloudUrl = await cloud.listen({ host: "127.0.0.1", port: 0 });
      const login = await cloud.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: "patrao@sentinela.com.br", senha: "campeira123" } });
      const inicio = await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${rodeioId}/iniciar-operacao`, headers: { authorization: `Bearer ${login.json().token}` }, payload: { client_mutation_id: v7() } });
      expect(inicio.statusCode, inicio.body).toBe(200);
      api = await criarApi({ ...opcoes, databaseUrl: hubUrl, servico: "HUB", cloudApiUrl: cloudUrl, hubSyncToken: syncToken, hubDeviceId, portalUrl: "https://rodeio.example" });
      const bootstrap = await api.inject({ method: "POST", url: `/api/v1/sync/bootstrap/${rodeioId}`, headers: { authorization: `Bearer ${syncToken}` }, payload: { client_mutation_id: v7() } });
      expect(bootstrap.statusCode, bootstrap.body).toBe(200);
      ({ client, db } = await openDatabase({ url: hubUrl }));
      const tokenDiretor = api.jwt.sign({ sub: diretor.id, tenant_id: modalidade.tenant_id, rodeio_id: rodeioId });
      const tokenJuiz = api.jwt.sign({ sub: juiz.id, tenant_id: modalidade.tenant_id, rodeio_id: rodeioId });
      const post = (url: string, token: string, payload: object) => api!.inject({ method: "POST", url: `/api/v1/${url}`, headers: { authorization: `Bearer ${token}` }, payload });
      const gerar = (volta_id?: string) => post(`modalidades/${modalidade.id}/voltas/gerar-ordem`, tokenDiretor, { client_mutation_id: v7(), cancha_id: canchaId, device_id: "diretor", ...(volta_id ? { volta_id } : {}) });
      const previa = async (volta: string) => (await api!.inject({ method: "GET", url: `/api/v1/canchas/${canchaId}/voltas/${volta}/previa-homologacao`, headers: { authorization: `Bearer ${tokenDiretor}` } })).json();
      const homologar = (volta: string, versao: string) => post(`canchas/${canchaId}/voltas/${volta}/homologar`, tokenDiretor, { client_mutation_id: v7(), device_id: "diretor", pin: "222222", motivo: "Conferência da comissão", versao_previa: versao });
      const julgar = async (volta: string, resultados: string[]) => {
        expect((await post(`canchas/${canchaId}/chamar-proximo`, tokenDiretor, { client_mutation_id: v7(), device_id: "diretor" })).statusCode).toBe(200);
        const fila = await db.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, volta)).orderBy(asc(ordem_chamada.posicao));
        expect(fila).toHaveLength(resultados.length);
        for (const [i, item] of fila.entries()) {
          const resposta = await post(`canchas/${canchaId}/julgamentos`, tokenJuiz, { client_mutation_id: v7(), volta_id: volta, inscricao_id: item.inscricao_id, competidor_id: item.competidor_atual_id, numero_tentativa: 1, resultado_binario: resultados[i], device_id: "juiz", occurred_at: new Date().toISOString() });
          expect(resposta.statusCode, resposta.body).toBe(201);
        }
        return fila;
      };
      const inicial = await gerar();
      expect(inicial.statusCode, inicial.body).toBe(201);
      const classificatoria: string = inicial.json().volta_id;
      const classificadas = await julgar(classificatoria, ["POSITIVA", "POSITIVA", "NEGATIVA", "NEGATIVA"]);
      const distribuicao = await homologar(classificatoria, (await previa(classificatoria)).versao);
      expect(distribuicao.statusCode, distribuicao.body).toBe(200);
      const finais = distribuicao.json().finais;
      expect(finais.map((item: { forca: string }) => item.forca)).toEqual(["A", "B"]);
      // A força registrada na homologação prevalece sobre um estado divergente da inscrição.
      await db.update(inscricoes).set({ forca_atribuida: "B" }).where(eq(inscricoes.id, classificadas[0]!.inscricao_id));
      expect((await gerar(finais[0].volta_id)).statusCode).toBe(409);
      await db.update(inscricoes).set({ forca_atribuida: "A" }).where(eq(inscricoes.id, classificadas[0]!.inscricao_id));
      const proximas: string[] = [];
      for (const [indice, final] of finais.entries()) {
        const ordem = await gerar(final.volta_id);
        expect(ordem.statusCode, ordem.body).toBe(201);
        const fila = await julgar(final.volta_id, ["NEGATIVA", "NEGATIVA"]);
        expect(fila.map((item) => item.inscricao_id).sort()).toEqual(classificadas.slice(indice * 2, indice * 2 + 2).map((item) => item.inscricao_id).sort());
        const resultado = await previa(final.volta_id);
        expect(resultado.apuracao_final_sugerida.status).toBe("REPETIR_RODADA_TODOS_ERRARAM");
        if (indice === 0) {
          await db.update(inscricoes).set({ forca_atribuida: "B" }).where(eq(inscricoes.id, classificadas[0]!.inscricao_id));
          const divergente = await homologar(final.volta_id, (await previa(final.volta_id)).versao);
          expect(divergente.statusCode).toBe(409);
          await db.update(inscricoes).set({ forca_atribuida: "A" }).where(eq(inscricoes.id, classificadas[0]!.inscricao_id));
        }
        const homologada = await homologar(final.volta_id, resultado.versao);
        expect(homologada.statusCode, homologada.body).toBe(200);
        proximas.push(homologada.json().proxima_volta_id);
      }
      const voltas = await db.select().from(voltas_baterias).where(eq(voltas_baterias.modalidade_id, modalidade.id));
      expect(voltas.filter((item) => proximas.includes(item.id)).map((item) => ({ forca: item.forca, numero: item.numero_volta, fase: item.fase })).sort((a, b) => String(a.forca).localeCompare(String(b.forca)))).toEqual([{ forca: "A", numero: 3, fase: "MATA_MATA" }, { forca: "B", numero: 3, fase: "MATA_MATA" }]);
      const ordemB = await gerar(proximas[1]);
      expect(ordemB.statusCode, ordemB.body).toBe(201);
      expect((await db.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, proximas[1]!))).map((item) => item.inscricao_id).sort()).toEqual(classificadas.slice(2).map((item) => item.inscricao_id).sort());
      const registros = await db.select().from(local_event_store).orderBy(asc(local_event_store.seq));
      const eventos = registros.map((item) => ({ seq: item.seq, client_mutation_id: item.client_mutation_id, device_id: item.device_id, tenant_id: item.tenant_id, rodeio_id: item.rodeio_id, ...(item.cancha_id ? { cancha_id: item.cancha_id } : {}), actor_user_id: item.actor_user_id, event_type: item.event_type, occurred_at: item.occurred_at, payload: JSON.parse(item.payload_json) }));
      const sync = await cloud.inject({ method: "POST", url: "/api/v1/sync/events", headers: { authorization: `Bearer ${syncToken}`, "x-hub-device-id": hubDeviceId }, payload: eventos });
      expect(sync.statusCode, sync.body).toBe(200);
      const espelho = await openDatabase({ url: databaseUrl });
      try {
        const filas = await espelho.db.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, proximas[1]!));
        expect(filas.map((item) => item.inscricao_id).sort()).toEqual(classificadas.slice(2).map((item) => item.inscricao_id).sort());
        expect((await espelho.db.select().from(voltas_baterias).where(eq(voltas_baterias.id, proximas[0]!)))[0]).toMatchObject({ forca: "A", status: "PENDENTE" });
      } finally { espelho.client.close(); }
    } finally { client.close(); }
  } finally { await api?.close(); await cloud?.close(); await rm(pasta, { recursive: true, force: true }); }
}, 45_000);
