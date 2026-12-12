import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq, inArray } from "drizzle-orm";
import { audit_logs, inscricao_membros, inscricoes, julgamentos, modalidades, openDatabase, ordem_chamada, rodeios, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";

it("avança os integrantes da dupla e chama a próxima equipe ao concluir suas armadas", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-julgamentos-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const rodeioId = "018f7f11-0000-7000-8000-000000000002";
  const canchaId = "018f7f11-0000-7000-8000-000000000004";
  let api: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    for (const tarefa of ["migrate", "seed"]) execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], {
      cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl },
    });
    const { client, db } = await openDatabase({ url: databaseUrl });
    let modalidadeId: string;
    let diretorId: string;
    let juizId: string;
    let tenantId: string;
    try {
      const [modalidade] = await db.select().from(modalidades).where(eq(modalidades.nome, "Laço Dupla"));
      const [diretor] = await db.select().from(usuarios).where(eq(usuarios.role, "DIRETOR_CAMPEIRO"));
      const [juiz] = await db.select().from(usuarios).where(eq(usuarios.role, "JUIZ"));
      if (!modalidade || !diretor || !juiz) throw new Error("Fixtures ausentes.");
      modalidadeId = modalidade.id; diretorId = diretor.id; juizId = juiz.id; tenantId = modalidade.tenant_id;
      const candidatas = await db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidade.id)).orderBy(asc(inscricoes.id)).limit(2);
      await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(inArray(inscricoes.id, candidatas.map((item) => item.id)));
      const regras = z.record(z.string(), z.unknown()).parse(JSON.parse(modalidade.config_regras_json));
      await db.update(modalidades).set({ intervalo_minimo_descanso: 0, config_regras_json: JSON.stringify({ ...regras, armadas_por_volta: 3, armadas_por_integrante: [1, 2] }) }).where(eq(modalidades.id, modalidade.id));
      await db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, rodeioId));
    } finally { client.close(); }
    api = await criarApi({ databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB" });
    const diretorToken = api.jwt.sign({ sub: diretorId, tenant_id: tenantId, rodeio_id: rodeioId });
    const juizToken = api.jwt.sign({ sub: juizId, tenant_id: tenantId, rodeio_id: rodeioId });
    const post = (url: string, token: string, payload: object) => api!.inject({ method: "POST", url: `/api/v1/${url}`, headers: { authorization: `Bearer ${token}` }, payload });
    const sorteio = await post(`modalidades/${modalidadeId}/voltas/gerar-ordem`, diretorToken, { client_mutation_id: v7(), cancha_id: canchaId, device_id: "diretor" });
    expect(sorteio.statusCode).toBe(201);
    const { volta_id } = z.object({ volta_id: z.string() }).parse(sorteio.json());
    const chamada = await post(`canchas/${canchaId}/chamar-proximo`, diretorToken, { client_mutation_id: v7(), device_id: "diretor" });
    expect(chamada.statusCode).toBe(200);
    const { inscricao_id } = z.object({ inscricao_id: z.string() }).parse(chamada.json());
    const { client: leitura, db: banco } = await openDatabase({ url: databaseUrl });
    try {
      const integrantes = await banco.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricao_id)).orderBy(asc(inscricao_membros.ordem_na_equipe));
      const [primeiro, segundo] = integrantes;
      if (!primeiro || !segundo) throw new Error("Equipe incompleta.");
      const lancar = (competidor_id: string, numero_tentativa: number, resultado_binario: string) => post(`canchas/${canchaId}/julgamentos`, juizToken, {
        client_mutation_id: v7(), volta_id, inscricao_id, competidor_id, numero_tentativa, resultado_binario, device_id: "tablet-juiz", occurred_at: new Date().toISOString(),
      });
      await banco.update(modalidades).set({ modo_avaliacao: "ELIMINACAO_DIRETA" }).where(eq(modalidades.id, modalidadeId));
      const modoInconsistente = await lancar(primeiro.competidor_id, 1, "POSITIVA");
      expect(modoInconsistente.statusCode).toBe(409);
      expect(modoInconsistente.json()).toMatchObject({ erro: "Modo de avaliação divergente da configuração." });
      expect(await banco.select().from(julgamentos).where(eq(julgamentos.volta_id, volta_id))).toHaveLength(0);
      await banco.update(modalidades).set({ modo_avaliacao: "ACUMULATIVO_FORCAS" }).where(eq(modalidades.id, modalidadeId));
      const [configurada] = await banco.select().from(modalidades).where(eq(modalidades.id, modalidadeId));
      if (!configurada) throw new Error("Modalidade ausente.");
      await banco.update(modalidades).set({ config_regras_json: "{" }).where(eq(modalidades.id, modalidadeId));
      const regrasInvalidas = await lancar(primeiro.competidor_id, 1, "POSITIVA");
      expect(regrasInvalidas.statusCode).toBe(409);
      expect(regrasInvalidas.json()).toMatchObject({ erro: "Configuração esportiva inválida." });
      expect(await banco.select().from(julgamentos).where(eq(julgamentos.volta_id, volta_id))).toHaveLength(0);
      await banco.update(modalidades).set({ config_regras_json: configurada.config_regras_json }).where(eq(modalidades.id, modalidadeId));
      expect((await lancar(segundo.competidor_id, 1, "POSITIVA")).statusCode).toBe(409);
      const primeiroLancamento = await lancar(primeiro.competidor_id, 1, "POSITIVA");
      expect(primeiroLancamento.statusCode).toBe(201);
      const primeiroId = z.object({ julgamento_id: z.string() }).parse(primeiroLancamento.json()).julgamento_id;
      const revisaoSemPapel = await post(`canchas/${canchaId}/julgamentos/${primeiroId}/revisar`, juizToken, { client_mutation_id: v7(), pin: "444444", motivo: "Conferência da marcação", resultado_binario: "NEGATIVA", device_id: "tablet-juiz" });
      expect(revisaoSemPapel.statusCode).toBe(403);
      await banco.update(modalidades).set({ tipo_motor: "GINETEADA" }).where(eq(modalidades.id, modalidadeId));
      const revisaoOutroMotor = await post(`canchas/${canchaId}/julgamentos/${primeiroId}/revisar`, diretorToken, { client_mutation_id: v7(), pin: "222222", motivo: "Conferência da marcação", resultado_binario: "NEGATIVA", device_id: "diretor" });
      expect(revisaoOutroMotor.statusCode).toBe(409);
      await banco.update(modalidades).set({ tipo_motor: "TIRO_DE_LACO" }).where(eq(modalidades.id, modalidadeId));
      expect(await banco.select().from(ordem_chamada).where(eq(ordem_chamada.inscricao_id, inscricao_id))).toMatchObject([{ status: "NA_BRETE", ordem_membro_atual: 2, competidor_atual_id: segundo.competidor_id }]);
      expect((await lancar(segundo.competidor_id, 1, "REPETICAO")).statusCode).toBe(201);
      expect((await lancar(segundo.competidor_id, 2, "FALTA")).statusCode).toBe(201);
      const ultimo = await lancar(segundo.competidor_id, 3, "POSITIVA");
      expect(ultimo.statusCode).toBe(201);
      let ultimoId = z.object({ julgamento_id: z.string() }).parse(ultimo.json()).julgamento_id;
      const fila = await banco.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, volta_id)).orderBy(asc(ordem_chamada.posicao));
      expect(fila).toHaveLength(2);
      expect(fila[0]).toMatchObject({ inscricao_id, status: "CONCLUIDO" });
      expect(fila[1]).toMatchObject({ status: "NA_BRETE", chamado_em: expect.any(String) });
      const [seguinte] = fila[1] ? await banco.select().from(inscricoes).where(eq(inscricoes.id, fila[1].inscricao_id)) : [];
      expect(seguinte?.check_in_cancha_em).toBe(fila[1]?.chamado_em);
      const revisarConsumo = (id: string, resultado_binario: string) => post(`canchas/${canchaId}/julgamentos/${id}/revisar`, diretorToken, {
        client_mutation_id: v7(), pin: "222222", motivo: "Conferência da marcação", resultado_binario, device_id: "diretor",
      });
      const voltar = await revisarConsumo(ultimoId, "REPETICAO");
      expect(voltar.statusCode).toBe(200);
      ultimoId = z.object({ julgamento_id: z.string() }).parse(voltar.json()).julgamento_id;
      const aposRevisao = await banco.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, volta_id)).orderBy(asc(ordem_chamada.posicao));
      expect(aposRevisao[0]).toMatchObject({ status: "NA_BRETE", competidor_atual_id: segundo.competidor_id });
      expect(aposRevisao[1]).toMatchObject({ status: "AGUARDANDO", chamado_em: null });
      const concluir = await revisarConsumo(ultimoId, "POSITIVA");
      expect(concluir.statusCode).toBe(200);
      ultimoId = z.object({ julgamento_id: z.string() }).parse(concluir.json()).julgamento_id;
      const pedido = { client_mutation_id: v7(), device_id: "tablet-juiz" };
      const desfazer = (id: string, dados = pedido) => post(`canchas/${canchaId}/julgamentos/${id}/desfazer`, juizToken, dados);
      expect((await desfazer(primeiroId)).statusCode).toBe(409);
      const desfeito = await desfazer(ultimoId);
      expect(desfeito.statusCode).toBe(200);
      expect((await desfazer(ultimoId)).json()).toEqual(desfeito.json());
      expect((await desfazer(ultimoId, { ...pedido, device_id: "outro" })).statusCode).toBe(409);
      const filaRestaurada = await banco.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, volta_id)).orderBy(asc(ordem_chamada.posicao));
      expect(filaRestaurada[0]).toMatchObject({ status: "NA_BRETE", competidor_atual_id: segundo.competidor_id, concluido_em: null });
      expect(filaRestaurada[1]).toMatchObject({ status: "AGUARDANDO", chamado_em: null });
      expect(await banco.select().from(julgamentos).where(eq(julgamentos.id, ultimoId))).toMatchObject([{ is_superseded: 1 }]);
      expect(await banco.select().from(audit_logs).where(eq(audit_logs.registro_id, ultimoId))).toMatchObject([{ acao: "DESFAZER_JULGAMENTO", pin_verificado: 0 }]);
      const corrigido = await lancar(segundo.competidor_id, 3, "NEGATIVA");
      expect(corrigido.statusCode).toBe(201);
      const corrigidoId = z.object({ julgamento_id: z.string() }).parse(corrigido.json()).julgamento_id;
      expect(await banco.select().from(julgamentos).where(eq(julgamentos.id, ultimoId))).toMatchObject([{ is_superseded: 1, superseded_by: corrigidoId }]);
      const proximaInscricao = filaRestaurada[1]?.inscricao_id;
      if (!proximaInscricao) throw new Error("Próxima equipe ausente.");
      const proximaEquipe = await banco.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, proximaInscricao)).orderBy(asc(inscricao_membros.ordem_na_equipe));
      const [a, b] = proximaEquipe;
      if (!a || !b) throw new Error("Próxima equipe incompleta.");
      const lancarSeguinte = (competidor_id: string, numero_tentativa: number) => post(`canchas/${canchaId}/julgamentos`, juizToken, {
        client_mutation_id: v7(), volta_id, inscricao_id: proximaInscricao, competidor_id, numero_tentativa, resultado_binario: "POSITIVA", device_id: "tablet-juiz", occurred_at: new Date().toISOString(),
      });
      expect((await lancarSeguinte(a.competidor_id, 1)).statusCode).toBe(201);
      expect((await lancarSeguinte(b.competidor_id, 1)).statusCode).toBe(201);
      const finalSeguinte = await lancarSeguinte(b.competidor_id, 2);
      expect(finalSeguinte.statusCode).toBe(201);
      expect((await revisarConsumo(corrigidoId, "REPETICAO")).statusCode).toBe(409);
      expect((await desfazer(corrigidoId, { client_mutation_id: v7(), device_id: "tablet-juiz" })).statusCode).toBe(409);
      const finalSeguinteId = z.object({ julgamento_id: z.string() }).parse(finalSeguinte.json()).julgamento_id;
      await new Promise((resolve) => setTimeout(resolve, 5100));
      expect((await desfazer(finalSeguinteId, { client_mutation_id: v7(), device_id: "tablet-juiz" })).statusCode).toBe(409);
    } finally { leitura.close(); }
  } finally { await api?.close(); await rm(pasta, { recursive: true, force: true }); }
}, 30_000);
