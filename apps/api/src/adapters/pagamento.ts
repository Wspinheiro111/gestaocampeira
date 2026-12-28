import type { IncomingHttpHeaders } from "node:http";
import type { MetodoOnline, ProvedorPagamento } from "@gestao-campeira/contracts";

export type PedidoCobranca = {
  /** Identificador da transação financeira: é a chave que evita cobrar duas vezes. */
  referencia: string; metodo: MetodoOnline; valor_centavos: number; vence_em: string; descricao: string;
  /** Parcela que o provedor deposita direto na conta da entidade; o restante paga as taxas. No Mercado Pago a conta é a inversa: a parte da plataforma é a fixa. */
  repasse: { carteira: string; valor_centavos: number; plataforma_centavos: number } | null;
  /** Autorização da conta do CTG, no provedor que cobra em nome dele. */ acesso: string | null;
  /** Cartão parcelado: a referência de cada parcela, na ordem, a começar pela própria `referencia`. Valor e repasse são de cada parcela. Vazia na cobrança única. */
  parcelas: readonly string[];
  pagador: { nome: string; /** CPF, ou CNPJ quando quem paga é a própria entidade. */ documento: string };
  /** Exigidos só por quem os usa: e-mail de quem paga, limite de vezes do cartão escolhido na página do provedor e o endereço para onde ela devolve a pessoa. */
  email: string | null; vezes_max: number; url_retorno: string | null;
  /** Falso quando só vale recuperar a cobrança que já existe: o provedor que não a encontrar responde `CobrancaInexistente`, sem criar outra. */ criar: boolean;
};
/** O identificador falta quando a pessoa ainda vai escolher como pagar na página do provedor: ele chega com o aviso. `parcelas` traz o identificador de cada parcela no provedor, na ordem; vazia na cobrança única. */
export type CobrancaCriada = { gateway_payment_id: string | null; parcelas: readonly string[]; pix_copia_e_cola: string | null; url_pagamento: string | null };
/** O que um aviso do provedor significa para a inscrição, sem depender do vocabulário de cada empresa. REPASSE: a parte da entidade não foi depositada como previsto. */
export type SentidoAviso = "PAGO" | "ESTORNADO" | "CANCELADO" | "CONFERIR" | "REPASSE" | "INFORMATIVO";
/** O que o provedor já resolveu sobre a parte de cada carteira. Repasse ainda à espera não aparece. */
export type Repasse = { carteira: string; situacao: "FEITO" | "RECUSADO" };
export type AvisoPagamento = {
  evento_id: string; tipo: string; sentido: SentidoAviso; gateway_payment_id: string | null; referencia: string | null;
  valor_centavos: number | null; liquido_centavos: number | null; repasses: Repasse[];
  /** Total já devolvido do pagamento, quando o provedor informa. */ estornado_centavos: number | null;
  /** Quanto dessa devolução saiu da parte da entidade. Nulo quando o provedor não diz: ele reparte na proporção de cada parte. */ estornado_entidade_centavos: number | null;
  /** Preenchido quando a cobrança é parcela de um plano; o número pode faltar. */
  plano: { parcela: number | null } | null;
  /** O dinheiro já está na conta, e não só autorizado. */
  disponivel: boolean;
  /** Dia em que o dinheiro do cartão cai, quando o provedor já diz no próprio pagamento. */ disponivel_em: string | null;
  /** Como o provedor dividiu o dinheiro, quando ele informa. Sem isso, a parte da entidade é a combinada na cobrança. */
  divisao: { plataforma_centavos: number; entidade_centavos: number } | null;
};

export class AssinaturaInvalida extends Error {}
export class AvisoIlegivel extends Error {}
/** Falha do provedor. A mensagem traz só códigos: a resposta dele pode repetir dados do pagador. */
export class FalhaProvedor extends Error {}
/** Nada foi criado antes para esta referência, e o pedido era só de recuperação. */
export class CobrancaInexistente extends FalhaProvedor {}
/** O provedor não aceita mais a autorização da conta do CTG: só o patrão resolve, ligando de novo. */
export class AutorizacaoRecusada extends FalhaProvedor {}
/** O provedor entendeu o pedido e não aceitou. Os motivos podem repetir o que a pessoa digitou: só voltam para ela, e nunca vão para o registro do servidor. */
export class RecusaProvedor extends FalhaProvedor {
  readonly #motivos: readonly string[];
  constructor(mensagem: string, motivos: readonly string[]) { super(mensagem); this.#motivos = motivos; }
  get motivos(): readonly string[] { return this.#motivos; }
}

export interface PaymentGatewayAdapter {
  readonly provider: ProvedorPagamento;
  /** Exige conta própria da entidade para receber o repasse. */
  readonly exigeSubconta: boolean;
  readonly exigeEmail: boolean;
  /** O número de vezes do cartão é escolhido na página do provedor, com os juros dele, e a cobrança é uma só. */
  readonly parcelaNaPagina: boolean;
  /** Cobranças que não movem dinheiro de verdade. */
  readonly demonstracao: boolean;
  /** Reaproveita a cobrança da mesma referência, se uma tentativa anterior já a criou. */
  obterOuCriar(pedido: PedidoCobranca): Promise<CobrancaCriada>;
  /** Só nos provedores em que o aviso já traz a situação do pagamento. */
  lerAviso?(cabecalhos: IncomingHttpHeaders, corpo: Buffer): AvisoPagamento;
}
