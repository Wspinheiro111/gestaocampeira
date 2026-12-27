import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { cobrancas_online, hub_authorities, inscricoes, openDatabase, rodeios, transacoes_financeiras, webhooks_gateway } from "@gestao-campeira/db";
import type { Pagamentos } from "../adapters/index.js";
import { AssinaturaInvalida, AvisoIlegivel } from "../adapters/pagamento.js";
import type { AvisoPagamento } from "../adapters/pagamento.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import type { Transacao } from "../inscricoes/equipe.js";
import { anotarEntrada } from "../sync/entradas.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Situacao = "APLICADO" | "AGUARDANDO_HUB" | "IGNORADO" | "CONFERIR" | "DESCONHECIDO";
type Conclusao = { situacao: Situacao; detalhe: string };
const ESTADO: Readonly<Record<string, string>> = { PENDENTE: "ainda não paga", PAGO: "já paga", CANCELADO: "cancelada", ESTORNADO: "estornada", CONVERTIDO_CREDITO: "convertida em crédito" };
const estado = (status: string) => ESTADO[status] ?? "em outra situação";

async function localizarTransacao(tx: Transacao, provider: string, aviso: AvisoPagamento) {
  const consulta = (filtro: ReturnType<typeof eq>) => tx.select({ transacao: transacoes_financeiras, cobranca: cobrancas_online, rodeio: rodeios.status, autoridade: hub_authorities.device_id })
    .from(transacoes_financeiras).innerJoin(cobrancas_online, eq(cobrancas_online.transacao_id, transacoes_financeiras.id)).innerJoin(rodeios, eq(rodeios.id, transacoes_financeiras.rodeio_id))
    .leftJoin(hub_authorities, eq(hub_authorities.rodeio_id, transacoes_financeiras.rodeio_id)).where(and(filtro, eq(cobrancas_online.provider, provider)));
  if (!aviso.gateway_payment_id) return undefined;
  const [porPagamento] = await consulta(eq(transacoes_financeiras.gateway_payment_id, aviso.gateway_payment_id));
  if (porPagamento || !aviso.referencia) return porPagamento;
  // O aviso pode chegar antes de a cobrança terminar de ser gravada; nesse caso vale a nossa referência.
  const [porReferencia] = await consulta(eq(transacoes_financeiras.id, aviso.referencia));
  return porReferencia;
}

type Localizada = NonNullable<Awaited<ReturnType<typeof localizarTransacao>>>;

/** Durante o rodeio só o Hub altera a inscrição; a nuvem registra o dinheiro e deixa a inclusão na prova para a secretaria. */
async function aplicarAviso(tx: Transacao, { transacao, cobranca, rodeio, autoridade }: Localizada, aviso: AvisoPagamento, recebidoEm: string): Promise<Conclusao> {
  if (!transacao.inscricao_id) throw new Error("Cobrança online sem inscrição.");
  const inscricaoId = transacao.inscricao_id;
  const daInscricao = eq(inscricoes.id, inscricaoId);
  const avisarHub = () => anotarEntrada(tx, { tenant_id: transacao.tenant_id, rodeio_id: transacao.rodeio_id, tipo: "PAGAMENTO", registro_id: inscricaoId, criado_em: recebidoEm });
  const encerrar = async () => { if (cobranca.status !== "ENCERRADA") await tx.update(cobrancas_online).set({ status: "ENCERRADA", reservada_ate: null, updated_at: recebidoEm }).where(eq(cobrancas_online.transacao_id, transacao.id)); };
  if (aviso.sentido === "INFORMATIVO") return { situacao: "IGNORADO", detalhe: "Aviso sem efeito na inscrição." };
  if (transacao.gateway_payment_id !== null && transacao.gateway_payment_id !== aviso.gateway_payment_id) return { situacao: "CONFERIR", detalhe: "O provedor tem outra cobrança para a mesma inscrição; confira se houve pagamento em dobro." };
  if (aviso.sentido === "CONFERIR") return { situacao: "CONFERIR", detalhe: "O provedor informou uma situação que exige conferência da tesouraria." };

  if (aviso.sentido === "PAGO") {
    if (transacao.status === "PAGO") return { situacao: "IGNORADO", detalhe: "Pagamento já registrado." };
    if (transacao.status !== "PENDENTE") return { situacao: "CONFERIR", detalhe: `Pagamento recebido para uma cobrança ${estado(transacao.status)}.` };
    if (aviso.valor_centavos !== transacao.valor_bruto_centavos) return { situacao: "CONFERIR", detalhe: "Valor recebido diferente do valor cobrado." };
    // O repasse da entidade é fixo; a diferença entre a taxa prevista e a real fica com a plataforma.
    const recebido = Math.max(0, Math.min(aviso.liquido_centavos ?? transacao.valor_bruto_centavos - transacao.taxa_gateway_centavos, transacao.valor_bruto_centavos));
    const entidade = Math.min(transacao.valor_liquido_ctg_centavos, recebido);
    await tx.update(transacoes_financeiras).set({ status: "PAGO", gateway_payment_id: aviso.gateway_payment_id, taxa_gateway_centavos: transacao.valor_bruto_centavos - recebido, taxa_plataforma_centavos: recebido - entidade, valor_liquido_ctg_centavos: entidade }).where(eq(transacoes_financeiras.id, transacao.id));
    await encerrar();
    await avisarHub();
    // O fechamento financeiro lista o valor como devolução devida até o estorno chegar.
    if (rodeio !== "INSCRICOES_ABERTAS" && rodeio !== "EM_ANDAMENTO") return { situacao: "APLICADO", detalhe: "Pagamento recebido depois do encerramento do rodeio; a inscrição não entra na prova." };
    if (autoridade) return { situacao: "AGUARDANDO_HUB", detalhe: "Pagamento recebido com o rodeio em andamento; a secretaria decide a inclusão na prova." };
    await tx.update(inscricoes).set({ status_pagamento: "PAGO", valor_pago_centavos: sql`${inscricoes.valor_devido_centavos}`, updated_at: recebidoEm }).where(and(daInscricao, eq(inscricoes.status_pagamento, "PENDENTE")));
    return { situacao: "APLICADO", detalhe: "Inscrição paga." };
  }

  if (aviso.sentido === "ESTORNADO") {
    if (transacao.status === "ESTORNADO") return { situacao: "IGNORADO", detalhe: "Estorno já registrado." };
    if (transacao.status !== "PAGO") return { situacao: "CONFERIR", detalhe: `Estorno informado para uma cobrança ${estado(transacao.status)}.` };
    if (aviso.valor_centavos !== transacao.valor_bruto_centavos) return { situacao: "CONFERIR", detalhe: "Valor estornado diferente do valor cobrado." };
    await tx.insert(transacoes_financeiras).values({
      id: v7(), client_mutation_id: v7(), tenant_id: transacao.tenant_id, rodeio_id: transacao.rodeio_id, inscricao_id: transacao.inscricao_id, tipo: "ESTORNO", origem: "ONLINE", metodo: transacao.metodo,
      valor_bruto_centavos: transacao.valor_bruto_centavos, taxa_plataforma_centavos: transacao.taxa_plataforma_centavos, taxa_gateway_centavos: transacao.taxa_gateway_centavos, valor_liquido_ctg_centavos: transacao.valor_liquido_ctg_centavos,
      gateway_payment_id: `${transacao.gateway_payment_id}:estorno`, status: "PAGO", created_at: recebidoEm,
    });
    await tx.update(transacoes_financeiras).set({ status: "ESTORNADO" }).where(eq(transacoes_financeiras.id, transacao.id));
    await avisarHub();
    const [inscricao] = await tx.select({ status: inscricoes.status_pagamento }).from(inscricoes).where(daInscricao);
    // O crédito já pode ter sido usado: a inscrição fica como está e a tesouraria acerta com quem recebeu o dinheiro de volta.
    if (inscricao?.status === "CONVERTIDO_CREDITO") return { situacao: "CONFERIR", detalhe: "Estorno de uma inscrição já convertida em crédito; confira se os integrantes usaram o crédito." };
    if (rodeio !== "INSCRICOES_ABERTAS" && rodeio !== "EM_ANDAMENTO") return { situacao: "APLICADO", detalhe: inscricao?.status === "PAGO"
      ? "Estorno de uma equipe que competiu, recebido depois do encerramento do rodeio." : "Devolução do pagamento registrada." };
    if (autoridade) return { situacao: "AGUARDANDO_HUB", detalhe: "Estorno com o rodeio em andamento; a comissão decide a situação da equipe." };
    await tx.update(inscricoes).set({ status_pagamento: "ESTORNADO", valor_pago_centavos: 0, updated_at: recebidoEm }).where(daInscricao);
    return { situacao: "APLICADO", detalhe: "Inscrição estornada." };
  }

  if (transacao.status === "CANCELADO") return { situacao: "IGNORADO", detalhe: "Cobrança já cancelada." };
  if (transacao.status !== "PENDENTE") return { situacao: "CONFERIR", detalhe: `Cancelamento informado para uma cobrança ${estado(transacao.status)}.` };
  await tx.update(transacoes_financeiras).set({ status: "CANCELADO", gateway_payment_id: aviso.gateway_payment_id }).where(eq(transacoes_financeiras.id, transacao.id));
  await encerrar();
  await avisarHub();
  if (autoridade) return { situacao: "AGUARDANDO_HUB", detalhe: "Cobrança cancelada com o rodeio em andamento." };
  await tx.update(inscricoes).set({ status_pagamento: "CANCELADO", updated_at: recebidoEm }).where(and(daInscricao, eq(inscricoes.status_pagamento, "PENDENTE")));
  return { situacao: "APLICADO", detalhe: "Cobrança cancelada." };
}

export function registrarWebhooks(api: FastifyInstance, banco: Banco, pagamentos: Pagamentos | undefined): void {
  void api.register(async (rotas) => {
    // A assinatura cobre os bytes recebidos; interpretar antes de conferir mudaria o conteúdo assinado.
    rotas.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, corpo, pronto) => { pronto(null, corpo); });
    rotas.post("/api/v1/financeiro/webhooks/:provider", { config: { rateLimit: { max: 600, timeWindow: "1 minute" } } }, async (request, reply) => {
      const params = z.object({ provider: z.enum(["sandbox", "asaas"]) }).safeParse(request.params);
      if (!params.success || !pagamentos || pagamentos.adapter.provider.toLowerCase() !== params.data.provider) return reply.code(404).send({ erro: "Provedor de pagamento não configurado." });
      if (!Buffer.isBuffer(request.body)) return reply.code(422).send({ erro: "Aviso de pagamento ilegível." });
      const { adapter } = pagamentos;
      let aviso: AvisoPagamento;
      try { aviso = adapter.lerAviso(request.headers, request.body); }
      catch (erro) {
        if (erro instanceof AssinaturaInvalida) return reply.code(401).send({ erro: "Aviso de pagamento sem assinatura válida." });
        if (erro instanceof AvisoIlegivel) { request.log.warn({ id: request.id }, "Aviso de pagamento ilegível"); return reply.code(422).send({ erro: "Aviso de pagamento ilegível." }); }
        throw erro;
      }
      try {
        const situacao = await repetirTransacao(() => banco.transaction(async (tx): Promise<Situacao | "REPETIDO"> => {
          const [anterior] = await tx.select({ id: webhooks_gateway.id }).from(webhooks_gateway).where(and(eq(webhooks_gateway.provider, adapter.provider), eq(webhooks_gateway.evento_id, aviso.evento_id)));
          if (anterior) return "REPETIDO";
          const recebido_em = new Date().toISOString();
          const localizada = await localizarTransacao(tx, adapter.provider, aviso);
          const conclusao: Conclusao = localizada ? await aplicarAviso(tx, localizada, aviso, recebido_em)
            : aviso.gateway_payment_id ? { situacao: "DESCONHECIDO", detalhe: "Cobrança não pertence a este sistema." } : { situacao: "IGNORADO", detalhe: "Aviso sem cobrança." };
          await tx.insert(webhooks_gateway).values({
            id: v7(), provider: adapter.provider, evento_id: aviso.evento_id, tipo: aviso.tipo, gateway_payment_id: aviso.gateway_payment_id, transacao_id: localizada?.transacao.id ?? null, tenant_id: localizada?.transacao.tenant_id ?? null,
            rodeio_id: localizada?.transacao.rodeio_id ?? null, valor_centavos: aviso.valor_centavos, liquido_centavos: aviso.liquido_centavos, ...conclusao, recebido_em,
          });
          return conclusao.situacao;
        }));
        if (situacao === "CONFERIR" || situacao === "DESCONHECIDO") request.log.warn({ id: request.id, situacao, tipo: aviso.tipo }, "Aviso de pagamento exige conferência");
        return reply.header("cache-control", "no-store").send({ recebido: true, situacao });
      } catch (erro) {
        if (erro instanceof BancoOcupado) return reply.header("retry-after", "2").code(503).send({ erro: "Banco ocupado; reenvie o aviso." });
        throw erro;
      }
    });
  });
}
