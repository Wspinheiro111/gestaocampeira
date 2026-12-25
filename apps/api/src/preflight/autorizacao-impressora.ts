import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { mutation_receipts, openDatabase, preflight_checklists, rodeios, tenants, usuarios } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { evidenciaSchema, hashEvidencia, verificarEvidencia } from "./evidencias.js";
import { provaImpressoraSchema, verificarProvaImpressora } from "./impressora.js";
import type { CredenciaisHub } from "../sync/credenciais.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const nome = z.string().trim().min(1).max(100).refine((v) => !/[\u0000-\u001f\u007f-\u009f]/u.test(v));
const pedidoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, ticket_id: uuidV7Schema, hub_device_id: uuidV7Schema });
const conteudoSchema = pedidoSchema.extend({ versao: z.literal(1), tenant_id: uuidV7Schema, rodeio_id: uuidV7Schema, usuario_id: uuidV7Schema,
  papel: z.enum(["PATRAO", "DIRETOR_CAMPEIRO", "SECRETARIA"]), entidade: nome, evento: nome, emitida_em: utcTimestampSchema, expira_em: utcTimestampSchema });
export const autorizacaoImpressoraSchema = z.strictObject({ conteudo: conteudoSchema, assinatura: z.string().regex(/^[0-9a-f]{64}$/) });
type Conteudo = z.infer<typeof conteudoSchema>;
const serializar = (c: Conteudo) => JSON.stringify(["gestao-campeira-preflight-impressora-operador-v1", c.versao, c.client_mutation_id, c.ticket_id, c.tenant_id, c.rodeio_id, c.usuario_id, c.papel, c.hub_device_id, c.entidade, c.evento, c.emitida_em, c.expira_em]);
const assinar = (c: Conteudo, chave: string) => createHmac("sha256", chave).update(serializar(c)).digest("hex");
export function validarAutorizacaoImpressora(entrada: unknown, chave: string, dispositivo: string): Conteudo | null {
  const entradaValida = autorizacaoImpressoraSchema.safeParse(entrada);
  if (!entradaValida.success) return null;
  const { conteudo, assinatura } = entradaValida.data;
  if (!timingSafeEqual(Buffer.from(assinar(conteudo, chave), "hex"), Buffer.from(assinatura, "hex")) || conteudo.hub_device_id !== dispositivo || conteudo.client_mutation_id === conteudo.ticket_id) return null;
  const agora = Date.now(), inicio = Date.parse(conteudo.emitida_em), fim = Date.parse(conteudo.expira_em);
  return inicio <= agora + 60_000 && fim > agora && fim > inicio && fim - inicio <= 5 * 60_000 ? conteudo : null;
}
export function registrarAutorizacaoImpressora(api: FastifyInstance, banco: Banco, credenciais: CredenciaisHub): void {
  api.post("/api/v1/rodeios/:id/preflight/autorizar-impressao", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params), pedido = pedidoSchema.safeParse(request.body);
    if (!params.success || !pedido.success || pedido.data.client_mutation_id === pedido.data.ticket_id) return reply.code(422).send({ erro: "Confira os dados da solicitação." });
    const sessao = await exigirSessao(banco, request, ["PATRAO", "DIRETOR_CAMPEIRO", "SECRETARIA"], params.data.id);
    const credencial = await credenciais.doComputador(sessao.tenantId, pedido.data.hub_device_id);
    if (!credencial) return reply.code(503).send({ erro: "Credencial de serviço do Hub não configurada." });
    const hash = createHash("sha256").update(JSON.stringify(["autorizar-impressao-v1", params.data.id, sessao.actorId, pedido.data.ticket_id, pedido.data.hub_device_id])).digest("hex");
    try {
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [ator] = await tx.select({ papel: usuarios.role }).from(usuarios).innerJoin(tenants, eq(tenants.id, usuarios.tenant_id))
          .where(and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1), eq(tenants.ativo, 1)));
        if (!ator || ator.papel !== sessao.papel || !["PATRAO", "DIRETOR_CAMPEIRO", "SECRETARIA"].includes(ator.papel)) return { status: 403, erro: "Perfil sem autorização para impressão." } as const;
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, pedido.data.client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          const anterior = autorizacaoImpressoraSchema.parse(JSON.parse(recibo.result_json));
          if (!validarAutorizacaoImpressora(anterior, credencial.token, pedido.data.hub_device_id)) return { status: 409, erro: "Autorização expirada; solicite outra." } as const;
          return { status: 200, dados: anterior } as const;
        }
        const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, params.data.id), eq(rodeios.tenant_id, sessao.tenantId)));
        const [entidade] = await tx.select().from(tenants).where(and(eq(tenants.id, sessao.tenantId), eq(tenants.ativo, 1)));
        if (!rodeio || !entidade) return { status: 404, erro: "Rodeio não encontrado." } as const;
        if (!["RASCUNHO", "INSCRICOES_ABERTAS"].includes(rodeio.status)) return { status: 409, erro: "O rodeio não está em preparação." } as const;
        const [lista] = await tx.select().from(preflight_checklists).where(and(eq(preflight_checklists.rodeio_id, rodeio.id), eq(preflight_checklists.tenant_id, sessao.tenantId)));
        if (!lista || lista.aprovado === 1 || lista.check_banco_wal_ok !== 1 || lista.check_ensaio_5_armadas_ok !== 1) return { status: 409, erro: "Execute as provas técnicas antes de testar a impressora." } as const;
        let tecnica: { hub_device_id: string; client_mutation_id: string; assinatura: string };
        try { tecnica = z.object({ provas_tecnicas: z.object({ hub_device_id: uuidV7Schema, client_mutation_id: uuidV7Schema, assinatura: z.string().regex(/^[0-9a-f]{64}$/) }) }).parse(JSON.parse(lista.detalhes_diagnostico_json)).provas_tecnicas; }
        catch { return { status: 409, erro: "A evidência técnica precisa de conferência." } as const; }
        const [registro] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, tecnica.client_mutation_id));
        let evidencia: z.infer<typeof evidenciaSchema>;
        try { if (!registro || registro.tenant_id !== sessao.tenantId) throw new Error(); evidencia = z.object({ evidencia: evidenciaSchema }).parse(JSON.parse(registro.result_json)).evidencia; }
        catch { return { status: 409, erro: "A evidência técnica precisa de conferência." } as const; }
        if (!registro || registro.request_hash !== hashEvidencia(evidencia) || evidencia.assinatura !== tecnica.assinatura || evidencia.conteudo.client_mutation_id !== tecnica.client_mutation_id || evidencia.conteudo.rodeio_id !== rodeio.id || evidencia.conteudo.device_id !== pedido.data.hub_device_id || tecnica.hub_device_id !== pedido.data.hub_device_id || !verificarEvidencia(evidencia.conteudo, evidencia.assinatura, credencial.token)) return { status: 409, erro: "As provas técnicas não pertencem a este Hub." } as const;
        const [ticketAnterior] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, pedido.data.ticket_id));
        if (ticketAnterior) {
          const anteriorSchema = z.object({ tipo: z.literal("PROVA_IMPRESSORA"), prova: provaImpressoraSchema });
          let anterior: z.infer<typeof anteriorSchema>;
          try { anterior = anteriorSchema.parse(JSON.parse(ticketAnterior.result_json)); }
          catch { return { status: 409, erro: "Identificador do ticket já utilizado." } as const; }
          const esperado = createHash("sha256").update(JSON.stringify(["prova-impressora-v1", anterior.prova])).digest("hex");
          if (ticketAnterior.tenant_id !== sessao.tenantId || ticketAnterior.request_hash !== esperado || anterior.prova.conteudo.client_mutation_id !== pedido.data.ticket_id || anterior.prova.conteudo.rodeio_id !== rodeio.id || anterior.prova.conteudo.device_id !== pedido.data.hub_device_id || !verificarProvaImpressora(anterior.prova, credencial.token)) return { status: 409, erro: "Identificador do ticket já utilizado." } as const;
        }
        const instante = Date.now();
        const validado = conteudoSchema.safeParse({ ...pedido.data, versao: 1, tenant_id: sessao.tenantId, rodeio_id: rodeio.id, usuario_id: sessao.actorId,
          papel: sessao.papel, entidade: entidade.nome_entidade, evento: rodeio.nome, emitida_em: new Date(instante).toISOString(), expira_em: new Date(instante + 5 * 60_000).toISOString() });
        if (!validado.success) return { status: 409, erro: "Nome do rodeio ou da entidade não pode ser impresso; confira o cadastro." } as const;
        const dados = { conteudo: validado.data, assinatura: assinar(validado.data, credencial.token) };
        await tx.insert(mutation_receipts).values({ client_mutation_id: pedido.data.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: validado.data.emitida_em });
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
export function registrarImpressaoOperador(api: FastifyInstance, token?: string, deviceId?: string): void {
  api.post("/api/v1/preflight/impressora/operador", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!token || !deviceId) return reply.code(503).send({ erro: "Hub não configurado." });
    const autorizacao = validarAutorizacaoImpressora(request.body, token, deviceId);
    if (!autorizacao) return reply.code(403).send({ erro: "Autorização inválida ou expirada." });
    const resultado = await api.inject({ method: "POST", url: "/api/v1/preflight/impressora/enviar", headers: { authorization: `Bearer ${token}` },
      payload: { client_mutation_id: autorizacao.ticket_id, rodeio_id: autorizacao.rodeio_id, entidade: autorizacao.entidade, evento: autorizacao.evento } });
    return reply.header("cache-control", "no-store").code(resultado.statusCode).type("application/json").send(resultado.body);
  });
}
