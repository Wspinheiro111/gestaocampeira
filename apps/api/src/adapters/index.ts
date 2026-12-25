import { z } from "zod";
import { criarAsaas } from "./asaas.js";
import { criarChamadaAsaas } from "./asaas-chamada.js";
import { criarContasAsaas } from "./asaas-contas.js";
import type { ContasAdapter } from "./contas.js";
import type { PaymentGatewayAdapter } from "./pagamento.js";
import { criarSandbox } from "./sandbox.js";

const taxaSchema = z.strictObject({ fixoCentavos: z.number().int().min(0).max(100_000), percentualBps: z.number().int().min(0).max(3_000) });
const origemSegura = z.url().refine((valor) => {
  const url = new URL(valor);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return (url.protocol === "https:" || (url.protocol === "http:" && local)) && !url.username && !url.password && valor === url.origin;
});
const taxasSchema = z.strictObject({ pix: taxaSchema, cartao: taxaSchema });
export const pagamentosSchema = z.discriminatedUnion("provedor", [
  z.strictObject({ provedor: z.literal("SANDBOX"), segredoWebhook: z.string().min(32), taxas: taxasSchema }),
  z.strictObject({
    provedor: z.literal("ASAAS"), chaveApi: z.string().min(20), tokenWebhook: z.string().min(32), taxas: taxasSchema,
    apiUrl: origemSegura,
    /** Endereço desta API na internet: é para onde o Asaas avisa a situação da conta de cada CTG. */ apiPublica: origemSegura,
    /** Quem o Asaas avisa quando esses avisos param de ser entregues. */ emailAvisos: z.email(),
  }),
]);
export type ConfiguracaoPagamentos = z.infer<typeof pagamentosSchema>;
/** `contas` só existe no provedor que deposita a parte da entidade direto na conta dela. */
export type Pagamentos = { adapter: PaymentGatewayAdapter; contas?: ContasAdapter; taxas: ConfiguracaoPagamentos["taxas"] };

export function criarPagamentos(configuracao: ConfiguracaoPagamentos): Pagamentos {
  const { taxas } = configuracao;
  if (configuracao.provedor === "SANDBOX") return { adapter: criarSandbox(configuracao.segredoWebhook), taxas };
  const chamar = criarChamadaAsaas(configuracao);
  return { adapter: criarAsaas({ ...configuracao, chamar }), contas: criarContasAsaas({ ...configuracao, chamar }), taxas };
}
