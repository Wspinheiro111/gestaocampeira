import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq } from "drizzle-orm";
import { inscricao_membros, inscricoes, julgamentos, modalidades, openDatabase, rodeios, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";

it("apresenta classificação sugerida conforme o corte da entidade e destaca conflitos", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-previa-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const rodeioId = "018f7f11-0000-7000-8000-000000000002";
  const canchaId = "018f7f11-0000-7000-8000-000000000004";
  let api: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    for (const tarefa of ["migrate", "seed"]) execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], {
      cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl },
    });
    const { client, db } = await openDatabase({ url: databaseUrl });
    let modalidadeId: string; let diretorId: string; let juizId: string; let tenantId: string; let inscricaoId: string;
    const regras = { modo_avaliacao: "ELIMINACAO_DIRETA", armadas_por_volta: 3, armadas_por_integrante: [1, 2], voltas_classificatorias: 1,
      forcas: [], eliminacao_direta: { min_armadas_por_volta_para_seguir: 1, volta_corte_recompra: 1 }, desempate: "MATA_MATA_MORTE_SUBITA",
      permite_acordo_racha: false, premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { 1: 10000 } } };
    try {
      const [modalidade] = await db.select().from(modalidades).where(eq(modalidades.nome, "Laço Dupla"));
      const [diretor] = await db.select().from(usuarios).where(eq(usuarios.role, "DIRETOR_CAMPEIRO"));
      const [juiz] = await db.select().from(usuarios).where(eq(usuarios.role, "JUIZ"));
      if (!modalidade || !diretor || !juiz) throw new Error("Fixtures ausentes.");
      modalidadeId = modalidade.id; diretorId = diretor.id; juizId = juiz.id; tenantId = modalidade.tenant_id;
      const [inscricao] = await db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidade.id)).orderBy(asc(inscricoes.id)).limit(1);
      if (!inscricao) throw new Error("Inscrição ausente.");
      inscricaoId = inscricao.id;
      await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(eq(inscricoes.id, inscricao.id));
      await db.update(modalidades).set({ intervalo_minimo_descanso: 0, modo_avaliacao: "ELIMINACAO_DIRETA", config_regras_json: JSON.stringify(regras) }).where(eq(modalidades.id, modalidade.id));
      await db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, rodeioId));
    } finally { client.close(); }
    api = await criarApi({ databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB" });
    const token = (sub: string) => api!.jwt.sign({ sub, tenant_id: tenantId, rodeio_id: rodeioId });
    const diretor = token(diretorId), juiz = token(juizId);
    const post = (url: string, credencial: string, payload: object) => api!.inject({ method: "POST", url: `/api/v1/${url}`, headers: { authorization: `Bearer ${credencial}` }, payload });
    const gerada = await post(`modalidades/${modalidadeId}/voltas/gerar-ordem`, diretor, { client_mutation_id: v7(), cancha_id: canchaId, device_id: "diretor" });
    const { volta_id } = z.object({ volta_id: z.string() }).parse(gerada.json());
    expect((await post(`canchas/${canchaId}/chamar-proximo`, diretor, { client_mutation_id: v7(), device_id: "diretor" })).statusCode).toBe(200);
    const previa = (credencial = diretor) => api!.inject({ method: "GET", url: `/api/v1/canchas/${canchaId}/voltas/${volta_id}/previa-homologacao`, headers: { authorization: `Bearer ${credencial}` } });
    expect((await previa(juiz)).statusCode).toBe(403);
    const primeiraPrevia = (await previa()).json();
    expect(primeiraPrevia).toMatchObject({ pronta_para_conferencia: false, resultados: [{ classificacao_sugerida: "AGUARDANDO" }], versao: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((await previa()).json().versao).toBe(primeiraPrevia.versao);
    const { client: consulta, db: banco } = await openDatabase({ url: databaseUrl });
    try {
      const membros = await banco.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricaoId)).orderBy(asc(inscricao_membros.ordem_na_equipe));
      const [primeiro, segundo] = membros;
      if (!primeiro || !segundo) throw new Error("Equipe incompleta.");
      const julgar = (competidor_id: string, numero_tentativa: number, resultado_binario: string) => post(`canchas/${canchaId}/julgamentos`, juiz, { client_mutation_id: v7(), volta_id, inscricao_id: inscricaoId, competidor_id, numero_tentativa, resultado_binario, device_id: "tablet", occurred_at: new Date().toISOString() });
      expect((await julgar(primeiro.competidor_id, 1, "POSITIVA")).statusCode).toBe(201);
      expect((await julgar(segundo.competidor_id, 1, "NEGATIVA")).statusCode).toBe(201);
      expect((await julgar(segundo.competidor_id, 2, "NEGATIVA")).statusCode).toBe(201);
      expect((await previa()).json()).toMatchObject({ pronta_para_conferencia: true, resultados: [{ positivas: 1, classificacao_sugerida: "CLASSIFICA" }] });
      const versaoAntesDoCorte = z.object({ versao: z.string() }).parse((await previa()).json()).versao;
      await banco.update(modalidades).set({ config_regras_json: JSON.stringify({ ...regras, eliminacao_direta: { ...regras.eliminacao_direta, min_armadas_por_volta_para_seguir: 2 } }) }).where(eq(modalidades.id, modalidadeId));
      expect((await previa()).json()).toMatchObject({ pronta_para_conferencia: true, resultados: [{ positivas: 1, classificacao_sugerida: "NAO_CLASSIFICA" }] });
      expect((await previa()).json().versao).not.toBe(versaoAntesDoCorte);
      expect((await banco.select().from(inscricoes).where(eq(inscricoes.id, inscricaoId)))[0]?.eliminado).toBe(0);
      const regrasForca = { modo_avaliacao: "ACUMULATIVO_FORCAS", armadas_por_volta: 3, armadas_por_integrante: [1, 2], voltas_classificatorias: 1,
        forcas: [{ nome: "A", min_armadas: 1, max_armadas: 1 }], desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: false, premiacao: regras.premiacao };
      await banco.update(modalidades).set({ modo_avaliacao: "ACUMULATIVO_FORCAS", config_regras_json: JSON.stringify(regrasForca) }).where(eq(modalidades.id, modalidadeId));
      expect((await previa()).json()).toMatchObject({ resultados: [{ positivas: 1, classificacao_sugerida: "PONTUA", forca_sugerida: "A" }] });
      expect((await banco.select().from(inscricoes).where(eq(inscricoes.id, inscricaoId)))[0]?.forca_atribuida).toBeNull();
      await banco.update(modalidades).set({ modo_avaliacao: "ELIMINACAO_DIRETA", config_regras_json: JSON.stringify({ ...regras, eliminacao_direta: { ...regras.eliminacao_direta, min_armadas_por_volta_para_seguir: 2 } }) }).where(eq(modalidades.id, modalidadeId));
      expect((await julgar(segundo.competidor_id, 2, "POSITIVA")).statusCode).toBe(201);
      expect((await previa()).json()).toMatchObject({ pronta_para_conferencia: false, resultados: [{ positivas: 1, conflitos_pendentes: 1 }] });
      expect(await banco.select().from(julgamentos).where(eq(julgamentos.volta_id, volta_id))).toHaveLength(4);
    } finally { consulta.close(); }
  } finally { await api?.close(); await rm(pasta, { recursive: true, force: true }); }
}, 30_000);
