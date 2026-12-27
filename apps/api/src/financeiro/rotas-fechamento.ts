import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { conferirAvisoSchema, enviarErpSchema, resultadoConferenciaSchema, resultadoErpSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { FechamentoFinanceiro } from "@gestao-campeira/contracts";
import { audit_logs, mutation_receipts, openDatabase, webhooks_gateway } from "@gestao-campeira/db";
import { FalhaErp } from "../adapters/erp.js";
import type { ErpWebhookAdapter } from "../adapters/erp.js";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { ACAO_CONFERENCIA, ACAO_ERP, lerFechamento } from "./fechamento.js";
import { gerarCsvFechamento, gerarPdfFechamento } from "./fechamento-arquivos.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
const PAPEIS_FECHAMENTO = ["PATRAO", "TESOUREIRO"] as const;
const caminho = "/api/v1/relatorios/rodeios/:id/fechamento-financeiro";
const paramsSchema = z.strictObject({ id: uuidV7Schema });

export function registrarFechamento(api: FastifyInstance, banco: Banco, servico: "NUVEM" | "HUB", erp?: ErpWebhookAdapter): void {
  api.get(caminho, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    const query = z.strictObject({ formato: z.enum(["json", "csv", "pdf"]).default("json") }).safeParse(request.query);
    if (!params.success || !query.success) return reply.code(422).send({ erro: "Confira o rodeio e o formato do fechamento." });
    const sessao = await exigirSessao(banco, request, PAPEIS_FECHAMENTO, params.data.id);
    try {
      const { fechamento, lancamentos } = await repetirTransacao(() => banco.transaction((tx) => lerFechamento(tx, { tenant_id: sessao.tenantId, rodeio_id: params.data.id }, servico, erp)));
      const { formato } = query.data;
      reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff");
      if (formato === "json") return reply.send(fechamento);
      const bytes = formato === "csv" ? gerarCsvFechamento(lancamentos) : await gerarPdfFechamento(fechamento);
      return reply.header("content-disposition", `attachment; filename="fechamento-financeiro.${formato}"`).type(formato === "csv" ? "text/csv; charset=utf-8" : "application/pdf").send(Buffer.from(bytes));
    } catch (erro) {
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: erro.message });
      throw erro;
    }
  });
}

/** O que sai para o outro sistema: totais do rodeio, sem nome de competidor nem de operador. */
function montarEnvio({ turnos, erp: _erp, ...fechamento }: FechamentoFinanceiro, enviado_em: string) {
  return { tipo: "fechamento_financeiro", versao: 1, enviado_em, ...fechamento, turnos: turnos.map(({ operador: _operador, ...turno }) => turno) };
}

type Resultado<T> = { status: 200; dados: T } | { status: 404 | 409; erro: string };
/** Recibo da mesma solicitação, se já existir. Nulo quando ela ainda não foi concluída. */
async function lerRecibo<T>(tx: Transacao, { client_mutation_id, tenant_id, hash, schema }: { client_mutation_id: string; tenant_id: string; hash: string; schema: z.ZodType<T> }): Promise<Resultado<T> | null> {
  const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
  if (!recibo) return null;
  if (recibo.tenant_id !== tenant_id || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." };
  return { status: 200, dados: schema.parse(JSON.parse(recibo.result_json)) };
}
const responder = <T>(reply: FastifyReply, resultado: Resultado<T>) => reply.header("cache-control", "no-store").code(resultado.status).send(resultado.status === 200 ? resultado.dados : { erro: resultado.erro });
const resumir = (...partes: readonly unknown[]) => createHash("sha256").update(JSON.stringify(partes)).digest("hex");

/** Só na nuvem: os avisos do provedor chegam a ela, e o fechamento enviado para fora é o dela. */
export function registrarFechamentoNuvem(api: FastifyInstance, banco: Banco, erp?: ErpWebhookAdapter): void {
  const limite = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } };

  /**
   * Extensão da SPEC: baixa de um aviso que o sistema não consegue resolver sozinho, como contestação de cartão ou valor diferente.
   * O aviso continua gravado como chegou; a conferência fica na auditoria, com motivo, e não muda nenhum lançamento.
   */
  api.post(`${caminho}/avisos/:aviso_id/conferir`, async (request, reply) => {
    const params = paramsSchema.extend({ aviso_id: uuidV7Schema }).safeParse(request.params), corpo = conferirAvisoSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Escreva o que foi conferido, com pelo menos 10 letras." });
    const { id: rodeio_id, aviso_id } = params.data, { client_mutation_id, motivo } = corpo.data;
    const { tenantId: tenant_id, actorId } = await exigirSessao(banco, request, PAPEIS_FECHAMENTO, rodeio_id);
    const recibo = { client_mutation_id, tenant_id, hash: resumir("conferir-aviso", rodeio_id, aviso_id, actorId, motivo), schema: resultadoConferenciaSchema };
    try {
      const resultado = await repetirTransacao(() => banco.transaction(async (tx): Promise<Resultado<z.infer<typeof resultadoConferenciaSchema>>> => {
        const existente = await lerRecibo(tx, recibo);
        if (existente) return existente;
        const [aviso] = await tx.select({ situacao: webhooks_gateway.situacao, detalhe: webhooks_gateway.detalhe }).from(webhooks_gateway).where(and(eq(webhooks_gateway.id, aviso_id), eq(webhooks_gateway.tenant_id, tenant_id), eq(webhooks_gateway.rodeio_id, rodeio_id)));
        if (aviso?.situacao !== "CONFERIR") return { status: 404, erro: "Aviso não encontrado entre os que pedem conferência." };
        const [baixa] = await tx.select({ id: audit_logs.id }).from(audit_logs).where(and(eq(audit_logs.tenant_id, tenant_id), eq(audit_logs.registro_id, aviso_id), eq(audit_logs.acao, ACAO_CONFERENCIA)));
        if (baixa) return { status: 409, erro: "Este aviso já foi conferido." };
        const conferido_em = new Date().toISOString(), dados = { aviso_provedor_id: aviso_id, conferido_em };
        await tx.insert(audit_logs).values({ id: v7(), tenant_id, rodeio_id, entidade_alvo: "webhooks_gateway", registro_id: aviso_id, acao: ACAO_CONFERENCIA, usuario_id: actorId, motivo, valor_novo_json: JSON.stringify({ detalhe: aviso.detalhe }), created_at: conferido_em });
        await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id, request_hash: recibo.hash, result_json: JSON.stringify(dados), created_at: conferido_em });
        return { status: 200, dados };
      }));
      return responder(reply, resultado);
    } catch (erro) {
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: erro.message });
      throw erro;
    }
  });

  /**
   * Extensão da SPEC, que prevê o aviso ao ERP mas não diz quando ele sai. Aqui alguém manda, com o rodeio encerrado: o conteúdo é a prestação de contas da entidade.
   * O envio acontece antes do recibo. Se a resposta se perder, repetir reenvia com o mesmo identificador e o ERP descarta a cópia.
   */
  api.post(`${caminho}/enviar-erp`, limite, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params), corpo = enviarErpSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira os dados do envio." });
    const rodeio_id = params.data.id, { client_mutation_id } = corpo.data;
    const { tenantId: tenant_id, actorId } = await exigirSessao(banco, request, PAPEIS_FECHAMENTO, rodeio_id);
    const recibo = { client_mutation_id, tenant_id, hash: resumir("enviar-erp", rodeio_id, actorId), schema: resultadoErpSchema };
    try {
      const inicio = await repetirTransacao(() => banco.transaction(async (tx) => {
        const existente = await lerRecibo(tx, recibo);
        return existente ? { existente } : { existente, ...await lerFechamento(tx, { tenant_id, rodeio_id }, "NUVEM", erp) };
      }));
      if (inicio.existente) return responder(reply, inicio.existente);
      const { fechamento, webhook_erp_url } = inicio, { situacao } = fechamento;
      if (!erp || !fechamento.erp.configurado) return reply.code(409).send({ erro: "O envio ao ERP não está configurado para esta entidade." });
      if (situacao === "PARCIAL") return reply.code(409).send({ erro: "O fechamento só pode ser enviado ao ERP depois que o rodeio acabar." });
      const enviado_em = new Date().toISOString(), dados = { rodeio_id, situacao, enviado_em };
      await erp.enviar(webhook_erp_url, { id: client_mutation_id, enviado_em, conteudo: montarEnvio(fechamento, enviado_em) });
      const resultado = await repetirTransacao(() => banco.transaction(async (tx): Promise<Resultado<z.infer<typeof resultadoErpSchema>>> => {
        const repetido = await lerRecibo(tx, recibo);
        if (repetido) return repetido;
        await tx.insert(audit_logs).values({ id: v7(), tenant_id, rodeio_id, entidade_alvo: "rodeios", registro_id: rodeio_id, acao: ACAO_ERP, usuario_id: actorId, motivo: "Envio do fechamento financeiro ao ERP", created_at: enviado_em,
          valor_novo_json: JSON.stringify({ client_mutation_id, situacao, saldo: fechamento.saldo }) });
        await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id, request_hash: recibo.hash, result_json: JSON.stringify(dados), created_at: enviado_em });
        return { status: 200, dados };
      }));
      return responder(reply, resultado);
    } catch (erro) {
      if (erro instanceof FalhaErp) {
        request.log.warn({ id: request.id, motivo: erro.message }, "Fechamento não enviado ao ERP");
        return reply.code(502).send({ erro: `${erro.message} O fechamento não foi marcado como enviado.` });
      }
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: erro.message });
      throw erro;
    }
  });
}
