import { timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { z } from "zod";
import type { ChamarAsaas } from "./asaas-chamada.js";
import { AssinaturaInvalida, AvisoIlegivel, FalhaProvedor } from "./pagamento.js";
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
const cobrancaSchema = z.object({ id: idSchema, deleted: z.boolean().optional(), invoiceUrl: z.url().nullish(), billingType: z.string().optional() });
const listaSchema = z.object({ data: z.array(cobrancaSchema) });
const pixSchema = z.object({ payload: z.string().trim().min(20).max(2_000) });
const splitSchema = z.object({ id: z.string().nullish(), walletId: z.string().nullish(), status: z.string().nullish() });
const avisoSchema = z.object({
  id: idSchema, event: z.string().trim().min(1).max(120),
  payment: z.object({ id: idSchema, value: z.number().finite().nonnegative(), netValue: z.number().finite().nullish(), externalReference: z.string().nullish(), status: z.string().nullish(), split: z.array(splitSchema).nullish() }).nullish(),
  additionalInfo: z.object({ splitId: z.string().nullish() }).nullish(),
});

const emReais = (centavos: number) => Number((centavos / 100).toFixed(2));
const emCentavos = (reais: number) => Math.round(reais * 100);

/** O Asaas repete no cabeçalho o token combinado na criação do webhook. */
export function conferirTokenAsaas(cabecalhos: IncomingHttpHeaders, token: string): void {
  const enviado = cabecalhos["asaas-access-token"];
  const esperado = Buffer.from(token), recebido = Buffer.from(typeof enviado === "string" ? enviado : "");
  if (recebido.length !== esperado.length || !timingSafeEqual(recebido, esperado)) throw new AssinaturaInvalida();
}

export function criarAsaas({ chamar, tokenWebhook }: { chamar: ChamarAsaas; tokenWebhook: string }): PaymentGatewayAdapter {
  return {
    provider: "ASAAS", exigeSubconta: true,
    async obterOuCriar({ referencia, metodo, valor_centavos, vence_em, descricao, repasse, pagador }) {
      const billingType = metodo === "PIX" ? "PIX" : "CREDIT_CARD";
      // O Asaas não oferece chave de idempotência. A referência é consultada antes de criar, porque a resposta anterior pode ter se perdido.
      const { data } = await chamar(listaSchema, `payments?${new URLSearchParams({ externalReference: referencia, limit: "10" })}`);
      let cobranca = data.find((item) => item.deleted !== true && item.billingType === billingType);
      if (!cobranca) {
        const cliente = await chamar(clienteSchema, "customers", { name: pagador.nome, cpfCnpj: pagador.documento, externalReference: referencia, notificationDisabled: true });
        cobranca = await chamar(cobrancaSchema, "payments", {
          customer: cliente.id, billingType, value: emReais(valor_centavos), dueDate: vence_em, description: descricao, externalReference: referencia,
          ...(repasse ? { split: [{ walletId: repasse.carteira, fixedValue: emReais(repasse.valor_centavos) }] } : {}),
        });
      }
      if (metodo === "PIX") {
        const { payload } = await chamar(pixSchema, `payments/${encodeURIComponent(cobranca.id)}/pixQrCode`);
        return { gateway_payment_id: cobranca.id, pix_copia_e_cola: payload, url_pagamento: null };
      }
      if (!cobranca.invoiceUrl) throw new FalhaProvedor("Asaas não devolveu a página de pagamento do cartão.");
      return { gateway_payment_id: cobranca.id, pix_copia_e_cola: null, url_pagamento: cobranca.invoiceUrl };
    },
    lerAviso(cabecalhos, corpo) {
      conferirTokenAsaas(cabecalhos, tokenWebhook);
      let conteudo: unknown;
      try { conteudo = JSON.parse(corpo.toString("utf8")); } catch { throw new AvisoIlegivel(); }
      const aviso = avisoSchema.safeParse(conteudo);
      if (!aviso.success) throw new AvisoIlegivel();
      const { id, event, payment, additionalInfo } = aviso.data;
      if (!payment) return { evento_id: id, tipo: event, sentido: "INFORMATIVO", gateway_payment_id: null, referencia: null, valor_centavos: null, liquido_centavos: null, repasses: [] };
      // Baixa manual em dinheiro não passou pelo provedor e não teve repasse: alguém precisa conferir.
      const sentido = payment.status === "RECEIVED_IN_CASH" ? "CONFERIR" : SENTIDOS[event] ?? "INFORMATIVO";
      return {
        evento_id: id, tipo: event, sentido, gateway_payment_id: payment.id, referencia: payment.externalReference ?? null,
        valor_centavos: emCentavos(payment.value), liquido_centavos: typeof payment.netValue === "number" ? emCentavos(payment.netValue) : null,
        repasses: (payment.split ?? []).flatMap((item) => {
          // O aviso de liquidação aponta qual repasse foi pago; os outros do mesmo pagamento podem estar esperando.
          const situacao = event === "PAYMENT_SPLIT_DONE" && item.id && item.id === additionalInfo?.splitId ? "FEITO" : REPASSES[item.status ?? ""];
          return situacao && item.walletId ? [{ carteira: item.walletId.trim().toLowerCase(), situacao }] : [];
        }),
      };
    },
  };
}
