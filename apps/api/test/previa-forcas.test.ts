import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq } from "drizzle-orm";
import { audit_logs, canchas, homologacao_pin, inscricao_membros, inscricoes, julgamentos, modalidades, openDatabase, ordem_chamada, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { criarApi } from "../src/app.js";

it("sugere força apenas com histórico classificatório completo e sem conflito", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-forcas-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const rodeioId = "018f7f11-0000-7000-8000-000000000002";
  const canchaId = "018f7f11-0000-7000-8000-000000000004";
  let api: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    for (const tarefa of ["migrate", "seed"]) execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], {
      cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl },
    });
    const { client, db } = await openDatabase({ url: databaseUrl });
    const atualId = v7(); let diretorId: string; let tenantId: string; let anteriorId: string; let segundoId: string; let julgamentoId: string; let inscricaoId: string; let competidorId: string; let juizId: string;
    const agora = new Date().toISOString();
    try {
      const [modalidade] = await db.select().from(modalidades).where(eq(modalidades.nome, "Tiro de Laço Individual"));
      const [diretor] = await db.select().from(usuarios).where(eq(usuarios.role, "DIRETOR_CAMPEIRO"));
      const [juiz] = await db.select().from(usuarios).where(eq(usuarios.role, "JUIZ"));
      if (!modalidade || !diretor || !juiz) throw new Error("Fixtures ausentes.");
      tenantId = modalidade.tenant_id; diretorId = diretor.id; juizId = juiz.id;
      const [inscricao] = await db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidade.id)).orderBy(asc(inscricoes.id)).limit(1);
      if (!inscricao) throw new Error("Inscrição ausente.");
      inscricaoId = inscricao.id;
      const [membro] = await db.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricao.id));
      if (!membro) throw new Error("Integrante ausente.");
      competidorId = membro.competidor_id;
      const regras = { modo_avaliacao: "ACUMULATIVO_FORCAS", armadas_por_volta: 1, voltas_classificatorias: 3, forcas: [{ nome: "A", min_armadas: 2, max_armadas: 3 }], desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: false, premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { 1: 10000 } } };
      await db.update(modalidades).set({ config_regras_json: JSON.stringify(regras) }).where(eq(modalidades.id, modalidade.id));
      anteriorId = v7(); segundoId = v7(); julgamentoId = v7();
      for (const [id, numero, status] of [[anteriorId, 1, "HOMOLOGADA"], [segundoId, 2, "HOMOLOGADA"], [atualId, 3, "EM_ANDAMENTO"]] as const) {
        await db.insert(voltas_baterias).values({ id, tenant_id: tenantId, modalidade_id: modalidade.id, cancha_id: canchaId, numero_volta: numero, fase: "CLASSIFICATORIA", status, created_at: agora });
      }
      await db.update(canchas).set({ volta_ativa_id: atualId }).where(eq(canchas.id, canchaId));
      await db.insert(ordem_chamada).values({ id: v7(), volta_id: atualId, inscricao_id: inscricaoId, posicao: 1, status: "CONCLUIDO", competidor_atual_id: competidorId });
      for (const [id, volta, resultado] of [[julgamentoId, anteriorId, "POSITIVA"], [v7(), segundoId, "NEGATIVA"], [v7(), atualId, "POSITIVA"]] as const) {
        await db.insert(julgamentos).values({ id, client_mutation_id: v7(), tenant_id: tenantId, rodeio_id: rodeioId, cancha_id: canchaId, volta_id: volta, inscricao_id: inscricaoId, competidor_id: competidorId, numero_tentativa: 1, resultado_binario: resultado, juiz_id: juizId, device_id: "tablet", occurred_at: agora, created_at: agora });
      }
    } finally { client.close(); }
    api = await criarApi({ databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB" });
    const token = api.jwt.sign({ sub: diretorId, tenant_id: tenantId, rodeio_id: rodeioId });
    const previa = () => api!.inject({ method: "GET", url: `/api/v1/canchas/${canchaId}/voltas/${atualId}/previa-homologacao`, headers: { authorization: `Bearer ${token}` } });
    expect((await previa()).json()).toMatchObject({ pronta_para_conferencia: false, resultados: [{ forca_sugerida: null, historico_pendente: true }] });
    const { client: conflitoClient, db: banco } = await openDatabase({ url: databaseUrl });
    try {
      // Evidências de fixture exercitam a leitura; não representam uma assinatura real fora do teste.
      for (const voltaId of [anteriorId, segundoId]) {
        const auditId = v7();
        await banco.update(voltas_baterias).set({ homologada_por: diretorId, homologada_por_pin_em: agora }).where(eq(voltas_baterias.id, voltaId));
        await banco.insert(audit_logs).values({ id: auditId, tenant_id: tenantId, rodeio_id: rodeioId, entidade_alvo: "voltas_baterias", registro_id: voltaId, acao: "HOMOLOGAR_VOLTA", usuario_id: diretorId, pin_verificado: 1, motivo: "Conferência da comissão", created_at: agora });
        await banco.insert(homologacao_pin).values({ id: v7(), client_mutation_id: v7(), tenant_id: tenantId, rodeio_id: rodeioId, volta_id: voltaId, usuario_id: diretorId, audit_log_id: auditId, acao: "HOMOLOGAR_VOLTA", verificado_em: agora });
      }
      expect((await previa()).json()).toMatchObject({ pronta_para_conferencia: true, resultados: [{ forca_sugerida: "A", conflitos_pendentes: 0 }] });
      await banco.update(voltas_baterias).set({ status: "ENCERRADA" }).where(eq(voltas_baterias.id, segundoId));
      expect((await previa()).json()).toMatchObject({ pronta_para_conferencia: false, resultados: [{ forca_sugerida: null, historico_pendente: true }] });
      await banco.update(voltas_baterias).set({ status: "HOMOLOGADA" }).where(eq(voltas_baterias.id, segundoId));
      await banco.insert(julgamentos).values({ id: v7(), client_mutation_id: v7(), tenant_id: tenantId, rodeio_id: rodeioId, cancha_id: canchaId, volta_id: anteriorId, inscricao_id: inscricaoId, competidor_id: competidorId, numero_tentativa: 1, resultado_binario: "NEGATIVA", is_superseded: 1, superseded_by: julgamentoId, conflict_review_required: 1, juiz_id: juizId, device_id: "tablet-2", occurred_at: agora, created_at: agora });
      expect((await previa()).json()).toMatchObject({ pronta_para_conferencia: false, resultados: [{ forca_sugerida: null, conflitos_pendentes: 1 }] });
    } finally { conflitoClient.close(); }
  } finally { await api?.close(); await rm(pasta, { recursive: true, force: true }); }
}, 30_000);
