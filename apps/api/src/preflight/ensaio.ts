import { randomBytes, randomInt } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hash } from "bcryptjs";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/libsql/migrator";
import type { FastifyInstance } from "fastify";
import { strFromU8, unzipSync } from "fflate";
import { PDFDocument } from "pdf-lib";
import { v7 } from "uuid";
import { z } from "zod";
import { audit_logs, canchas, competidores, homologacao_pin, inscricao_membros, inscricoes, julgamentos, local_event_store, modalidades, openDatabase, ordem_chamada, rodeios, tenants, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { conferirToken } from "../sync/snapshot.js";

// Confere um retrato conhecido do ensaio; não equivale ao teste do download no navegador.
export async function conferirContingenciaEnsaio(bytes: Uint8Array, identificacao?: string): Promise<void> {
  const arquivos = unzipSync(bytes);
  const pdf = arquivos["contingencia.pdf"], csv = arquivos["contingencia.csv"];
  if (!pdf || !csv || Object.keys(arquivos).length !== 2 || (await PDFDocument.load(pdf)).getPageCount() < 1) throw new Error("Arquivos de contingência do ensaio inválidos.");
  const linhasCsv = strFromU8(csv).split("\r\n").filter(Boolean);
  if (linhasCsv.length !== 6 || linhasCsv.slice(1).some((linha) => !linha.includes('"ENSAIO-1"'))
    || (identificacao !== undefined && linhasCsv.slice(1).some((linha) => !linha.includes(`"${identificacao}"`)))
    || linhasCsv.filter((linha) => linha.includes('"Positiva"')).length !== 3
    || linhasCsv.filter((linha) => linha.includes('"Negativa"')).length !== 2) throw new Error("O CSV não corresponde às armadas do ensaio.");
}

// Usa uma instância isolada da API e as migrations reais. Não copia dados operacionais. Devolve o ZIP exportado com a volta em andamento.
export async function executarEnsaio(diretorio: string, identificacao = "Rodeio de ensaio isolado"): Promise<Uint8Array> {
  const pasta = await mkdtemp(join(diretorio, ".gestaocampeira-ensaio-"));
  try {
    const databaseUrl = pathToFileURL(join(pasta, "ensaio.db")).href;
    const { client, db } = await openDatabase({ url: databaseUrl });
    const tenant = v7(), rodeio = v7(), cancha = v7(), modalidade = v7(), diretor = v7(), juiz = v7(), competidor = v7(), inscricao = v7();
    const agora = new Date().toISOString(), dia = agora.slice(0, 10);
    const pin = String(randomInt(0, 1_000_000)).padStart(6, "0");
    try {
      await migrate(db, { migrationsFolder: fileURLToPath(new URL("../../../../packages/db/drizzle/", import.meta.url)) });
      await db.transaction(async (tx) => {
        await tx.insert(tenants).values({ id: tenant, nome_entidade: "Entidade de ensaio", slug: `ensaio-${tenant}`, cidade: "Ensaio", uf: "RS", created_at: agora, updated_at: agora });
        await tx.insert(usuarios).values([{ id: diretor, tenant_id: tenant, nome: "Direção de ensaio", role: "DIRETOR_CAMPEIRO", pin_cancha_hash: await hash(pin, 12), created_at: agora }, { id: juiz, tenant_id: tenant, nome: "Jurado de ensaio", role: "JUIZ", created_at: agora }]);
        await tx.insert(rodeios).values({ id: rodeio, tenant_id: tenant, nome: identificacao, slug: `ensaio-${rodeio}`, local_parque: "Ensaio", cidade: "Ensaio", uf: "RS", data_inicio: dia, data_fim: dia, status: "EM_ANDAMENTO", created_at: agora, updated_at: agora });
        await tx.insert(canchas).values({ id: cancha, tenant_id: tenant, rodeio_id: rodeio, nome: "Cancha de ensaio", codigo: "E1", created_at: agora });
        await tx.insert(modalidades).values({ id: modalidade, tenant_id: tenant, rodeio_id: rodeio, cancha_padrao_id: cancha, nome: "Laço de ensaio", tipo_motor: "TIRO_DE_LACO", tamanho_equipe: 1, intervalo_minimo_descanso: 0, config_regras_json: JSON.stringify({ modo_avaliacao: "ACUMULATIVO_FORCAS", armadas_por_volta: 5, voltas_classificatorias: 2, forcas: [{ nome: "A", min_armadas: 0, max_armadas: 10 }], desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: false, premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { "1": 1 } } }), created_at: agora, updated_at: agora });
        await tx.insert(competidores).values({ id: competidor, cpf: "00000000000", nome: "Competidor de ensaio", created_at: agora, updated_at: agora });
        await tx.insert(inscricoes).values({ id: inscricao, client_mutation_id: v7(), tenant_id: tenant, rodeio_id: rodeio, modalidade_id: modalidade, codigo_formacao: "ENSAIO-1", status_pagamento: "PAGO", valor_devido_centavos: 0, created_at: agora, updated_at: agora });
        await tx.insert(inscricao_membros).values({ id: v7(), inscricao_id: inscricao, competidor_id: competidor, ordem_na_equipe: 1 });
      });
      const { criarApi } = await import("../app.js");
      const api = await criarApi({ databaseUrl, jwtSecret: randomBytes(32).toString("hex"), webOrigin: "http://localhost:3000", servico: "HUB" });
      try {
        const tokenDiretor = api.jwt.sign({ sub: diretor, tenant_id: tenant, rodeio_id: rodeio });
        const tokenJuiz = api.jwt.sign({ sub: juiz, tenant_id: tenant, rodeio_id: rodeio });
        const post = async (url: string, token: string, payload: object, status: number) => {
          const resposta = await api.inject({ method: "POST", url: `/api/v1/${url}`, headers: { authorization: `Bearer ${token}` }, payload });
          if (resposta.statusCode !== status) throw new Error(`Etapa de ensaio recusada: ${resposta.statusCode}.`);
          return resposta.json();
        };
        const sorteio = z.object({ volta_id: uuidV7Schema, quantidade: z.literal(1) }).parse(await post(`modalidades/${modalidade}/voltas/gerar-ordem`, tokenDiretor, { client_mutation_id: v7(), cancha_id: cancha, device_id: "ensaio" }, 201));
        const chamada = z.object({ inscricao_id: uuidV7Schema }).parse(await post(`canchas/${cancha}/chamar-proximo`, tokenDiretor, { client_mutation_id: v7(), device_id: "ensaio" }, 200));
        if (chamada.inscricao_id !== inscricao) throw new Error("Inscrição de ensaio divergente.");
        for (let tentativa = 1; tentativa <= 5; tentativa++) await post(`canchas/${cancha}/julgamentos`, tokenJuiz, { client_mutation_id: v7(), volta_id: sorteio.volta_id, inscricao_id: inscricao, competidor_id: competidor, numero_tentativa: tentativa, resultado_binario: tentativa % 2 ? "POSITIVA" : "NEGATIVA", device_id: "ensaio", occurred_at: new Date().toISOString() }, 201);
        const exportacao = await api.inject({ method: "GET", url: `/api/v1/canchas/${cancha}/contingencia/export?formato=zip`, headers: { authorization: `Bearer ${tokenDiretor}` } });
        if (exportacao.statusCode !== 200 || !exportacao.headers["content-type"]?.startsWith("application/zip")) throw new Error("Exportação de contingência do ensaio indisponível.");
        await conferirContingenciaEnsaio(exportacao.rawPayload, identificacao);
        const resposta = await api.inject({ method: "GET", url: `/api/v1/canchas/${cancha}/voltas/${sorteio.volta_id}/previa-homologacao`, headers: { authorization: `Bearer ${tokenDiretor}` } });
        if (resposta.statusCode !== 200) throw new Error("Prévia do ensaio indisponível.");
        const previa = z.object({ pronta_para_conferencia: z.literal(true), versao: z.string(), resultados: z.array(z.object({ inscricao_id: z.literal(inscricao), positivas: z.literal(3), concluida: z.literal(true) })).length(1) }).parse(resposta.json());
        await post(`canchas/${cancha}/voltas/${sorteio.volta_id}/homologar`, tokenDiretor, { client_mutation_id: v7(), device_id: "ensaio", pin, motivo: "Fechamento de ensaio isolado", versao_previa: previa.versao }, 200);
        const [volta] = await db.select().from(voltas_baterias).where(eq(voltas_baterias.id, sorteio.volta_id));
        const registros = await db.select().from(julgamentos).where(eq(julgamentos.volta_id, sorteio.volta_id));
        const [fila] = await db.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, sorteio.volta_id));
        const evidencias = await db.select().from(homologacao_pin).where(eq(homologacao_pin.volta_id, sorteio.volta_id));
        const auditorias = await db.select().from(audit_logs).where(eq(audit_logs.registro_id, sorteio.volta_id));
        const eventos = await db.select().from(local_event_store).where(eq(local_event_store.rodeio_id, rodeio));
        if (volta?.status !== "HOMOLOGADA" || registros.length !== 5 || fila?.status !== "CONCLUIDO"
          || evidencias.length !== 1 || auditorias.filter(({ acao }) => acao === "HOMOLOGAR_VOLTA").length !== 1 || eventos.filter((item) => item.event_type === "JULGAMENTO_REGISTRADO").length !== 5
          || eventos.filter((item) => item.event_type === "VOLTA_HOMOLOGADA_PIN").length !== 1) throw new Error("Fechamento de ensaio inconsistente.");
        return exportacao.rawPayload;
      } finally { await api.close(); }
    } finally { client.close(); }
  } finally { await rm(pasta, { recursive: true, force: true }); }
}

export function registrarEnsaio(api: FastifyInstance, diretorio: string, token?: string, deviceId?: string): void {
  api.post("/api/v1/preflight/ensaio-cinco-armadas", { config: { rateLimit: { max: 3, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!token || !deviceId) return reply.code(503).send({ erro: "Identidade e credencial do Hub não configuradas." });
    if (!conferirToken(request.headers.authorization, token)) return reply.code(401).send({ erro: "Credencial de serviço inválida." });
    const corpo = z.strictObject({ client_mutation_id: uuidV7Schema }).safeParse(request.body);
    if (!corpo.success) return reply.code(422).send({ erro: "Confira os dados do ensaio." });
    try {
      await executarEnsaio(diretorio);
      return reply.header("cache-control", "no-store").send({ client_mutation_id: corpo.data.client_mutation_id, hub_device_id: deviceId, armadas: 5, volta_homologada: true, dados_de_ensaio_removidos: true, aprova_preflight: false });
    } catch {
      request.log.error({ id: request.id }, "Ensaio isolado não concluído");
      return reply.code(503).send({ erro: "Não foi possível concluir o ensaio isolado." });
    }
  });
}
