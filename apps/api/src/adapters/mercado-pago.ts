import { createHash } from "node:crypto";
import { z } from "zod";
import type { ChamarMercadoPago } from "./mercado-pago-chamada.js";
import { AutorizacaoRecusada, CobrancaInexistente, FalhaProvedor } from "./pagamento.js";
import type { AvisoPagamento, PaymentGatewayAdapter, PedidoCobranca, SentidoAviso } from "./pagamento.js";

// Documentação oficial: mercadopago.com.br/developers (Checkout Transparente com Pix, Checkout Pro, Split de pagamentos 1:1 e GET /v1/payments).
const reais = z.number().finite();
// O Mercado Pago acrescenta atributos sem aviso: lemos só o que usamos.
export const pagamentoSchema = z.object({
  id: z.union([z.number().int().positive(), z.string().regex(/^\d{1,30}$/)]).transform(String), status: z.string().max(40), status_detail: z.string().max(120).nullish(), external_reference: z.string().max(256).nullish(),
  collector_id: z.union([z.number().int(), z.string()]).nullish().transform((valor) => valor === null || valor === undefined ? null : String(valor)),
  payment_method_id: z.string().nullish(), payment_type_id: z.string().nullish(), transaction_amount: reais.nonnegative(), transaction_amount_refunded: reais.nullish(),
  transaction_details: z.object({ net_received_amount: reais.nullish() }).nullish(), fee_details: z.array(z.object({ type: z.string(), amount: reais, fee_payer: z.string().nullish() })).nullish(),
  money_release_date: z.string().nullish(), live_mode: z.boolean().nullish(),
  point_of_interaction: z.object({ transaction_data: z.object({ qr_code: z.string().max(2_000).nullish() }).nullish() }).nullish(),
});
export type PagamentoMercadoPago = z.infer<typeof pagamentoSchema>;
const buscaSchema = z.object({ results: z.array(pagamentoSchema) });
const preferenciaSchema = z.object({ init_point: z.url() });

const emReais = (centavos: number) => Number((centavos / 100).toFixed(2));
const emCentavos = (valor: number) => Math.round(valor * 100);
const HORA_MS = 3_600_000, DIA_MS = 86_400_000;
/** O Pix direto vale de 30 minutos a 30 dias. As folgas cobrem a diferença entre os relógios. */
const PIX_MINIMO_MS = 40 * 60_000, PIX_MAXIMO_MS = 29 * DIA_MS;

/** Fim do dia do vencimento, em Brasília. Quem se inscreve perto da meia-noite do último dia ainda ganha a hora seguinte. */
function fimDoPrazo(vence_em: string, agora: number): Date {
  const fim = Date.parse(`${vence_em}T23:59:59.000-03:00`);
  return new Date(fim - agora < PIX_MINIMO_MS ? agora + HORA_MS : fim);
}
/** O Mercado Pago quer o fuso escrito, e não a letra Z. */
const comFuso = (instante: Date) => `${new Date(instante.getTime() - 3 * HORA_MS).toISOString().slice(0, 23)}-03:00`;

const SENTIDOS: Readonly<Record<string, SentidoAviso>> = { approved: "PAGO", refunded: "ESTORNADO", charged_back: "CONFERIR", in_mediation: "CONFERIR", cancelled: "CANCELADO" };
function sentidoDe({ status, status_detail, transaction_amount_refunded }: PagamentoMercadoPago): SentidoAviso {
  if (status === "approved" && (transaction_amount_refunded ?? 0) > 0) return "CONFERIR";
  // Pix vencido não desfaz a inscrição: quem não pagou no prazo ainda acerta com a secretaria.
  return status === "cancelled" && status_detail === "expired" ? "INFORMATIVO" : SENTIDOS[status] ?? "INFORMATIVO";
}
/** Do valor pago, o Mercado Pago tira primeiro a taxa dele, depois a parte da plataforma; o CTG fica com o resto. Juros do parcelamento são de quem paga e não entram aqui. É a divisão do pagamento inteiro: o que já voltou é contado à parte. */
function dividir({ transaction_amount, transaction_amount_refunded, transaction_details, fee_details }: PagamentoMercadoPago): AvisoPagamento["divisao"] {
  const bruto = emCentavos(transaction_amount), doRecebedor = (fee_details ?? []).filter(({ fee_payer }) => fee_payer !== "payer");
  const somar = (itens: typeof doRecebedor) => itens.reduce((soma, { amount }) => soma + emCentavos(amount), 0);
  const plataforma = Math.min(bruto, somar(doRecebedor.filter(({ type }) => type === "application_fee")));
  // Depois de uma devolução o líquido informado pode já vir descontado: aí só as taxas dizem como o pagamento foi dividido.
  const liquido = (transaction_amount_refunded ?? 0) > 0 ? 0 : emCentavos(transaction_details?.net_received_amount ?? 0), sobra = bruto - somar(doRecebedor);
  // As duas contas deveriam bater. Se um dia não baterem, vale a menor: melhor o CTG achar dinheiro a mais do que a menos.
  return { plataforma_centavos: plataforma, entidade_centavos: Math.max(0, liquido > 0 ? Math.min(liquido, sobra) : sobra) };
}

/** O que o pagamento, lido na API deles, significa para a inscrição. O corpo do aviso não vale como prova: qualquer situação vem daqui. */
export function traduzirPagamento(pagamento: PagamentoMercadoPago): AvisoPagamento {
  const { id, status, status_detail, external_reference, collector_id, transaction_amount, transaction_amount_refunded, money_release_date } = pagamento;
  const sentido = sentidoDe(pagamento), pago = sentido === "PAGO", divisao = status === "approved" ? dividir(pagamento) : null, liberado = money_release_date ? Date.parse(money_release_date) : Number.NaN;
  return {
    evento_id: `pagamento:${id}:${status}:${status_detail ?? ""}:${emCentavos(transaction_amount_refunded ?? 0)}`, tipo: `payment.${status}`, sentido, gateway_payment_id: id, referencia: external_reference ?? null,
    valor_centavos: emCentavos(transaction_amount), estornado_centavos: emCentavos(transaction_amount_refunded ?? 0), estornado_entidade_centavos: null, liquido_centavos: divisao && divisao.plataforma_centavos + divisao.entidade_centavos, plano: null, disponivel: pago, disponivel_em: status === "approved" && !Number.isNaN(liberado) ? new Date(liberado).toISOString() : null, divisao,
    // A parte do CTG cai na conta dele por natureza. O que se prova é que a divisão com a plataforma foi aceita.
    repasses: divisao && collector_id ? [{ carteira: collector_id, situacao: divisao.plataforma_centavos > 0 ? "FEITO" : "RECUSADO" }] : [],
  };
}

export type ConsultaPagamentos = { ler(acesso: string, id: string): Promise<PagamentoMercadoPago>; procurar(acesso: string, referencia: string): Promise<PagamentoMercadoPago[]> };
export const criarConsultaMercadoPago = (chamar: ChamarMercadoPago): ConsultaPagamentos => ({
  ler: (acesso, id) => chamar(pagamentoSchema, `v1/payments/${encodeURIComponent(id)}`, { acesso }),
  procurar: async (acesso, referencia) => (await chamar(buscaSchema, `v1/payments/search?${new URLSearchParams({ external_reference: referencia, sort: "date_created", criteria: "desc", limit: "30" })}`, { acesso })).results.filter(({ external_reference }) => external_reference === referencia),
});

/** Meios que saem da página de lá. O saldo em conta não pode ser retirado: o Mercado Pago sempre o oferece. */
const FORA_DO_CARTAO = ["ticket", "bank_transfer", "atm", "debit_card", "prepaid_card"], FORA_DO_PIX = ["credit_card", "debit_card", "ticket", "atm", "prepaid_card"];

export function criarMercadoPago({ chamar, consulta, demonstracao }: { chamar: ChamarMercadoPago; consulta: ConsultaPagamentos; demonstracao: boolean }): PaymentGatewayAdapter {
  const dividirNome = (nome: string) => { const [primeiro = nome, ...resto] = nome.trim().split(/\s+/); return { primeiro, resto: resto.join(" ") || primeiro }; };
  const identificar = (documento: string) => ({ type: documento.length === 14 ? "CNPJ" : "CPF", number: documento });

  /** Um Pix na nossa página, com o código para copiar. */
  async function pixDireto({ referencia, valor_centavos, vence_em, descricao, repasse, pagador, criar }: PedidoCobranca, acesso: string, email: string) {
    // A resposta anterior pode ter se perdido: o que já existe para esta referência é reaproveitado.
    const anteriores = await consulta.procurar(acesso, referencia), aproveitavel = anteriores.find(({ status, payment_method_id }) => payment_method_id === "pix" && ["pending", "in_process", "approved"].includes(status));
    let pagamento = aproveitavel && await consulta.ler(acesso, aproveitavel.id);
    if (!pagamento) {
      if (!criar) throw new CobrancaInexistente("Mercado Pago não tem cobrança para esta inscrição.");
      const { primeiro, resto } = dividirNome(pagador.nome);
      const corpo = { transaction_amount: emReais(valor_centavos), description: descricao, payment_method_id: "pix", external_reference: referencia, date_of_expiration: comFuso(fimDoPrazo(vence_em, Date.now())),
        ...(repasse?.plataforma_centavos ? { application_fee: emReais(repasse.plataforma_centavos) } : {}), payer: { email, first_name: primeiro, last_name: resto, identification: identificar(pagador.documento) } };
      pagamento = await chamar(pagamentoSchema, "v1/payments", { acesso, corpo, idempotencia: createHash("sha256").update(JSON.stringify(corpo)).digest("hex") });
    }
    const codigo = pagamento.point_of_interaction?.transaction_data?.qr_code?.trim();
    if (!codigo || emCentavos(pagamento.transaction_amount) !== valor_centavos) throw new FalhaProvedor("Mercado Pago não devolveu o código Pix como foi pedido.");
    return { gateway_payment_id: pagamento.id, parcelas: [], pix_copia_e_cola: codigo, url_pagamento: null };
  }
  /** A página de pagamento deles: cartão, e o Pix que vence depois do prazo máximo do Pix direto. */
  async function pagina({ referencia, metodo, valor_centavos, vence_em, descricao, repasse, pagador, vezes_max, url_retorno, criar }: PedidoCobranca, acesso: string, email: string) {
    // A página cuja resposta se perdeu não chegou a ninguém, e não há como procurá-la.
    if (!criar) throw new CobrancaInexistente("Mercado Pago não tem página recuperável para esta inscrição.");
    const { primeiro, resto } = dividirNome(pagador.nome), vezes = metodo === "PIX" ? 1 : vezes_max;
    const { init_point } = await chamar(preferenciaSchema, "checkout/preferences", { acesso, corpo: {
      items: [{ id: referencia, title: descricao, quantity: 1, currency_id: "BRL", unit_price: emReais(valor_centavos) }], external_reference: referencia,
      ...(repasse?.plataforma_centavos ? { marketplace_fee: emReais(repasse.plataforma_centavos) } : {}), payer: { name: primeiro, surname: resto, email, identification: identificar(pagador.documento) },
      payment_methods: { excluded_payment_types: (metodo === "PIX" ? FORA_DO_PIX : FORA_DO_CARTAO).map((id) => ({ id })), installments: vezes },
      expires: true, expiration_date_to: comFuso(fimDoPrazo(vence_em, Date.now())),
      ...(url_retorno ? { back_urls: { success: url_retorno, pending: url_retorno, failure: url_retorno }, ...(url_retorno.startsWith("https://") ? { auto_return: "approved" } : {}) } : {}),
    } });
    return { gateway_payment_id: null, parcelas: [], pix_copia_e_cola: null, url_pagamento: init_point };
  }
  return {
    provider: "MERCADO_PAGO", exigeSubconta: true, exigeEmail: true, parcelaNaPagina: true, demonstracao,
    async obterOuCriar(pedido) {
      if (!pedido.acesso) throw new AutorizacaoRecusada("Conta do Mercado Pago sem autorização.");
      if (!pedido.email) throw new FalhaProvedor("O Mercado Pago exige o e-mail de quem paga.");
      if (pedido.parcelas.length) throw new FalhaProvedor("No Mercado Pago as vezes do cartão são escolhidas na página dele.");
      const direto = pedido.metodo === "PIX" && fimDoPrazo(pedido.vence_em, Date.now()).getTime() - Date.now() <= PIX_MAXIMO_MS;
      return (direto ? pixDireto : pagina)(pedido, pedido.acesso, pedido.email);
    },
  };
}
