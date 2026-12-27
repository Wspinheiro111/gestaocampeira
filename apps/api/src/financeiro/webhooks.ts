import { type SQL, and, eq, inArray } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { situacaoDoPagamento } from "@gestao-campeira/engines";
import { cobrancas_online, hub_authorities, inscricoes, openDatabase, rodeios, transacoes_financeiras, webhooks_gateway } from "@gestao-campeira/db";
import type { Pagamentos } from "../adapters/index.js";
import type { AvisoConta } from "../adapters/contas.js";
import { AssinaturaInvalida, AvisoIlegivel } from "../adapters/pagamento.js";
import type { AvisoPagamento } from "../adapters/pagamento.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import type { Transacao } from "../inscricoes/equipe.js";
import { anotarEntrada } from "../sync/entradas.js";
import { aplicarAvisoConta, aplicarAvisoTeste, localizarTeste } from "./recebimento.js";
import type { Conclusao } from "./recebimento.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const ESTADO: Readonly<Record<string, string>> = { PENDENTE: "ainda não paga", PAGO: "já paga", CANCELADO: "cancelada", ESTORNADO: "estornada", CONVERTIDO_CREDITO: "convertida em crédito" };
const estado = (status: string) => ESTADO[status] ?? "em outra situação";

async function localizarTransacao(tx: Transacao, provider: string, aviso: AvisoPagamento) {
  const consulta = (filtro: SQL | undefined) => tx.select({ transacao: transacoes_financeiras, cobranca: cobrancas_online, rodeio: rodeios.status, autoridade: hub_authorities.device_id })
    .from(transacoes_financeiras).innerJoin(cobrancas_online, eq(cobrancas_online.transacao_id, transacoes_financeiras.id)).innerJoin(rodeios, eq(rodeios.id, transacoes_financeiras.rodeio_id))
    .leftJoin(hub_authorities, eq(hub_authorities.rodeio_id, transacoes_financeiras.rodeio_id)).where(and(filtro, eq(cobrancas_online.provider, provider)));
  if (!aviso.gateway_payment_id) return undefined;
  const [porPagamento] = await consulta(eq(transacoes_financeiras.gateway_payment_id, aviso.gateway_payment_id));
  if (porPagamento) return { ...porPagamento, parcelaIncerta: false };
  if (!aviso.referencia) return undefined;
  // O aviso pode chegar antes de a cobrança terminar de ser gravada; nesse caso vale a nossa referência.
  const [porReferencia] = await consulta(eq(transacoes_financeiras.id, aviso.referencia));
  if (porReferencia?.cobranca.forma !== "CARTAO_PARCELADO" || !porReferencia.transacao.inscricao_id) return porReferencia && { ...porReferencia, parcelaIncerta: false };
  // No cartão parcelado a referência é a do plano. Sem o número, supor a primeira parcela daria baixa na errada.
  const parcela = aviso.plano?.parcela;
  const [irma] = parcela ? await consulta(and(eq(transacoes_financeiras.inscricao_id, porReferencia.transacao.inscricao_id), eq(transacoes_financeiras.origem, "ONLINE"), eq(transacoes_financeiras.parcela_numero, parcela))) : [];
  return { ...(irma ?? porReferencia), parcelaIncerta: !irma };
}

type Localizada = NonNullable<Awaited<ReturnType<typeof localizarTransacao>>>;

/** Durante o rodeio só o Hub altera a inscrição; a nuvem registra o dinheiro e deixa a inclusão na prova para a secretaria. */
async function aplicarAviso(tx: Transacao, { transacao, cobranca, rodeio, autoridade, parcelaIncerta }: Localizada, aviso: AvisoPagamento, recebidoEm: string): Promise<Conclusao> {
  if (!transacao.inscricao_id) throw new Error("Cobrança online sem inscrição.");
  const inscricaoId = transacao.inscricao_id;
  const daInscricao = eq(inscricoes.id, inscricaoId);
  const avisarHub = () => anotarEntrada(tx, { tenant_id: transacao.tenant_id, rodeio_id: transacao.rodeio_id, tipo: "PAGAMENTO", registro_id: inscricaoId, criado_em: recebidoEm });
  const encerrar = async () => { if (cobranca.status !== "ENCERRADA") await tx.update(cobrancas_online).set({ status: "ENCERRADA", reservada_ate: null, updated_at: recebidoEm }).where(eq(cobrancas_online.transacao_id, transacao.id)); };
  // A inscrição pode ter várias partes: o que vale é a soma do que entrou, relida depois de cada mudança.
  const recontar = async () => {
    const [inscricao] = await tx.select({ devido: inscricoes.valor_devido_centavos }).from(inscricoes).where(daInscricao);
    if (!inscricao) throw new Error("Inscrição da cobrança ausente.");
    const partes = await tx.select().from(transacoes_financeiras).where(and(eq(transacoes_financeiras.inscricao_id, inscricaoId), eq(transacoes_financeiras.tipo, "INSCRICAO")));
    return { ...situacaoDoPagamento(inscricao.devido, partes), partes };
  };
  if (aviso.sentido === "INFORMATIVO") return { situacao: "IGNORADO", detalhe: "Aviso sem efeito na inscrição." };
  if (parcelaIncerta) return { situacao: "CONFERIR", detalhe: "O provedor não informou a qual parcela do cartão o aviso se refere." };
  if (transacao.gateway_payment_id !== null && transacao.gateway_payment_id !== aviso.gateway_payment_id) return { situacao: "CONFERIR", detalhe: "O provedor tem outra cobrança para a mesma inscrição; confira se houve pagamento em dobro." };
  if (aviso.sentido === "REPASSE") return { situacao: "CONFERIR", detalhe: "O provedor não depositou a parte da entidade como previsto; confira o repasse no painel dele." };
  if (aviso.sentido === "CONFERIR") return { situacao: "CONFERIR", detalhe: "O provedor informou uma situação que exige conferência da tesouraria." };

  if (aviso.sentido === "PAGO") {
    // O cartão é autorizado primeiro e só depois o provedor deposita: o segundo aviso diz que o dinheiro caiu.
    const disponivel_em = aviso.disponivel && transacao.metodo === "CARTAO_CREDITO" ? transacao.disponivel_em ?? recebidoEm : transacao.disponivel_em;
    if (transacao.status === "PAGO" && disponivel_em !== transacao.disponivel_em) {
      await tx.update(transacoes_financeiras).set({ disponivel_em }).where(eq(transacoes_financeiras.id, transacao.id));
      await avisarHub();
      return { situacao: "APLICADO", detalhe: "Dinheiro do cartão liberado pelo provedor." };
    }
    if (transacao.status === "PAGO") return { situacao: "IGNORADO", detalhe: "Pagamento já registrado." };
    if (transacao.status !== "PENDENTE") return { situacao: "CONFERIR", detalhe: `Pagamento recebido para uma cobrança ${estado(transacao.status)}.` };
    if (aviso.valor_centavos !== transacao.valor_bruto_centavos) return { situacao: "CONFERIR", detalhe: "Valor recebido diferente do valor cobrado." };
    // O repasse da entidade é fixo; a diferença entre a taxa prevista e a real fica com a plataforma.
    const recebido = Math.max(0, Math.min(aviso.liquido_centavos ?? transacao.valor_bruto_centavos - transacao.taxa_gateway_centavos, transacao.valor_bruto_centavos));
    const entidade = Math.min(transacao.valor_liquido_ctg_centavos, recebido);
    await tx.update(transacoes_financeiras).set({ status: "PAGO", gateway_payment_id: aviso.gateway_payment_id, taxa_gateway_centavos: transacao.valor_bruto_centavos - recebido, taxa_plataforma_centavos: recebido - entidade, valor_liquido_ctg_centavos: entidade, disponivel_em }).where(eq(transacoes_financeiras.id, transacao.id));
    await encerrar();
    await avisarHub();
    // O fechamento financeiro lista o valor como devolução devida até o estorno chegar.
    if (rodeio !== "INSCRICOES_ABERTAS" && rodeio !== "EM_ANDAMENTO") return { situacao: "APLICADO", detalhe: "Pagamento recebido depois do encerramento do rodeio; a inscrição não entra na prova." };
    if (autoridade) return { situacao: "AGUARDANDO_HUB", detalhe: "Pagamento recebido com o rodeio em andamento; a secretaria decide a inclusão na prova." };
    const { status, pagoCentavos, pagas, total } = await recontar();
    await tx.update(inscricoes).set({ status_pagamento: status, valor_pago_centavos: pagoCentavos, updated_at: recebidoEm }).where(and(daInscricao, inArray(inscricoes.status_pagamento, ["PENDENTE", "PARCIAL"])));
    return { situacao: "APLICADO", detalhe: status === "PAGO" ? "Inscrição paga." : `Parte paga: ${pagas} de ${total}.` };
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
    const { status, pagoCentavos } = await recontar();
    await tx.update(inscricoes).set({ status_pagamento: status === "PENDENTE" ? "ESTORNADO" : status, valor_pago_centavos: pagoCentavos, updated_at: recebidoEm }).where(daInscricao);
    return { situacao: "APLICADO", detalhe: status === "PENDENTE" ? "Inscrição estornada." : "Uma parte foi estornada; a inscrição voltou a ficar paga em parte." };
  }

  if (transacao.status === "CANCELADO") return { situacao: "IGNORADO", detalhe: "Cobrança já cancelada." };
  if (transacao.status !== "PENDENTE") return { situacao: "CONFERIR", detalhe: `Cancelamento informado para uma cobrança ${estado(transacao.status)}.` };
  await tx.update(transacoes_financeiras).set({ status: "CANCELADO", gateway_payment_id: aviso.gateway_payment_id }).where(eq(transacoes_financeiras.id, transacao.id));
  await encerrar();
  await avisarHub();
  if (autoridade) return { situacao: "AGUARDANDO_HUB", detalhe: "Cobrança cancelada com o rodeio em andamento." };
  // Uma parte cancelada não derruba as outras: a inscrição só cai quando nenhuma cobrança dela continua valendo.
  if ((await recontar()).partes.some(({ status }) => status !== "CANCELADO")) return { situacao: "APLICADO", detalhe: "Uma parte foi cancelada; as outras continuam valendo." };
  await tx.update(inscricoes).set({ status_pagamento: "CANCELADO", updated_at: recebidoEm }).where(and(daInscricao, eq(inscricoes.status_pagamento, "PENDENTE")));
  return { situacao: "APLICADO", detalhe: "Cobrança cancelada." };
}

type Resposta = { situacao: Conclusao["situacao"] | "REPETIDO"; tipo: string };

export function registrarWebhooks(api: FastifyInstance, banco: Banco, pagamentos: Pagamentos | undefined): void {
  void api.register(async (rotas) => {
    // A assinatura cobre os bytes recebidos; interpretar antes de conferir mudaria o conteúdo assinado.
    rotas.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, corpo, pronto) => { pronto(null, corpo); });
    const opcoes = { config: { rateLimit: { max: 600, timeWindow: "1 minute" } } };

    /** O provedor reenvia o que não teve resposta de sucesso: o mesmo evento não pode valer duas vezes. */
    const umaVez = (provider: string, evento_id: string, aplicar: (tx: Transacao, recebidoEm: string) => Promise<Conclusao["situacao"]>) => repetirTransacao(() => banco.transaction(async (tx): Promise<Resposta["situacao"]> => {
      const [anterior] = await tx.select({ id: webhooks_gateway.id }).from(webhooks_gateway).where(and(eq(webhooks_gateway.provider, provider), eq(webhooks_gateway.evento_id, evento_id)));
      return anterior ? "REPETIDO" : aplicar(tx, new Date().toISOString());
    }));
    async function responder(request: FastifyRequest, reply: FastifyReply, receber: (corpo: Buffer) => Promise<Resposta>) {
      if (!Buffer.isBuffer(request.body)) return reply.code(422).send({ erro: "Aviso de pagamento ilegível." });
      try {
        const { situacao, tipo } = await receber(request.body);
        if (situacao === "CONFERIR" || situacao === "DESCONHECIDO") request.log.warn({ id: request.id, situacao, tipo }, "Aviso de pagamento exige conferência");
        return reply.header("cache-control", "no-store").send({ recebido: true, situacao });
      } catch (erro) {
        if (erro instanceof AssinaturaInvalida) return reply.code(401).send({ erro: "Aviso de pagamento sem assinatura válida." });
        if (erro instanceof AvisoIlegivel) { request.log.warn({ id: request.id }, "Aviso de pagamento ilegível"); return reply.code(422).send({ erro: "Aviso de pagamento ilegível." }); }
        if (erro instanceof BancoOcupado) return reply.header("retry-after", "2").code(503).send({ erro: "Banco ocupado; reenvie o aviso." });
        throw erro;
      }
    }

    rotas.post("/api/v1/financeiro/webhooks/:provider", opcoes, async (request, reply) => {
      const params = z.object({ provider: z.enum(["sandbox", "asaas"]) }).safeParse(request.params);
      if (!params.success || !pagamentos || pagamentos.adapter.provider.toLowerCase() !== params.data.provider) return reply.code(404).send({ erro: "Provedor de pagamento não configurado." });
      const { adapter } = pagamentos;
      return responder(request, reply, async (corpo) => {
        const aviso: AvisoPagamento = adapter.lerAviso(request.headers, corpo);
        const situacao = await umaVez(adapter.provider, aviso.evento_id, async (tx, recebido_em) => {
          const localizada = await localizarTransacao(tx, adapter.provider, aviso);
          const teste = localizada ? undefined : await localizarTeste(tx, aviso);
          const conclusao: Conclusao = localizada ? await aplicarAviso(tx, localizada, aviso, recebido_em) : teste ? await aplicarAvisoTeste(tx, teste, aviso, recebido_em)
            : aviso.gateway_payment_id ? { situacao: "DESCONHECIDO", detalhe: "Cobrança não pertence a este sistema." } : { situacao: "IGNORADO", detalhe: "Aviso sem cobrança." };
          await tx.insert(webhooks_gateway).values({
            id: v7(), provider: adapter.provider, evento_id: aviso.evento_id, tipo: aviso.tipo, gateway_payment_id: aviso.gateway_payment_id, transacao_id: localizada?.transacao.id ?? null, tenant_id: localizada?.transacao.tenant_id ?? null,
            rodeio_id: localizada?.transacao.rodeio_id ?? null, conta_id: teste?.conta.id ?? null, valor_centavos: aviso.valor_centavos, liquido_centavos: aviso.liquido_centavos, ...conclusao, recebido_em,
          });
          return conclusao.situacao;
        });
        return { situacao, tipo: aviso.tipo };
      });
    });

    // Cada conta de CTG avisa no próprio endereço, com o próprio token. Aqui não passa cobrança.
    rotas.post("/api/v1/financeiro/webhooks/asaas/contas/:contaId", opcoes, async (request, reply) => {
      const params = z.strictObject({ contaId: uuidV7Schema }).safeParse(request.params);
      const contas = pagamentos?.contas;
      if (!params.success || !contas) return reply.code(404).send({ erro: "Conta de recebimento não encontrada." });
      const { contaId } = params.data;
      return responder(request, reply, async (corpo) => {
        const aviso: AvisoConta = contas.lerAviso(contaId, request.headers, corpo);
        const situacao = await umaVez("ASAAS", aviso.evento_id, async (tx, recebido_em) => {
          const conclusao = await aplicarAvisoConta(tx, contaId, aviso, recebido_em);
          await tx.insert(webhooks_gateway).values({ id: v7(), provider: "ASAAS", evento_id: aviso.evento_id, tipo: aviso.tipo, conta_id: conclusao.situacao === "DESCONHECIDO" ? null : contaId, ...conclusao, recebido_em });
          return conclusao.situacao;
        });
        return { situacao, tipo: aviso.tipo };
      });
    });
  });
}
