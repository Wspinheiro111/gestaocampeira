import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as aguardar } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq } from "drizzle-orm";
import { canchas, homologacao_pin, inscricao_membros, inscricoes, julgamentos, modalidades, openDatabase, ordem_chamada, rodeios, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { criarApi } from "../src/app.js";

it("sugere repetição, campeão ou continuação somente com julgamentos completos e sem conflito", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-previa-final-"));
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
      if (!modalidade || !diretor || !juiz) throw new Error("Fixtures ausentes.");
      const inscritas = await db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidade.id)).orderBy(asc(inscricoes.id)).limit(3);
      expect(inscritas).toHaveLength(3);
      const config = { modo_avaliacao: "ACUMULATIVO_FORCAS", armadas_por_volta: 1, voltas_classificatorias: 1, forcas: [{ nome: "A", min_armadas: 0, max_armadas: 1 }], desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: false, premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { 1: 10000 } } };
      await db.update(modalidades).set({ config_regras_json: JSON.stringify(config) }).where(eq(modalidades.id, modalidade.id));
      await db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, rodeioId));
      const voltaId = v7(), agora = new Date().toISOString();
      // Os registros abaixo são dados de uma rodada isolada de teste; as revisões usam a API real.
      await db.insert(voltas_baterias).values({ id: voltaId, tenant_id: modalidade.tenant_id, modalidade_id: modalidade.id, cancha_id: canchaId, numero_volta: 2, fase: "FORCA_FINAL", forca: "A", status: "EM_ANDAMENTO", created_at: agora });
      await db.update(canchas).set({ volta_ativa_id: voltaId }).where(eq(canchas.id, canchaId));
      const lancamentos: { id: string; inscricaoId: string; competidorId: string }[] = [];
      for (const [i, inscricao] of inscritas.entries()) {
        const [membro] = await db.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricao.id));
        if (!membro) throw new Error("Integrante ausente.");
        await db.insert(ordem_chamada).values({ id: v7(), volta_id: voltaId, inscricao_id: inscricao.id, posicao: i + 1, status: "CONCLUIDO", competidor_atual_id: membro.competidor_id });
        lancamentos.push({ id: v7(), inscricaoId: inscricao.id, competidorId: membro.competidor_id });
      }
      api = await criarApi({ databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB" });
      const token = api.jwt.sign({ sub: diretor.id, tenant_id: modalidade.tenant_id, rodeio_id: rodeioId });
      const previa = async () => (await api!.inject({ method: "GET", url: `/api/v1/canchas/${canchaId}/voltas/${voltaId}/previa-homologacao`, headers: { authorization: `Bearer ${token}` } })).json();
      expect(await previa()).toMatchObject({ pronta_para_conferencia: false, apuracao_final_sugerida: null });
      for (const item of lancamentos) await db.insert(julgamentos).values({ id: item.id, client_mutation_id: v7(), tenant_id: modalidade.tenant_id, rodeio_id: rodeioId, cancha_id: canchaId, volta_id: voltaId, inscricao_id: item.inscricaoId, competidor_id: item.competidorId, numero_tentativa: 1, resultado_binario: "NEGATIVA", juiz_id: juiz.id, device_id: "tablet", occurred_at: agora, created_at: agora });
      expect(await previa()).toMatchObject({ pronta_para_conferencia: true, apuracao_final_sugerida: { status: "REPETIR_RODADA_TODOS_ERRARAM", finalistas: inscritas.map((item) => item.id) } });
      const semAntecessora = await api.inject({ method: "POST", url: `/api/v1/canchas/${canchaId}/voltas/${voltaId}/homologar`, headers: { authorization: `Bearer ${token}` }, payload: { client_mutation_id: v7(), device_id: "diretor", pin: "222222", motivo: "Conferência da comissão", versao_previa: (await previa()).versao } });
      expect(semAntecessora.statusCode).toBe(409);
      expect(semAntecessora.json().erro).toContain("rodada anterior");
      const revisar = (id: string, mutation = v7()) => api!.inject({ method: "POST", url: `/api/v1/canchas/${canchaId}/julgamentos/${id}/revisar`, headers: { authorization: `Bearer ${token}` }, payload: { client_mutation_id: mutation, device_id: "diretor", pin: "222222", motivo: "Conferência da comissão", resultado_binario: "POSITIVA" } });
      const mutationRevisao = v7();
      const concorrentes = await Promise.all([revisar(lancamentos[0]!.id, mutationRevisao), revisar(lancamentos[0]!.id, mutationRevisao)]);
      const aceita = concorrentes.find((item) => item.statusCode === 200);
      const outra = concorrentes.find((item) => item !== aceita);
      if (!aceita || !outra) throw new Error("A revisão concorrente não retornou sucesso.");
      if (outra.statusCode === 503) { expect(outra.headers["retry-after"]).toBe("1"); await aguardar(1000); }
      else expect(outra.statusCode, outra.body).toBe(200);
      const repeticao = outra.statusCode === 503 ? await revisar(lancamentos[0]!.id, mutationRevisao) : outra;
      expect(repeticao.statusCode, repeticao.body).toBe(200);
      expect(repeticao.json()).toEqual(aceita.json());
      expect(await db.select().from(homologacao_pin).where(eq(homologacao_pin.client_mutation_id, mutationRevisao))).toHaveLength(1);
      expect(await previa()).toMatchObject({ apuracao_final_sugerida: { status: "CAMPEAO_DEFINIDO", finalistas: [inscritas[0]!.id] } });
      expect((await revisar(lancamentos[1]!.id)).statusCode).toBe(200);
      expect(await previa()).toMatchObject({ apuracao_final_sugerida: { status: "MATA_MATA_CONTINUA", finalistas: [inscritas[0]!.id, inscritas[1]!.id] } });
      expect((await db.select().from(voltas_baterias).where(eq(voltas_baterias.id, voltaId)))[0]?.status).toBe("EM_ANDAMENTO");
      for (const item of inscritas) expect((await db.select().from(inscricoes).where(eq(inscricoes.id, item.id)))[0]?.eliminado).toBe(0);
      await db.update(modalidades).set({ config_regras_json: JSON.stringify({ ...config, desempate: "REDUCAO_RAIA" }) }).where(eq(modalidades.id, modalidade.id));
      expect(await previa()).toMatchObject({ pronta_para_conferencia: true, apuracao_final_sugerida: null });
      await db.update(modalidades).set({ config_regras_json: JSON.stringify(config) }).where(eq(modalidades.id, modalidade.id));
      const ultimo = lancamentos[2]!;
      await db.insert(julgamentos).values({ id: v7(), client_mutation_id: v7(), tenant_id: modalidade.tenant_id, rodeio_id: rodeioId, cancha_id: canchaId, volta_id: voltaId, inscricao_id: ultimo.inscricaoId, competidor_id: ultimo.competidorId, numero_tentativa: 1, resultado_binario: "POSITIVA", is_superseded: 1, superseded_by: ultimo.id, conflict_review_required: 1, juiz_id: juiz.id, device_id: "tablet-2", occurred_at: agora, created_at: agora });
      expect(await previa()).toMatchObject({ pronta_para_conferencia: false, apuracao_final_sugerida: null });
    } finally { client.close(); }
  } finally { await api?.close(); await rm(pasta, { recursive: true, force: true }); }
}, 30_000);
