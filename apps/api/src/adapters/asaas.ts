import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AssinaturaInvalida, AvisoIlegivel, FalhaProvedor } from "./pagamento.js";
import type { PaymentGatewayAdapter, SentidoAviso } from "./pagamento.js";

type Configuracao = { apiUrl: string; chaveApi: string; tokenWebhook: string };

// Documentação oficial: docs.asaas.com (cobranças via Pix, split, webhook para cobranças e estornos).
const SENTIDOS: Readonly<Record<string, SentidoAviso>> = {
  PAYMENT_CONFIRMED: "PAGO", PAYMENT_RECEIVED: "PAGO",
  PAYMENT_REFUNDED: "ESTORNADO", PAYMENT_DELETED: "CANCELADO",
  PAYMENT_PARTIALLY_REFUNDED: "CONFERIR", PAYMENT_CHARGEBACK_REQUESTED: "CONFERIR", PAYMENT_CHARGEBACK_DISPUTE: "CONFERIR",
  PAYMENT_AWAITING_CHARGEBACK_REVERSAL: "CONFERIR", PAYMENT_RECEIVED_IN_CASH_UNDONE: "CONFERIR", PAYMENT_RESTORED: "CONFERIR",
};
const idSchema = z.string().trim().min(1).max(200);
// O Asaas acrescenta atributos sem aviso: lemos só o que usamos e ignoramos o restante.
const clienteSchema = z.object({ id: idSchema });
const cobrancaSchema = z.object({ id: idSchema, deleted: z.boolean().optional(), invoiceUrl: z.url().nullish(), billingType: z.string().optional() });
const listaSchema = z.object({ data: z.array(cobrancaSchema) });
const pixSchema = z.object({ payload: z.string().trim().min(20).max(2_000) });
const erroSchema = z.object({ errors: z.array(z.object({ code: z.string().max(80) })) });
const avisoSchema = z.object({
  id: idSchema, event: z.string().trim().min(1).max(120),
  payment: z.object({ id: idSchema, value: z.number().finite().nonnegative(), netValue: z.number().finite().nullish(), externalReference: z.string().nullish(), status: z.string().nullish() }).nullish(),
});

const emReais = (centavos: number) => Number((centavos / 100).toFixed(2));
const emCentavos = (reais: number) => Math.round(reais * 100);

export function criarAsaas({ apiUrl, chaveApi, tokenWebhook }: Configuracao): PaymentGatewayAdapter {
  async function chamar<T>(schema: z.ZodType<T>, caminho: string, corpo?: object): Promise<T> {
    let resposta: Response;
    try {
      resposta = await fetch(new URL(`/v3/${caminho}`, apiUrl), {
        method: corpo ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { access_token: chaveApi, "user-agent": "GestaoCampeira", accept: "application/json", ...(corpo ? { "content-type": "application/json" } : {}) },
        ...(corpo ? { body: JSON.stringify(corpo) } : {}),
      });
    } catch { throw new FalhaProvedor("Asaas sem resposta."); }
    const conteudo: unknown = await resposta.json().catch(() => null);
    if (!resposta.ok) {
      const erros = erroSchema.safeParse(conteudo);
      throw new FalhaProvedor(`Asaas recusou (${resposta.status}): ${erros.success ? erros.data.errors.map(({ code }) => code).join(", ") : "sem código"}.`);
    }
    const lido = schema.safeParse(conteudo);
    if (!lido.success) throw new FalhaProvedor("Asaas respondeu em formato inesperado.");
    return lido.data;
  }

  return {
    provider: "ASAAS", exigeSubconta: true,
    async obterOuCriar({ referencia, metodo, valor_centavos, vence_em, descricao, repasse, pagador }) {
      const billingType = metodo === "PIX" ? "PIX" : "CREDIT_CARD";
      // O Asaas não oferece chave de idempotência. A referência é consultada antes de criar, porque a resposta anterior pode ter se perdido.
      const { data } = await chamar(listaSchema, `payments?${new URLSearchParams({ externalReference: referencia, limit: "10" })}`);
      let cobranca = data.find((item) => item.deleted !== true && item.billingType === billingType);
      if (!cobranca) {
        const cliente = await chamar(clienteSchema, "customers", { name: pagador.nome, cpfCnpj: pagador.cpf, externalReference: referencia, notificationDisabled: true });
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
      const enviado = cabecalhos["asaas-access-token"];
      const esperado = Buffer.from(tokenWebhook), recebido = Buffer.from(typeof enviado === "string" ? enviado : "");
      if (recebido.length !== esperado.length || !timingSafeEqual(recebido, esperado)) throw new AssinaturaInvalida();
      let conteudo: unknown;
      try { conteudo = JSON.parse(corpo.toString("utf8")); } catch { throw new AvisoIlegivel(); }
      const aviso = avisoSchema.safeParse(conteudo);
      if (!aviso.success) throw new AvisoIlegivel();
      const { id, event, payment } = aviso.data;
      if (!payment) return { evento_id: id, tipo: event, sentido: "INFORMATIVO", gateway_payment_id: null, referencia: null, valor_centavos: null, liquido_centavos: null };
      // Baixa manual em dinheiro não passou pelo provedor e não teve repasse: alguém precisa conferir.
      const sentido = payment.status === "RECEIVED_IN_CASH" ? "CONFERIR" : SENTIDOS[event] ?? "INFORMATIVO";
      return {
        evento_id: id, tipo: event, sentido, gateway_payment_id: payment.id, referencia: payment.externalReference ?? null,
        valor_centavos: emCentavos(payment.value), liquido_centavos: typeof payment.netValue === "number" ? emCentavos(payment.netValue) : null,
      };
    },
  };
}
