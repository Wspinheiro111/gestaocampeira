import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq } from "drizzle-orm";
import { audit_logs, homologacao_pin, inscricoes, local_event_store, modalidades, openDatabase, ordem_chamada, rodeios, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";

it("exige PIN e prévia atual antes de aplicar corte e criar a próxima classificatória", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-homologar-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const rodeioId = "018f7f11-0000-7000-8000-000000000002", canchaId = "018f7f11-0000-7000-8000-000000000004";
  let api: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    for (const tarefa of ["migrate", "seed"]) execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], {
      cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl },
    });
    const { client, db } = await openDatabase({ url: databaseUrl });
    let modalidadeId: string, tenantId: string, diretorId: string, juizId: string;
    try {
      const [modalidade] = await db.select().from(modalidades).where(eq(modalidades.nome, "Tiro de Laço Individual"));
      const [diretor] = await db.select().from(usuarios).where(eq(usuarios.role, "DIRETOR_CAMPEIRO"));
      const [juiz] = await db.select().from(usuarios).where(eq(usuarios.role, "JUIZ"));
      if (!modalidade || !diretor || !juiz) throw new Error("Fixtures ausentes.");
      modalidadeId = modalidade.id; tenantId = modalidade.tenant_id; diretorId = diretor.id; juizId = juiz.id;
      const inscritas = await db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidadeId)).orderBy(asc(inscricoes.id)).limit(2);
      if (inscritas.length !== 2) throw new Error("Inscrições insuficientes.");
      for (const item of inscritas) await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(eq(inscricoes.id, item.id));
      const regras = { modo_avaliacao: "ELIMINACAO_DIRETA", armadas_por_volta: 1, voltas_classificatorias: 2, forcas: [], eliminacao_direta: { min_armadas_por_volta_para_seguir: 1, volta_corte_recompra: 1 }, desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: false, premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { 1: 10000 } } };
      await db.update(modalidades).set({ modo_avaliacao: "ELIMINACAO_DIRETA", intervalo_minimo_descanso: 0, config_regras_json: JSON.stringify(regras) }).where(eq(modalidades.id, modalidadeId));
      await db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, rodeioId));
    } finally { client.close(); }
    api = await criarApi({ databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB" });
    const diretor = api.jwt.sign({ sub: diretorId, tenant_id: tenantId, rodeio_id: rodeioId });
    const juiz = api.jwt.sign({ sub: juizId, tenant_id: tenantId, rodeio_id: rodeioId });
    const post = (url: string, token: string, payload: object) => api!.inject({ method: "POST", url: `/api/v1/${url}`, headers: { authorization: `Bearer ${token}` }, payload });
    const gerada = await post(`modalidades/${modalidadeId}/voltas/gerar-ordem`, diretor, { client_mutation_id: v7(), cancha_id: canchaId, device_id: "diretor" });
    expect(gerada.statusCode).toBe(201);
    const { volta_id } = z.object({ volta_id: z.string() }).parse(gerada.json());
    const previa = () => api!.inject({ method: "GET", url: `/api/v1/canchas/${canchaId}/voltas/${volta_id}/previa-homologacao`, headers: { authorization: `Bearer ${diretor}` } });
    const versaoInicial = z.object({ versao: z.string() }).parse((await previa()).json()).versao;
    const assinar = (token: string, payload: object) => post(`canchas/${canchaId}/voltas/${volta_id}/homologar`, token, payload);
    const pedido = { client_mutation_id: v7(), device_id: "diretor", pin: "222222", motivo: "Conferência da comissão", versao_previa: versaoInicial };
    const { pin: omitido, ...semPin } = pedido;
    expect(omitido).toBe("222222");
    expect((await assinar(diretor, semPin)).statusCode).toBe(403);
    expect((await assinar(juiz, pedido)).statusCode).toBe(403);
    expect((await assinar(diretor, pedido)).statusCode).toBe(409);
    expect((await post(`canchas/${canchaId}/chamar-proximo`, diretor, { client_mutation_id: v7(), device_id: "diretor" })).statusCode).toBe(200);
    const { client: consulta, db: banco } = await openDatabase({ url: databaseUrl });
    try {
      const fila = await banco.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, volta_id)).orderBy(asc(ordem_chamada.posicao));
      const [primeira, segunda] = fila;
      if (!primeira?.competidor_atual_id || !segunda?.competidor_atual_id) throw new Error("Fila incompleta.");
      for (const [item, resultado] of [[primeira, "POSITIVA"], [segunda, "NEGATIVA"]] as const) {
        expect((await post(`canchas/${canchaId}/julgamentos`, juiz, { client_mutation_id: v7(), volta_id, inscricao_id: item.inscricao_id, competidor_id: item.competidor_atual_id, numero_tentativa: 1, resultado_binario: resultado, device_id: "juiz", occurred_at: new Date().toISOString() })).statusCode).toBe(201);
      }
      await consulta.execute("PRAGMA recursive_triggers = OFF");
      await expect(consulta.execute({ sql: "DELETE FROM voltas_baterias WHERE id = ?", args: [volta_id] })).rejects.toThrow();
      await expect(consulta.execute({ sql: "INSERT OR REPLACE INTO voltas_baterias SELECT * FROM voltas_baterias WHERE id = ?", args: [volta_id] })).rejects.toThrow();
      expect((await banco.select().from(inscricoes).where(eq(inscricoes.id, segunda.inscricao_id)))[0]?.eliminado).toBe(1);
      const encerradaEm = new Date().toISOString();
      await banco.update(voltas_baterias).set({ status: "ENCERRADA", encerrada_em: encerradaEm }).where(eq(voltas_baterias.id, volta_id));
      const confirmacao = z.object({ versao: z.string(), pronta_para_conferencia: z.boolean() }).parse((await previa()).json());
      expect(confirmacao.pronta_para_conferencia).toBe(true);
      const semDecisao = { ...pedido, client_mutation_id: v7(), versao_previa: confirmacao.versao };
      expect((await assinar(diretor, semDecisao)).json()).toEqual({ erro: "Restou uma única equipe na disputa. A comissão precisa decidir antes de homologar." });
      // Cada tentativa conta no limite de PIN; reabrir o servidor renova o limitador da fixture isolada.
      await api.close();
      api = await criarApi({ databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB" });
      const certo = { ...semDecisao, client_mutation_id: v7(), decisao_comissao: "SEGUIR_DISPUTA" };
      const respostasIguais = await Promise.all([assinar(diretor, certo), assinar(diretor, certo)]);
      expect(respostasIguais.map((item) => item.statusCode)).toEqual([200, 200]);
      const resposta = respostasIguais[0];
      if (!resposta || !respostasIguais[1]) throw new Error("Respostas da homologação ausentes.");
      expect(respostasIguais[1].json()).toEqual(resposta.json());
      const dados = z.object({ volta_id: z.string(), proxima_volta_id: z.string(), homologada_em: z.string() }).parse(resposta.json());
      expect(await banco.select().from(voltas_baterias).where(eq(voltas_baterias.id, volta_id))).toMatchObject([{ status: "HOMOLOGADA", encerrada_em: encerradaEm, homologada_por: diretorId, homologada_por_pin_em: dados.homologada_em }]);
      await consulta.execute("PRAGMA recursive_triggers = OFF");
      await expect(consulta.execute({ sql: "UPDATE voltas_baterias SET status = 'EM_ANDAMENTO' WHERE id = ?", args: [volta_id] })).rejects.toThrow();
      await expect(consulta.execute({ sql: "DELETE FROM voltas_baterias WHERE id = ?", args: [volta_id] })).rejects.toThrow();
      await expect(consulta.execute({ sql: "INSERT OR REPLACE INTO voltas_baterias SELECT * FROM voltas_baterias WHERE id = ?", args: [volta_id] })).rejects.toThrow();
      await expect(consulta.execute({ sql: "INSERT INTO voltas_baterias (id, tenant_id, modalidade_id, cancha_id, numero_volta, status, created_at) VALUES (?, ?, ?, ?, 9, 'HOMOLOGADA', ?)", args: [v7(), tenantId, modalidadeId, canchaId, new Date().toISOString()] })).rejects.toThrow();
      expect((await banco.select().from(inscricoes).where(eq(inscricoes.id, primeira.inscricao_id)))[0]?.eliminado).toBe(0);
      expect((await banco.select().from(inscricoes).where(eq(inscricoes.id, segunda.inscricao_id)))[0]?.eliminado).toBe(1);
      expect(await banco.select().from(audit_logs).where(eq(audit_logs.registro_id, volta_id)).orderBy(audit_logs.created_at)).toMatchObject([{ acao: "SORTEAR_ORDEM", pin_verificado: 0, valor_novo_json: expect.stringMatching(/^\{"equipes":\d+,"cancha":"Cancha Principal"\}$/) }, { acao: "HOMOLOGAR_VOLTA", pin_verificado: 1, motivo: certo.motivo }]);
      expect(await banco.select().from(homologacao_pin).where(eq(homologacao_pin.client_mutation_id, certo.client_mutation_id))).toMatchObject([{ acao: "HOMOLOGAR_VOLTA", volta_id }]);
      const [evento] = await banco.select().from(local_event_store).where(eq(local_event_store.client_mutation_id, certo.client_mutation_id));
      expect(evento?.event_type).toBe("VOLTA_HOMOLOGADA_PIN");
      expect(evento?.payload_json).not.toContain(certo.pin);
      const proxima = await post(`modalidades/${modalidadeId}/voltas/gerar-ordem`, diretor, { client_mutation_id: v7(), cancha_id: canchaId, volta_id: dados.proxima_volta_id, device_id: "diretor" });
      expect(proxima.statusCode).toBe(201);
      expect(proxima.json()).toMatchObject({ volta_id: dados.proxima_volta_id, quantidade: 1 });
      expect(await banco.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, dados.proxima_volta_id))).toMatchObject([{ inscricao_id: primeira.inscricao_id }]);
      expect((await post(`canchas/${canchaId}/chamar-proximo`, diretor, { client_mutation_id: v7(), device_id: "diretor" })).statusCode).toBe(200);
      expect((await post(`canchas/${canchaId}/julgamentos`, juiz, { client_mutation_id: v7(), volta_id: dados.proxima_volta_id, inscricao_id: primeira.inscricao_id, competidor_id: primeira.competidor_atual_id, numero_tentativa: 1, resultado_binario: "POSITIVA", device_id: "juiz", occurred_at: new Date().toISOString() })).statusCode).toBe(201);
      const previaFinal = await api.inject({ method: "GET", url: `/api/v1/canchas/${canchaId}/voltas/${dados.proxima_volta_id}/previa-homologacao`, headers: { authorization: `Bearer ${diretor}` } });
      const versaoFinal = z.object({ versao: z.string() }).parse(previaFinal.json()).versao;
      // Reiniciar o servidor também renova o limitador de tentativas desta fixture isolada.
      await api.close();
      api = await criarApi({ databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB" });
      expect((await assinar(diretor, { ...certo, pin: "000000" })).statusCode).toBe(409);
      const faseFinal = await post(`canchas/${canchaId}/voltas/${dados.proxima_volta_id}/homologar`, diretor, { client_mutation_id: v7(), device_id: "diretor", pin: "222222", motivo: "Conferência da comissão", versao_previa: versaoFinal });
      expect(faseFinal.statusCode).toBe(409);
      // Terminadas as voltas de eliminação, a equipe única só pode ser declarada campeã.
      expect(faseFinal.json()).toMatchObject({ erro: expect.stringContaining("Restou uma única equipe") });
      expect((await banco.select().from(voltas_baterias).where(eq(voltas_baterias.id, dados.proxima_volta_id)))[0]?.status).toBe("EM_ANDAMENTO");
    } finally { consulta.close(); }
  } finally { await api?.close(); await rm(pasta, { recursive: true, force: true }); }
}, 30_000);
