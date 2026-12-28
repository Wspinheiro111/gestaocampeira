import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { centavosSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { AssinaturaInvalida, AvisoIlegivel, CobrancaInexistente } from "./pagamento.js";
import type { PaymentGatewayAdapter } from "./pagamento.js";

export const CABECALHO_SANDBOX = "x-sandbox-assinatura";
export const avisoSandboxSchema = z.strictObject({
  id: z.string().min(1).max(120), sentido: z.enum(["PAGO", "ESTORNADO", "CANCELADO", "CONFERIR", "INFORMATIVO"]),
  gateway_payment_id: z.string().regex(/^sbx_[0-9a-f-]{36}$/), valor_centavos: centavosSchema, liquido_centavos: centavosSchema, disponivel: z.boolean().default(false), estornado_centavos: centavosSchema.optional(),
});

export function assinarSandbox(corpo: string | Buffer, segredo: string): string {
  return createHmac("sha256", segredo).update(corpo).digest("hex");
}

/**
 * Provedor de demonstração: não movimenta dinheiro e o código Pix não é pagável.
 * Nada aqui aprova pagamento sozinho; a confirmação só entra por aviso assinado, no mesmo caminho do provedor real.
 */
export function criarSandbox(segredo: string): PaymentGatewayAdapter {
  return {
    provider: "SANDBOX", exigeSubconta: false, exigeEmail: false, parcelaNaPagina: false, demonstracao: true,
    // O identificador deriva da referência; por isso repetir a criação devolve a mesma cobrança.
    async obterOuCriar({ referencia, metodo, parcelas: referencias, criar }) {
      if (!criar) throw new CobrancaInexistente("A demonstração não guarda cobranças.");
      const identificar = (id: string) => `sbx_${uuidV7Schema.parse(id)}`;
      const gateway_payment_id = identificar(referencia), parcelas = referencias.map(identificar);
      return metodo === "PIX"
        ? { gateway_payment_id, parcelas, pix_copia_e_cola: `DEMONSTRACAO-SEM-VALOR-${gateway_payment_id}`, url_pagamento: null }
        : { gateway_payment_id, parcelas, pix_copia_e_cola: null, url_pagamento: `https://demonstracao.invalid/pagamento/${gateway_payment_id}` };
    },
    lerAviso(cabecalhos, corpo) {
      const enviada = cabecalhos[CABECALHO_SANDBOX];
      const esperada = Buffer.from(assinarSandbox(corpo, segredo));
      const recebida = Buffer.from(typeof enviada === "string" ? enviada : "");
      if (recebida.length !== esperada.length || !timingSafeEqual(recebida, esperada)) throw new AssinaturaInvalida();
      let conteudo: unknown;
      try { conteudo = JSON.parse(corpo.toString("utf8")); } catch { throw new AvisoIlegivel(); }
      const aviso = avisoSandboxSchema.safeParse(conteudo);
      if (!aviso.success) throw new AvisoIlegivel();
      const { id, sentido, gateway_payment_id, valor_centavos, liquido_centavos, disponivel, estornado_centavos } = aviso.data;
      return { evento_id: id, tipo: `SANDBOX_${sentido}`, sentido, gateway_payment_id, referencia: gateway_payment_id.slice(4), valor_centavos, liquido_centavos, estornado_centavos: estornado_centavos ?? null, estornado_entidade_centavos: null, repasses: [], plano: null, disponivel, disponivel_em: null, divisao: null };
    },
  };
}
