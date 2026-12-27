import type { IncomingHttpHeaders } from "node:http";
import type { MetodoOnline } from "@gestao-campeira/contracts";

export type PedidoCobranca = {
  /** Identificador da transação financeira: é a chave que evita cobrar duas vezes. */
  referencia: string; metodo: MetodoOnline; valor_centavos: number; vence_em: string; descricao: string;
  /** Parcela que o provedor deposita direto na conta da entidade; o restante paga as taxas. */
  repasse: { carteira: string; valor_centavos: number } | null;
  /** Cartão parcelado: a referência de cada parcela, na ordem, a começar pela própria `referencia`. Valor e repasse são de cada parcela. Vazia na cobrança única. */
  parcelas: readonly string[];
  pagador: { nome: string; /** CPF, ou CNPJ quando quem paga é a própria entidade. */ documento: string };
};
/** `parcelas` traz o identificador de cada parcela no provedor, na ordem; vazia na cobrança única. */
export type CobrancaCriada = { gateway_payment_id: string; parcelas: readonly string[]; pix_copia_e_cola: string | null; url_pagamento: string | null };
/** O que um aviso do provedor significa para a inscrição, sem depender do vocabulário de cada empresa. REPASSE: a parte da entidade não foi depositada como previsto. */
export type SentidoAviso = "PAGO" | "ESTORNADO" | "CANCELADO" | "CONFERIR" | "REPASSE" | "INFORMATIVO";
/** O que o provedor já resolveu sobre a parte de cada carteira. Repasse ainda à espera não aparece. */
export type Repasse = { carteira: string; situacao: "FEITO" | "RECUSADO" };
export type AvisoPagamento = {
  evento_id: string; tipo: string; sentido: SentidoAviso; gateway_payment_id: string | null; referencia: string | null;
  valor_centavos: number | null; liquido_centavos: number | null; repasses: Repasse[];
  /** Preenchido quando a cobrança é parcela de um plano; o número pode faltar. */
  plano: { parcela: number | null } | null;
  /** O dinheiro já está na conta, e não só autorizado. */
  disponivel: boolean;
};

export class AssinaturaInvalida extends Error {}
export class AvisoIlegivel extends Error {}
/** Falha do provedor. A mensagem traz só códigos: a resposta dele pode repetir dados do pagador. */
export class FalhaProvedor extends Error {}
/** O provedor entendeu o pedido e não aceitou. Os motivos podem repetir o que a pessoa digitou: só voltam para ela, e nunca vão para o registro do servidor. */
export class RecusaProvedor extends FalhaProvedor {
  readonly #motivos: readonly string[];
  constructor(mensagem: string, motivos: readonly string[]) { super(mensagem); this.#motivos = motivos; }
  get motivos(): readonly string[] { return this.#motivos; }
}

export interface PaymentGatewayAdapter {
  readonly provider: "SANDBOX" | "ASAAS";
  /** Exige conta própria da entidade para receber o repasse. */
  readonly exigeSubconta: boolean;
  /** Reaproveita a cobrança da mesma referência, se uma tentativa anterior já a criou. */
  obterOuCriar(pedido: PedidoCobranca): Promise<CobrancaCriada>;
  lerAviso(cabecalhos: IncomingHttpHeaders, corpo: Buffer): AvisoPagamento;
}
