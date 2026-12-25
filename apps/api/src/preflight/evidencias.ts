import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { mutation_receipts, openDatabase, preflight_checklists, rodeios } from "@gestao-campeira/db";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { conferirToken } from "../sync/snapshot.js";
import { diagnosticarBanco } from "./banco.js";
import { executarEnsaio } from "./ensaio.js";
import { mesmoComputador } from "../sync/credenciais.js";
import type { CredenciaisHub } from "../sync/credenciais.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const pedidoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, rodeio_id: uuidV7Schema });
const conteudoSchema = pedidoSchema.extend({ versao: z.literal(1), device_id: uuidV7Schema, concluido_em: utcTimestampSchema });
export const evidenciaSchema = z.strictObject({ conteudo: conteudoSchema, assinatura: z.string().regex(/^[0-9a-f]{64}$/) });
const resultadoSchema = z.strictObject({ rodeio_id: uuidV7Schema, hub_device_id: uuidV7Schema, recebido_em: utcTimestampSchema, aprova_preflight: z.literal(false) });
const reciboSchema = resultadoSchema.extend({ evidencia: evidenciaSchema });
type Conteudo = z.infer<typeof conteudoSchema>;
type Evidencia = z.infer<typeof evidenciaSchema>;
const serializar = (c: Conteudo) => JSON.stringify(["gestao-campeira-preflight-tecnico-v1", c.versao, c.client_mutation_id, c.rodeio_id, c.device_id, c.concluido_em]);
const assinar = (c: Conteudo, segredo: string) => createHmac("sha256", segredo).update(serializar(c)).digest("hex");
export const hashEvidencia = (e: Evidencia) => createHash("sha256").update(JSON.stringify(["evidencia-preflight", serializar(e.conteudo), e.assinatura])).digest("hex");
export function verificarEvidencia(c: Conteudo, assinatura: string, segredo: string): boolean {
  return timingSafeEqual(Buffer.from(assinar(c, segredo), "hex"), Buffer.from(assinatura, "hex"));
}

// A credencial autentica o serviço Hub como emissor confiável; não comprova hardware físico.
export function registrarRecepcaoEvidencias(api: FastifyInstance, banco: Banco, credenciais: CredenciaisHub): void {
  api.get("/api/v1/preflight/evidencias-tecnicas/:id", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!credenciais.configurada) return reply.code(503).send({ erro: "Sincronização do Hub não configurada." });
    const emissor = await credenciais.porToken(request);
    if (!emissor) return reply.code(401).send({ erro: "Credencial de serviço inválida." });
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params);
    const query = z.strictObject({ rodeio_id: uuidV7Schema, device_id: uuidV7Schema }).safeParse(request.query);
    if (!params.success || !query.success) return reply.code(422).send({ erro: "Confira a consulta da evidência." });
    mesmoComputador(emissor, query.data.device_id);
    const [registro] = await banco.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, params.data.id));
    if (!registro) return reply.code(404).send({ erro: "Evidência ainda não recebida." });
    if (registro.tenant_id !== emissor.tenantId) return reply.code(409).send({ erro: "Identificador da solicitação já utilizado." });
    let recibo: z.infer<typeof reciboSchema>;
    try { recibo = reciboSchema.parse(JSON.parse(registro.result_json)); }
    catch { return reply.code(409).send({ erro: "Identificador da solicitação já utilizado." }); }
    if (registro.request_hash !== hashEvidencia(recibo.evidencia) || recibo.evidencia.conteudo.client_mutation_id !== params.data.id || recibo.rodeio_id !== query.data.rodeio_id
      || recibo.hub_device_id !== query.data.device_id || recibo.evidencia.conteudo.rodeio_id !== recibo.rodeio_id
      || recibo.evidencia.conteudo.device_id !== recibo.hub_device_id)
      return reply.code(409).send({ erro: "Identificador da solicitação já utilizado." });
    return reply.header("cache-control", "no-store").send({ rodeio_id: recibo.rodeio_id, hub_device_id: recibo.hub_device_id,
      recebido_em: recibo.recebido_em, aprova_preflight: false });
  });
  api.post("/api/v1/preflight/evidencias-tecnicas", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!credenciais.configurada) return reply.code(503).send({ erro: "Sincronização do Hub não configurada." });
    const emissor = await credenciais.porToken(request);
    if (!emissor) return reply.code(401).send({ erro: "Credencial de serviço inválida." });
    const prova = evidenciaSchema.safeParse(request.body);
    if (!prova.success) return reply.code(422).send({ erro: "Confira a evidência técnica." });
    const { conteudo, assinatura } = prova.data;
    mesmoComputador(emissor, conteudo.device_id);
    if (!verificarEvidencia(conteudo, assinatura, emissor.token)) return reply.code(403).send({ erro: "Assinatura da evidência inválida." });
    const hash = hashEvidencia(prova.data);
    try {
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, conteudo.client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== emissor.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          const anterior = reciboSchema.parse(JSON.parse(recibo.result_json));
          return { status: 200, dados: { rodeio_id: anterior.rodeio_id, hub_device_id: anterior.hub_device_id, recebido_em: anterior.recebido_em, aprova_preflight: anterior.aprova_preflight } } as const;
        }
        const instante = Date.now(), diferenca = instante - Date.parse(conteudo.concluido_em);
        if (diferenca < -60_000 || diferenca > 15 * 60_000) return { status: 409, erro: "A evidência expirou ou possui horário inválido." } as const;
        const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, conteudo.rodeio_id), eq(rodeios.tenant_id, emissor.tenantId)));
        if (!rodeio) return { status: 404, erro: "Rodeio não encontrado." } as const;
        if (!["RASCUNHO", "INSCRICOES_ABERTAS"].includes(rodeio.status)) return { status: 409, erro: "O rodeio não está em preparação." } as const;
        const [checklist] = await tx.select().from(preflight_checklists).where(and(eq(preflight_checklists.rodeio_id, rodeio.id), eq(preflight_checklists.tenant_id, emissor.tenantId)));
        if (checklist?.aprovado === 1) return { status: 409, erro: "O pré-voo já foi aprovado; preserve a evidência existente." } as const;
        let detalhes: Record<string, unknown> = {};
        if (checklist) {
          try { detalhes = z.record(z.string(), z.unknown()).parse(JSON.parse(checklist.detalhes_diagnostico_json)); }
          catch { return { status: 409, erro: "Os detalhes do pré-voo precisam de conferência." } as const; }
        }
        if (detalhes.provas_tecnicas !== undefined) {
          const anterior = z.object({ hub_device_id: uuidV7Schema, concluido_em: utcTimestampSchema }).safeParse(detalhes.provas_tecnicas);
          if (!anterior.success) return { status: 409, erro: "A evidência técnica anterior precisa de conferência." } as const;
          if (anterior.data.hub_device_id !== conteudo.device_id) return { status: 409, erro: "As provas já estão vinculadas a outro Hub." } as const;
          if (Date.parse(anterior.data.concluido_em) > Date.parse(conteudo.concluido_em)) return { status: 409, erro: "A evidência é anterior à prova já registrada." } as const;
        }
        const recebidoEm = new Date(instante).toISOString();
        const detalhesJson = JSON.stringify({ ...detalhes, provas_tecnicas: { versao: 1, hub_device_id: conteudo.device_id,
          concluido_em: conteudo.concluido_em, recebido_em: recebidoEm, banco_wal: true, ensaio_cinco_armadas: true,
          durabilidade_em_disco_verificada: false, client_mutation_id: conteudo.client_mutation_id, assinatura } });
        if (checklist) await tx.update(preflight_checklists).set({ check_banco_wal_ok: 1, check_ensaio_5_armadas_ok: 1, detalhes_diagnostico_json: detalhesJson, executado_em: recebidoEm }).where(and(eq(preflight_checklists.id, checklist.id), eq(preflight_checklists.tenant_id, emissor.tenantId)));
        else await tx.insert(preflight_checklists).values({ id: v7(), tenant_id: emissor.tenantId, rodeio_id: rodeio.id, check_banco_wal_ok: 1, check_ensaio_5_armadas_ok: 1, detalhes_diagnostico_json: detalhesJson, executado_em: recebidoEm, aprovado: 0 });
        const dados = { rodeio_id: rodeio.id, hub_device_id: conteudo.device_id, recebido_em: recebidoEm, aprova_preflight: false as const };
        await tx.insert(mutation_receipts).values({ client_mutation_id: conteudo.client_mutation_id, tenant_id: emissor.tenantId, request_hash: hash, result_json: JSON.stringify({ ...dados, evidencia: prova.data }), created_at: recebidoEm });
        return { status: 200, dados } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
      return reply.header("cache-control", "no-store").send(resultado.dados);
    } catch (erro) {
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      throw erro;
    }
  });
}

// A prova assinada é devolvida ao serviço chamador para reenvio idêntico se a rede falhar.
export function registrarGeracaoEvidencias(api: FastifyInstance, banco: Banco, diretorio: string, token?: string, deviceId?: string, cloudUrl?: string): void {
  api.post("/api/v1/preflight/coletar-e-enviar", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!token || !deviceId || !cloudUrl) return reply.code(503).send({ erro: "Comunicação com a nuvem não configurada." });
    if (!conferirToken(request.headers.authorization, token)) return reply.code(401).send({ erro: "Credencial de serviço inválida." });
    const pedido = pedidoSchema.safeParse(request.body);
    if (!pedido.success) return reply.code(422).send({ erro: "Confira o rodeio e a solicitação." });
    const consultar = async () => {
      const url = new URL(`/api/v1/preflight/evidencias-tecnicas/${pedido.data.client_mutation_id}`, cloudUrl);
      url.searchParams.set("rodeio_id", pedido.data.rodeio_id);
      url.searchParams.set("device_id", deviceId);
      const resposta = await fetch(url, { headers: { authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(15_000) });
      if (resposta.status === 404) return { estado: "AUSENTE" } as const;
      if (resposta.status === 409) return { estado: "CONFLITO" } as const;
      if (!resposta.ok) throw new Error("Não foi possível consultar a nuvem.");
      const dados = resultadoSchema.parse(await resposta.json());
      if (dados.rodeio_id !== pedido.data.rodeio_id || dados.hub_device_id !== deviceId) throw new Error("Recibo de outro escopo.");
      return { estado: "RECEBIDO", dados } as const;
    };
    try {
      const anterior = await consultar();
      if (anterior.estado === "CONFLITO") return reply.code(409).send({ erro: "Identificador da solicitação já utilizado." });
      if (anterior.estado === "RECEBIDO") return reply.header("cache-control", "no-store").send(anterior.dados);
      await diagnosticarBanco(banco, diretorio);
      await executarEnsaio(diretorio);
      const conteudo = conteudoSchema.parse({ ...pedido.data, versao: 1, device_id: deviceId, concluido_em: new Date().toISOString() });
      const prova = { conteudo, assinatura: assinar(conteudo, token) };
      const resposta = await fetch(new URL("/api/v1/preflight/evidencias-tecnicas", cloudUrl), {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(prova), redirect: "error", signal: AbortSignal.timeout(15_000),
      });
      if (resposta.status === 409) {
        // Duas coletas iguais podem terminar em instantes distintos; só aceite o recibo do mesmo escopo.
        const recuperado = await consultar();
        if (recuperado.estado === "RECEBIDO") return reply.header("cache-control", "no-store").send(recuperado.dados);
        return reply.code(409).send({ erro: "A nuvem recusou a evidência técnica." });
      }
      if (resposta.status === 404) return reply.code(404).send({ erro: "Rodeio não encontrado na entidade autorizada." });
      if (!resposta.ok) return reply.code(502).send({ erro: "A nuvem não confirmou as provas técnicas." });
      const dados = resultadoSchema.parse(await resposta.json());
      if (dados.rodeio_id !== pedido.data.rodeio_id || dados.hub_device_id !== deviceId) throw new Error("Recibo de outro escopo.");
      return reply.header("cache-control", "no-store").send(dados);
    } catch {
      request.log.error({ id: request.id }, "Coleta ou confirmação de evidência técnica não concluída");
      return reply.code(503).send({ erro: "Não foi possível concluir ou confirmar as provas; repita a mesma solicitação." });
    }
  });
  api.post("/api/v1/preflight/gerar-evidencias-tecnicas", { config: { rateLimit: { max: 3, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!token || !deviceId) return reply.code(503).send({ erro: "Identidade e credencial do Hub não configuradas." });
    if (!conferirToken(request.headers.authorization, token)) return reply.code(401).send({ erro: "Credencial de serviço inválida." });
    const pedido = pedidoSchema.safeParse(request.body);
    if (!pedido.success) return reply.code(422).send({ erro: "Confira o rodeio e a solicitação." });
    try {
      await diagnosticarBanco(banco, diretorio);
      await executarEnsaio(diretorio);
      const conteudo = conteudoSchema.parse({ ...pedido.data, versao: 1, device_id: deviceId, concluido_em: new Date().toISOString() });
      return reply.header("cache-control", "no-store").send({ conteudo, assinatura: assinar(conteudo, token) });
    } catch {
      request.log.error({ id: request.id }, "Coleta de evidência técnica não concluída");
      return reply.code(503).send({ erro: "Não foi possível concluir as provas técnicas." });
    }
  });
  // O chamador conserva a prova e pode reenviá-la integralmente após uma resposta perdida.
  api.post("/api/v1/preflight/enviar-evidencias-tecnicas", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!token || !deviceId || !cloudUrl) return reply.code(503).send({ erro: "Comunicação com a nuvem não configurada." });
    if (!conferirToken(request.headers.authorization, token)) return reply.code(401).send({ erro: "Credencial de serviço inválida." });
    const prova = evidenciaSchema.safeParse(request.body);
    if (!prova.success) return reply.code(422).send({ erro: "Confira a evidência técnica." });
    if (prova.data.conteudo.device_id !== deviceId || !verificarEvidencia(prova.data.conteudo, prova.data.assinatura, token)) return reply.code(403).send({ erro: "A evidência não pertence a este Hub." });
    try {
      const resposta = await fetch(new URL("/api/v1/preflight/evidencias-tecnicas", cloudUrl), {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(prova.data), redirect: "error", signal: AbortSignal.timeout(15_000),
      });
      if (resposta.status === 409) return reply.code(409).send({ erro: "A nuvem recusou a evidência técnica." });
      if (resposta.status === 404) return reply.code(404).send({ erro: "Rodeio não encontrado na entidade autorizada." });
      if (!resposta.ok) return reply.code(502).send({ erro: "A nuvem não confirmou a evidência; reenvie a mesma prova." });
      const resultado = resultadoSchema.safeParse(await resposta.json());
      if (!resultado.success || resultado.data.rodeio_id !== prova.data.conteudo.rodeio_id || resultado.data.hub_device_id !== deviceId)
        return reply.code(502).send({ erro: "Resposta inválida da nuvem; reenvie a mesma prova." });
      return reply.header("cache-control", "no-store").send(resultado.data);
    } catch {
      return reply.code(503).send({ erro: "Não foi possível confirmar a entrega; reenvie a mesma prova." });
    }
  });
}
