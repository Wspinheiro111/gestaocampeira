import type { IncomingHttpHeaders } from "node:http";
import type { MetodoOnline } from "@gestao-campeira/contracts";

export type PedidoCobranca = {
  /** Identificador da transação financeira: é a chave que evita cobrar duas vezes. */
  referencia: string; metodo: MetodoOnline; valor_centavos: number; vence_em: string; descricao: string;
  /** Parcela que o provedor deposita direto na conta da entidade; o restante paga as taxas. */
  repasse: { carteira: string; valor_centavos: number } | null;
  pagador: { nome: string; cpf: string };
};
export type CobrancaCriada = { gateway_payment_id: string; pix_copia_e_cola: string | null; url_pagamento: string | null };
/** O que um aviso do provedor significa para a inscrição, sem depender do vocabulário de cada empresa. */
export type SentidoAviso = "PAGO" | "ESTORNADO" | "CANCELADO" | "CONFERIR" | "INFORMATIVO";
export type AvisoPagamento = {
  evento_id: string; tipo: string; sentido: SentidoAviso; gateway_payment_id: string | null; referencia: string | null;
  valor_centavos: number | null; liquido_centavos: number | null;
};

export class AssinaturaInvalida extends Error {}
export class AvisoIlegivel extends Error {}
/** Falha do provedor. A mensagem traz só códigos: a resposta dele pode repetir dados do pagador. */
export class FalhaProvedor extends Error {}

export interface PaymentGatewayAdapter {
  readonly provider: "SANDBOX" | "ASAAS";
  /** Exige conta própria da entidade para receber o repasse. */
  readonly exigeSubconta: boolean;
  /** Reaproveita a cobrança da mesma referência, se uma tentativa anterior já a criou. */
  obterOuCriar(pedido: PedidoCobranca): Promise<CobrancaCriada>;
  lerAviso(cabecalhos: IncomingHttpHeaders, corpo: Buffer): AvisoPagamento;
}
