import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as aguardar } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq } from "drizzle-orm";
import { audit_logs, canchas, homologacao_pin, inscricoes, local_event_store, modalidades, openDatabase, ordem_chamada, premiacoes_homologadas, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { criarApi } from "../src/app.js";
import { calcularPrevia } from "../src/cancha/previa.js";

it("repete todos erram e continua empate por força, com PIN e sincronização real", async () => {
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
      const inscritas = await db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidade.id)).orderBy(asc(inscricoes.id)).limit(3);
      expect(inscritas).toHaveLength(3);
      // O pagamento é preparado no banco isolado como dado da fixture, sem simular gateway.
      for (const item of inscritas) await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(eq(inscricoes.id, item.id));
      const regras = { modo_avaliacao: "ACUMULATIVO_FORCAS", armadas_por_volta: 1, voltas_classificatorias: 1, forcas: [{ nome: "A", min_armadas: 0, max_armadas: 1 }], desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: false, premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { 1: 10000 } } };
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
      const homologar = (volta: string, versao: string, pin = "222222", mutation = v7()) => post(`canchas/${canchaId}/voltas/${volta}/homologar`, tokenDiretor, { client_mutation_id: mutation, device_id: "diretor", pin, motivo: "Conferência da comissão", versao_previa: versao });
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
      await julgar(classificatoria, ["POSITIVA", "POSITIVA", "POSITIVA"]);
      const classificada = await homologar(classificatoria, (await previa(classificatoria)).versao);
      expect(classificada.statusCode, classificada.body).toBe(200);
      const finalId: string = classificada.json().finais[0].volta_id;
      expect((await gerar(finalId)).statusCode).toBe(201);
      const filaFinal = await julgar(finalId, ["NEGATIVA", "NEGATIVA", "NEGATIVA"]);
      const resultadoFinal = await previa(finalId);
      expect(resultadoFinal.apuracao_final_sugerida).toMatchObject({ status: "REPETIR_RODADA_TODOS_ERRARAM" });
      expect((await homologar(finalId, resultadoFinal.versao, "000000")).statusCode).toBe(403);
      expect((await homologar(finalId, "0".repeat(64))).statusCode).toBe(409);
      expect((await db.select().from(voltas_baterias).where(eq(voltas_baterias.id, finalId)))[0]?.status).toBe("EM_ANDAMENTO");
      const repetida = await homologar(finalId, resultadoFinal.versao);
      expect(repetida.statusCode, repetida.body).toBe(200);
      const mata1: string = repetida.json().proxima_volta_id;
      expect((await db.select().from(voltas_baterias).where(eq(voltas_baterias.id, mata1)))[0]).toMatchObject({ fase: "MATA_MATA", forca: "A", status: "PENDENTE" });
      for (const item of filaFinal) expect((await db.select().from(inscricoes).where(eq(inscricoes.id, item.inscricao_id)))[0]?.eliminado).toBe(0);
      expect((await gerar(mata1)).statusCode).toBe(201);
      const filaMata = await julgar(mata1, ["POSITIVA", "POSITIVA", "NEGATIVA"]);
      const empate = await previa(mata1);
      expect(empate.apuracao_final_sugerida).toEqual({ status: "MATA_MATA_CONTINUA", finalistas: [filaMata[0]!.inscricao_id, filaMata[1]!.inscricao_id] });
      const avancou = await homologar(mata1, empate.versao);
      expect(avancou.statusCode, avancou.body).toBe(200);
      const mata2: string = avancou.json().proxima_volta_id;
      expect((await db.select().from(inscricoes).where(eq(inscricoes.id, filaMata[2]!.inscricao_id)))[0]?.eliminado).toBe(1);
      // Divergência simulada em banco isolado: uma alteração de estado não pode contrariar a assinatura anterior.
      await db.update(inscricoes).set({ eliminado: 0 }).where(eq(inscricoes.id, filaMata[2]!.inscricao_id));
      const divergente = await gerar(mata2);
      expect(divergente.statusCode).toBe(409);
      expect(divergente.json().erro).toContain("divergem da decisão homologada");
      await db.update(inscricoes).set({ eliminado: 1 }).where(eq(inscricoes.id, filaMata[2]!.inscricao_id));
      const proxima = await gerar(mata2);
      expect(proxima.statusCode, proxima.body).toBe(201);
      const filaSeguinte = await db.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, mata2));
      expect(filaSeguinte.map((item) => item.inscricao_id).sort()).toEqual(filaMata.slice(0, 2).map((item) => item.inscricao_id).sort());
      const [audit] = await db.select().from(audit_logs).where(eq(audit_logs.registro_id, mata1));
      expect(JSON.parse(audit!.valor_novo_json!)).toMatchObject({ forca: "A", apuracao_final: { status: "MATA_MATA_CONTINUA" } });
      const filaDecisiva = await julgar(mata2, ["POSITIVA", "NEGATIVA"]);
      const previaCampeao = await previa(mata2);
      expect(previaCampeao.apuracao_final_sugerida).toEqual({ status: "CAMPEAO_DEFINIDO", finalistas: [filaDecisiva[0]!.inscricao_id] });
      expect(previaCampeao.resultado_homologado).toBeNull();
      expect((await db.select().from(voltas_baterias).where(eq(voltas_baterias.id, mata2)))[0]?.status).toBe("EM_ANDAMENTO");
      // Reiniciar o Hub renova o limitador da fixture; o banco e a autoridade continuam os mesmos.
      await api.close();
      api = await criarApi({ ...opcoes, databaseUrl: hubUrl, servico: "HUB", cloudApiUrl: cloudUrl, hubSyncToken: syncToken, hubDeviceId, portalUrl: "https://rodeio.example" });
      expect((await homologar(mata2, previaCampeao.versao, "000000")).statusCode).toBe(403);
      expect((await homologar(mata2, "0".repeat(64))).statusCode).toBe(409);
      const mutationCampeao = v7();
      const concorrentes = await Promise.all([homologar(mata2, previaCampeao.versao, "222222", mutationCampeao), homologar(mata2, previaCampeao.versao, "222222", mutationCampeao)]);
      const decisao = concorrentes.find((item) => item.statusCode === 200);
      const outra = concorrentes.find((item) => item !== decisao);
      if (!decisao || !outra) throw new Error("A homologação concorrente não retornou sucesso.");
      expect(decisao.statusCode, decisao.body).toBe(200);
      expect(decisao.json()).toMatchObject({ volta_id: mata2, campeao_inscricao_id: filaDecisiva[0]!.inscricao_id });
      expect(decisao.json()).not.toHaveProperty("proxima_volta_id");
      if (outra.statusCode === 503) {
        expect(outra.headers["retry-after"]).toBe("1");
        await aguardar(1000);
      }
      else expect(outra.statusCode, outra.body).toBe(200);
      const repeticao = outra.statusCode === 503 ? await homologar(mata2, previaCampeao.versao, "222222", mutationCampeao) : outra;
      expect(repeticao.statusCode, repeticao.body).toBe(200);
      expect(repeticao.json()).toEqual(decisao.json());
      expect((await previa(mata2)).resultado_homologado).toEqual({ campeao_inscricao_id: filaDecisiva[0]!.inscricao_id, forca: "A", homologado_em: decisao.json().homologada_em });
      expect((await db.select().from(inscricoes).where(eq(inscricoes.id, filaDecisiva[1]!.inscricao_id)))[0]?.eliminado).toBe(1);
      expect((await db.select().from(canchas).where(eq(canchas.id, canchaId)))[0]?.volta_ativa_id).toBeNull();
      expect(await db.select().from(premiacoes_homologadas)).toHaveLength(0);
      expect(await db.select().from(homologacao_pin).where(eq(homologacao_pin.client_mutation_id, mutationCampeao))).toHaveLength(1);
      const [auditoriaCampeao] = await db.select().from(audit_logs).where(eq(audit_logs.registro_id, mata2));
      expect(JSON.parse(auditoriaCampeao!.valor_novo_json!)).toMatchObject({ campeao_inscricao_id: filaDecisiva[0]!.inscricao_id, forca: "A" });
      const registros = await db.select().from(local_event_store).orderBy(asc(local_event_store.seq));
      expect(registros.filter((item) => item.event_type === "VOLTA_HOMOLOGADA_PIN")).toHaveLength(4);
      for (const item of registros.filter((item) => item.event_type === "VOLTA_HOMOLOGADA_PIN")) expect(item.payload_json).not.toContain("222222");
      const eventos = registros.map((item) => ({ seq: item.seq, client_mutation_id: item.client_mutation_id, device_id: item.device_id, tenant_id: item.tenant_id, rodeio_id: item.rodeio_id, ...(item.cancha_id ? { cancha_id: item.cancha_id } : {}), actor_user_id: item.actor_user_id, event_type: item.event_type, occurred_at: item.occurred_at, payload: JSON.parse(item.payload_json) }));
      const contraditorios = eventos.map((item) => item.client_mutation_id === mutationCampeao ? { ...item, payload: { ...item.payload, proxima_volta_id: v7() } } : item);
      const syncContraditorio = await cloud.inject({ method: "POST", url: "/api/v1/sync/events", headers: { authorization: `Bearer ${syncToken}`, "x-hub-device-id": hubDeviceId }, payload: contraditorios });
      expect(syncContraditorio.statusCode, syncContraditorio.body).toBe(422);
      const adulterados = eventos.map((item) => item.client_mutation_id === mutationCampeao ? { ...item, payload: { ...item.payload, campeao_inscricao_id: filaDecisiva[1]!.inscricao_id } } : item);
      const syncAdulterado = await cloud.inject({ method: "POST", url: "/api/v1/sync/events", headers: { authorization: `Bearer ${syncToken}`, "x-hub-device-id": hubDeviceId }, payload: adulterados });
      expect(syncAdulterado.statusCode, syncAdulterado.body).toBe(409);
      const sincronizar = () => cloud!.inject({ method: "POST", url: "/api/v1/sync/events", headers: { authorization: `Bearer ${syncToken}`, "x-hub-device-id": hubDeviceId }, payload: eventos });
      const sync = await sincronizar();
      expect(sync.statusCode, sync.body).toBe(200);
      const replay = await sincronizar();
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json()).toEqual(sync.json());
      const espelho = await openDatabase({ url: databaseUrl });
      try {
        expect((await espelho.db.select().from(voltas_baterias).where(eq(voltas_baterias.id, finalId)))[0]?.status).toBe("HOMOLOGADA");
        expect((await espelho.db.select().from(voltas_baterias).where(eq(voltas_baterias.id, mata1)))[0]?.status).toBe("HOMOLOGADA");
        expect((await espelho.db.select().from(inscricoes).where(eq(inscricoes.id, filaMata[2]!.inscricao_id)))[0]?.eliminado).toBe(1);
        expect((await espelho.db.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, mata2))).map((item) => item.inscricao_id).sort()).toEqual(filaMata.slice(0, 2).map((item) => item.inscricao_id).sort());
        expect((await espelho.db.select().from(voltas_baterias).where(eq(voltas_baterias.id, mata2)))[0]?.status).toBe("HOMOLOGADA");
        expect((await espelho.db.select().from(inscricoes).where(eq(inscricoes.id, filaDecisiva[1]!.inscricao_id)))[0]?.eliminado).toBe(1);
        const [auditoria] = await espelho.db.select().from(audit_logs).where(eq(audit_logs.registro_id, mata2));
        expect(JSON.parse(auditoria!.valor_novo_json!)).toMatchObject({ campeao_inscricao_id: filaDecisiva[0]!.inscricao_id });
        expect(await espelho.db.select().from(premiacoes_homologadas)).toHaveLength(0);
        const consultaCloud = await espelho.db.transaction((tx) => calcularPrevia(tx, { voltaId: mata2, canchaId, rodeioId, tenantId: modalidade.tenant_id }));
        expect(consultaCloud).toMatchObject({ status: 200, dados: { resultado_homologado: { campeao_inscricao_id: filaDecisiva[0]!.inscricao_id, forca: "A", homologado_em: decisao.json().homologada_em } } });
      } finally { espelho.client.close(); }
    } finally { client.close(); }
  } finally { await api?.close(); await cloud?.close(); await rm(pasta, { recursive: true, force: true }); }
}, 45_000);
