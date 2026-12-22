import { z } from "zod";
import { criarAsaas } from "./asaas.js";
import type { PaymentGatewayAdapter } from "./pagamento.js";
import { criarSandbox } from "./sandbox.js";

const taxaSchema = z.strictObject({ fixoCentavos: z.number().int().min(0).max(100_000), percentualBps: z.number().int().min(0).max(3_000) });
const taxasSchema = z.strictObject({ pix: taxaSchema, cartao: taxaSchema });
export const pagamentosSchema = z.discriminatedUnion("provedor", [
  z.strictObject({ provedor: z.literal("SANDBOX"), segredoWebhook: z.string().min(32), taxas: taxasSchema }),
  z.strictObject({
    provedor: z.literal("ASAAS"), chaveApi: z.string().min(20), tokenWebhook: z.string().min(32), taxas: taxasSchema,
    apiUrl: z.url().refine((valor) => {
      const url = new URL(valor);
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      return (url.protocol === "https:" || (url.protocol === "http:" && local)) && !url.username && !url.password && valor === url.origin;
    }),
  }),
]);
export type ConfiguracaoPagamentos = z.infer<typeof pagamentosSchema>;
export type Pagamentos = { adapter: PaymentGatewayAdapter; taxas: ConfiguracaoPagamentos["taxas"] };

export function criarPagamentos(configuracao: ConfiguracaoPagamentos): Pagamentos {
  const adapter = configuracao.provedor === "SANDBOX" ? criarSandbox(configuracao.segredoWebhook) : criarAsaas(configuracao);
  return { adapter, taxas: configuracao.taxas };
}
