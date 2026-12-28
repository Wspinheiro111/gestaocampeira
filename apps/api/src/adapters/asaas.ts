import { timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { z } from "zod";
import type { ChamarAsaas } from "./asaas-chamada.js";
import { AssinaturaInvalida, AvisoIlegivel, CobrancaInexistente, FalhaProvedor } from "./pagamento.js";
import type { PaymentGatewayAdapter, Repasse, SentidoAviso } from "./pagamento.js";

// Documentação oficial: docs.asaas.com (cobranças via Pix, split, webhook para cobranças e estornos).
const SENTIDOS: Readonly<Record<string, SentidoAviso>> = {
  PAYMENT_CONFIRMED: "PAGO", PAYMENT_RECEIVED: "PAGO",
  PAYMENT_REFUNDED: "ESTORNADO", PAYMENT_DELETED: "CANCELADO",
  PAYMENT_PARTIALLY_REFUNDED: "CONFERIR", PAYMENT_CHARGEBACK_REQUESTED: "CONFERIR", PAYMENT_CHARGEBACK_DISPUTE: "CONFERIR",
  PAYMENT_AWAITING_CHARGEBACK_REVERSAL: "CONFERIR", PAYMENT_RECEIVED_IN_CASH_UNDONE: "CONFERIR", PAYMENT_RESTORED: "CONFERIR",
  PAYMENT_SPLIT_CANCELLED: "REPASSE", PAYMENT_SPLIT_DIVERGENCE_BLOCK: "REPASSE", PAYMENT_SPLIT_DIVERGENCE_BLOCK_FINISHED: "REPASSE",
};
const REPASSES: Readonly<Record<string, Repasse["situacao"]>> = { DONE: "FEITO", CANCELLED: "RECUSADO", REFUSED: "RECUSADO" };
const idSchema = z.string().trim().min(1).max(200);
// O Asaas acrescenta atributos sem aviso: lemos só o que usamos e ignoramos o restante.
const clienteSchema = z.object({ id: idSchema });
const cobrancaSchema = z.object({ id: idSchema, deleted: z.boolean().optional(), invoiceUrl: z.url().nullish(), billingType: z.string().optional(), installment: z.string().nullish(), installmentNumber: z.number().int().nullish(), value: z.number().finite().optional() });
const listaSchema = z.object({ data: z.array(cobrancaSchema) });
const pixSchema = z.object({ payload: z.string().trim().min(20).max(2_000) });
const splitSchema = z.object({ id: z.string().nullish(), walletId: z.string().nullish(), status: z.string().nullish() });
const devolucaoSchema = z.object({ status: z.string().nullish(), value: z.number().finite().nonnegative().nullish(),
  refundedSplits: z.array(z.object({ value: z.number().finite().nonnegative().nullish(), done: z.boolean().nullish() })).nullish() });
const avisoSchema = z.object({
  id: idSchema, event: z.string().trim().min(1).max(120),
  payment: z.object({ id: idSchema, value: z.number().finite().nonnegative(), netValue: z.number().finite().nullish(), externalReference: z.string().nullish(), status: z.string().nullish(), split: z.array(splitSchema).nullish(), refunds: z.array(devolucaoSchema).nullish(),
    installment: z.string().nullish(), installmentNumber: z.number().int().positive().nullish() }).nullish(),
  additionalInfo: z.object({ splitId: z.string().nullish() }).nullish(),
});

const emReais = (centavos: number) => Number((centavos / 100).toFixed(2));
const emCentavos = (reais: number) => Math.round(reais * 100);
/** O único repasse de uma cobrança é o do CTG. No Asaas a devolução parcial só mexe nele quando quem devolveu pediu; senão, sai da conta da plataforma. */
function daEntidade(devolucoes: readonly z.infer<typeof devolucaoSchema>[]): number | null {
  const feitas = devolucoes.filter(({ status }) => status === "DONE");
  if (feitas.some(({ refundedSplits }) => !refundedSplits)) return null;
  return feitas.flatMap(({ refundedSplits }) => refundedSplits ?? []).reduce((soma, { value, done }) => soma + (done ? emCentavos(value ?? 0) : 0), 0);
}

/** O Asaas repete no cabeçalho o token combinado na criação do webhook. */
export function conferirTokenAsaas(cabecalhos: IncomingHttpHeaders, token: string): void {
  const enviado = cabecalhos["asaas-access-token"];
  const esperado = Buffer.from(token), recebido = Buffer.from(typeof enviado === "string" ? enviado : "");
  if (recebido.length !== esperado.length || !timingSafeEqual(recebido, esperado)) throw new AssinaturaInvalida();
}

export function criarAsaas({ chamar, tokenWebhook }: { chamar: ChamarAsaas; tokenWebhook: string }): PaymentGatewayAdapter {
  return {
    provider: "ASAAS", exigeSubconta: true, exigeEmail: false, parcelaNaPagina: false, demonstracao: false,
    async obterOuCriar({ referencia, metodo, valor_centavos, vence_em, descricao, repasse, pagador, parcelas, criar }) {
      const billingType = metodo === "PIX" ? "PIX" : "CREDIT_CARD";
      // O Asaas não oferece chave de idempotência. A referência é consultada antes de criar, porque a resposta anterior pode ter se perdido.
      const { data } = await chamar(listaSchema, `payments?${new URLSearchParams({ externalReference: referencia, limit: "10" })}`);
      let cobranca = data.find((item) => item.deleted !== true && item.billingType === billingType && Boolean(item.installment) === parcelas.length > 0);
      if (!cobranca) {
        if (!criar) throw new CobrancaInexistente("Asaas não tem cobrança para esta inscrição.");
        const cliente = await chamar(clienteSchema, "customers", { name: pagador.nome, cpfCnpj: pagador.documento, externalReference: referencia, notificationDisabled: true });
        cobranca = await chamar(cobrancaSchema, "payments", {
          customer: cliente.id, billingType, dueDate: vence_em, description: descricao, externalReference: referencia,
          ...(parcelas.length ? { installmentCount: parcelas.length, installmentValue: emReais(valor_centavos) } : { value: emReais(valor_centavos) }),
          // No parcelado, o valor fixo do repasse vale para cada parcela.
          ...(repasse ? { split: [{ walletId: repasse.carteira, fixedValue: emReais(repasse.valor_centavos) }] } : {}),
        });
      }
      if (metodo === "PIX") {
        const { payload } = await chamar(pixSchema, `payments/${encodeURIComponent(cobranca.id)}/pixQrCode`);
        return { gateway_payment_id: cobranca.id, parcelas: [], pix_copia_e_cola: payload, url_pagamento: null };
      }
      const ids: string[] = [];
      if (parcelas.length) {
        // Cada parcela é uma cobrança com identificador próprio, e é por ele que os avisos chegam.
        const plano = await chamar(listaSchema, `payments?${new URLSearchParams({ installment: cobranca.installment ?? "", limit: "20" })}`);
        const ordenadas = plano.data.filter((item) => item.deleted !== true).sort((a, b) => (a.installmentNumber ?? 0) - (b.installmentNumber ?? 0));
        if (!cobranca.installment || ordenadas.length !== parcelas.length || ordenadas.some((item, indice) => item.installmentNumber !== indice + 1 || item.installment !== cobranca?.installment || emCentavos(item.value ?? 0) !== valor_centavos)) throw new FalhaProvedor("Asaas não devolveu o parcelamento como foi pedido.");
        ids.push(...ordenadas.map(({ id }) => id));
        cobranca = ordenadas[0] ?? cobranca;
      }
      if (!cobranca.invoiceUrl) throw new FalhaProvedor("Asaas não devolveu a página de pagamento do cartão.");
      return { gateway_payment_id: cobranca.id, parcelas: ids, pix_copia_e_cola: null, url_pagamento: cobranca.invoiceUrl };
    },
    lerAviso(cabecalhos, corpo) {
      conferirTokenAsaas(cabecalhos, tokenWebhook);
      let conteudo: unknown;
      try { conteudo = JSON.parse(corpo.toString("utf8")); } catch { throw new AvisoIlegivel(); }
      const aviso = avisoSchema.safeParse(conteudo);
      if (!aviso.success) throw new AvisoIlegivel();
      const { id, event, payment, additionalInfo } = aviso.data;
      if (!payment) return { evento_id: id, tipo: event, sentido: "INFORMATIVO", gateway_payment_id: null, referencia: null, valor_centavos: null, liquido_centavos: null, estornado_centavos: null, estornado_entidade_centavos: null, repasses: [], plano: null, disponivel: false, disponivel_em: null, divisao: null };
      // Baixa manual em dinheiro não passou pelo provedor e não teve repasse: alguém precisa conferir.
      const sentido = payment.status === "RECEIVED_IN_CASH" ? "CONFERIR" : SENTIDOS[event] ?? "INFORMATIVO";
      return {
        evento_id: id, tipo: event, sentido, gateway_payment_id: payment.id, referencia: payment.externalReference ?? null,
        valor_centavos: emCentavos(payment.value), liquido_centavos: typeof payment.netValue === "number" ? emCentavos(payment.netValue) : null,
        // Devolução pedida e ainda não feita não conta: o dinheiro continua com a entidade.
        estornado_centavos: payment.refunds ? payment.refunds.reduce((soma, { status, value }) => soma + (status === "DONE" ? emCentavos(value ?? 0) : 0), 0) : null,
        estornado_entidade_centavos: daEntidade(payment.refunds ?? []),
        plano: payment.installment ? { parcela: payment.installmentNumber ?? null } : null, disponivel: sentido === "PAGO" && event === "PAYMENT_RECEIVED", disponivel_em: null, divisao: null,
        repasses: (payment.split ?? []).flatMap((item) => {
          // O aviso de liquidação aponta qual repasse foi pago; os outros do mesmo pagamento podem estar esperando.
          const situacao = event === "PAYMENT_SPLIT_DONE" && item.id && item.id === additionalInfo?.splitId ? "FEITO" : REPASSES[item.status ?? ""];
          return situacao && item.walletId ? [{ carteira: item.walletId.trim().toLowerCase(), situacao }] : [];
        }),
      };
    },
  };
}
