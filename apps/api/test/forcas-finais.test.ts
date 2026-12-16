import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq } from "drizzle-orm";
import { audit_logs, inscricoes, local_event_store, modalidades, openDatabase, ordem_chamada, rodeios, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { criarApi } from "../src/app.js";

it("distribui forças após conferência explícita e PIN, criando filas independentes", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-forcas-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const rodeioId = "018f7f11-0000-7000-8000-000000000002", canchaId = "018f7f11-0000-7000-8000-000000000004";
  let api: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    for (const tarefa of ["migrate", "seed"]) execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl } });
    const { client, db } = await openDatabase({ url: databaseUrl });
    try {
      const [modalidade] = await db.select().from(modalidades).where(eq(modalidades.nome, "Tiro de Laço Individual"));
      const [diretor] = await db.select().from(usuarios).where(eq(usuarios.role, "DIRETOR_CAMPEIRO"));
      const [juiz] = await db.select().from(usuarios).where(eq(usuarios.role, "JUIZ"));
      if (!modalidade || !diretor || !juiz) throw new Error("Fixtures ausentes");
      const inscritas = await db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidade.id)).orderBy(asc(inscricoes.id)).limit(3);
      expect(inscritas).toHaveLength(3);
      // O pagamento é preparado no banco isolado como dado da fixture, sem simular gateway.
      for (const item of inscritas) await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(eq(inscricoes.id, item.id));
      const regras = { modo_avaliacao: "ACUMULATIVO_FORCAS", armadas_por_volta: 2, voltas_classificatorias: 1, forcas: [{ nome: "A", min_armadas: 2, max_armadas: 2 }, { nome: "B", min_armadas: 1, max_armadas: 1 }], desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: false, premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { 1: 10000 } } };
      await db.update(modalidades).set({ modo_avaliacao: "ACUMULATIVO_FORCAS", intervalo_minimo_descanso: 0, config_regras_json: JSON.stringify(regras) }).where(eq(modalidades.id, modalidade.id));
      await db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, rodeioId));
      api = await criarApi({ databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB" });
      const tokenDiretor = api.jwt.sign({ sub: diretor.id, tenant_id: modalidade.tenant_id, rodeio_id: rodeioId });
      const tokenJuiz = api.jwt.sign({ sub: juiz.id, tenant_id: modalidade.tenant_id, rodeio_id: rodeioId });
      const post = (url: string, token: string, payload: object) => api!.inject({ method: "POST", url: `/api/v1/${url}`, headers: { authorization: `Bearer ${token}` }, payload });
      const gerada = await post(`modalidades/${modalidade.id}/voltas/gerar-ordem`, tokenDiretor, { client_mutation_id: v7(), cancha_id: canchaId, device_id: "diretor" });
      expect(gerada.statusCode).toBe(201);
      const voltaId: string = gerada.json().volta_id;
      expect((await post(`canchas/${canchaId}/chamar-proximo`, tokenDiretor, { client_mutation_id: v7(), device_id: "diretor" })).statusCode).toBe(200);
      const fila = await db.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, voltaId)).orderBy(asc(ordem_chamada.posicao));
      expect(fila).toHaveLength(3);
      for (const [indice, item] of fila.entries()) {
        if (!item.competidor_atual_id) throw new Error("Competidor ausente");
        for (let tentativa = 1; tentativa <= 2; tentativa++) {
          const julgamento = await post(`canchas/${canchaId}/julgamentos`, tokenJuiz, { client_mutation_id: v7(), volta_id: voltaId, inscricao_id: item.inscricao_id, competidor_id: item.competidor_atual_id, numero_tentativa: tentativa, resultado_binario: tentativa <= 2 - indice ? "POSITIVA" : "NEGATIVA", device_id: "juiz", occurred_at: new Date().toISOString() });
          expect(julgamento.statusCode, julgamento.body).toBe(201);
        }
      }
      const respostaPrevia = await api.inject({ method: "GET", url: `/api/v1/canchas/${canchaId}/voltas/${voltaId}/previa-homologacao`, headers: { authorization: `Bearer ${tokenDiretor}` } });
      const previa = respostaPrevia.json();
      expect(previa.pronta_para_conferencia).toBe(true);
      expect(previa.resultados.map((item: { situacao_forca_sugerida: string }) => item.situacao_forca_sugerida).sort()).toEqual(["CLASSIFICADA_EM_FORCA", "CLASSIFICADA_EM_FORCA", "SEM_FORCA"]);
      expect((await db.select().from(inscricoes).where(eq(inscricoes.id, fila[2]!.inscricao_id)))[0]?.eliminado).toBe(0);
      const pedido = { client_mutation_id: v7(), device_id: "diretor", pin: "222222", motivo: "Conferência da comissão", versao_previa: previa.versao };
      const url = `canchas/${canchaId}/voltas/${voltaId}/homologar`;
      const semConfirmacao = await post(url, tokenDiretor, pedido);
      expect(semConfirmacao.statusCode).toBe(409);
      expect(semConfirmacao.json().erro).toContain("confirme");
      expect((await db.select().from(voltas_baterias).where(eq(voltas_baterias.id, voltaId)))[0]?.status).toBe("EM_ANDAMENTO");
      const confirmado = { ...pedido, confirmar_sem_forca: true };
      const homologada = await post(url, tokenDiretor, confirmado);
      expect(homologada.statusCode, homologada.body).toBe(200);
      const dados = homologada.json();
      expect(dados.finais.map((item: { forca: string }) => item.forca)).toEqual(["A", "B"]);
      expect((await post(url, tokenDiretor, confirmado)).json()).toEqual(dados);
      for (const [indice, item] of fila.entries()) expect((await db.select().from(inscricoes).where(eq(inscricoes.id, item.inscricao_id)))[0]).toMatchObject({ forca_atribuida: ["A", "B", null][indice], eliminado: indice === 2 ? 1 : 0 });
      const [auditoria] = await db.select().from(audit_logs).where(eq(audit_logs.registro_id, voltaId));
      expect(JSON.parse(auditoria!.valor_novo_json!)).toMatchObject({ confirmar_sem_forca: true });
      const [evento] = await db.select().from(local_event_store).where(eq(local_event_store.client_mutation_id, pedido.client_mutation_id));
      expect(evento!.payload_json).not.toContain(pedido.pin);
      const ordemA = await post(`modalidades/${modalidade.id}/voltas/gerar-ordem`, tokenDiretor, { client_mutation_id: v7(), cancha_id: canchaId, volta_id: dados.finais[0].volta_id, device_id: "diretor" });
      expect(ordemA.statusCode, ordemA.body).toBe(201);
      expect(await db.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, dados.finais[0].volta_id))).toMatchObject([{ inscricao_id: fila[0]!.inscricao_id }]);
      expect((await db.select().from(voltas_baterias).where(eq(voltas_baterias.id, dados.finais[1].volta_id)))[0]?.status).toBe("PENDENTE");
    } finally { client.close(); }
  } finally { await api?.close(); await rm(pasta, { recursive: true, force: true }); }
}, 30_000);
