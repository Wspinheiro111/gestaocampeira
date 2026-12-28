import { z } from "zod";
import { criarAsaas } from "./asaas.js";
import { criarChamadaAsaas } from "./asaas-chamada.js";
import { criarContasAsaas } from "./asaas-contas.js";
import type { ContasAdapter } from "./contas.js";
import { criarGuarda } from "./guarda.js";
import type { Guarda } from "./guarda.js";
import { criarConsultaMercadoPago, criarMercadoPago } from "./mercado-pago.js";
import type { ConsultaPagamentos } from "./mercado-pago.js";
import { criarChamadaMercadoPago } from "./mercado-pago-chamada.js";
import { criarLigacaoMercadoPago } from "./mercado-pago-ligacao.js";
import type { LigacaoMercadoPago } from "./mercado-pago-ligacao.js";
import type { PaymentGatewayAdapter } from "./pagamento.js";
import { criarSandbox } from "./sandbox.js";

const taxaSchema = z.strictObject({ fixoCentavos: z.number().int().min(0).max(100_000), percentualBps: z.number().int().min(0).max(3_000) });
const origemSegura = z.url().refine((valor) => {
  const url = new URL(valor);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return (url.protocol === "https:" || (url.protocol === "http:" && local)) && !url.username && !url.password && valor === url.origin;
}, "Use um endereço https, sem nada depois do domínio.");
const taxasSchema = z.strictObject({
  pix: taxaSchema, cartao: taxaSchema,
  /** De 2 a 6 vezes. O padrão é a tarifa pública do Asaas; a conta com tarifa negociada informa a própria. */
  cartao_parcelado: taxaSchema.default({ fixoCentavos: 49, percentualBps: 349 }),
});
const provedorSchema = z.discriminatedUnion("provedor", [
  z.strictObject({ provedor: z.literal("SANDBOX"), segredoWebhook: z.string().min(32), taxas: taxasSchema }),
  z.strictObject({
    provedor: z.literal("ASAAS"), chaveApi: z.string().min(20, "A chave da API do Asaas está incompleta."), tokenWebhook: z.string().min(32, "ASAAS_WEBHOOK_TOKEN tem 32 caracteres ou mais."), taxas: taxasSchema,
    apiUrl: origemSegura,
    /** Endereço desta API na internet: é para onde o Asaas avisa a situação da conta de cada CTG. */ apiPublica: origemSegura,
    /** Quem o Asaas avisa quando esses avisos param de ser entregues. */ emailAvisos: z.email("ASAAS_ALERT_EMAIL é um e-mail."),
  }),
  z.strictObject({
    provedor: z.literal("MERCADO_PAGO"), clienteId: z.string().regex(/^\d{6,30}$/, "MERCADO_PAGO_CLIENT_ID é o número da aplicação (Client ID)."), clienteSegredo: z.string().min(16, "O Client Secret do Mercado Pago está incompleto."),
    segredoWebhook: z.string().min(16, "A assinatura secreta dos avisos do Mercado Pago está incompleta."), /** Fecha a autorização de cada CTG no banco. */ senhaGuarda: z.string().min(32, "MERCADO_PAGO_TOKEN_SECRET tem 32 caracteres ou mais."),
    apiUrl: origemSegura.default("https://api.mercadopago.com"), autorizacaoUrl: origemSegura.default("https://auth.mercadopago.com"),
    /** Endereço das telas: é para onde o Mercado Pago devolve o patrão e quem pagou. */ portal: origemSegura, /** Credenciais de teste: nada move dinheiro. */ teste: z.boolean().default(false), taxas: taxasSchema,
  }),
]);
/** Um provedor ou mais. Cada CTG recebe por um deles; a demonstração não se mistura com cobrança de verdade. */
export const pagamentosSchema = z.array(provedorSchema).min(1).refine((lista) => new Set(lista.map(({ provedor }) => provedor)).size === lista.length, "Cada provedor de pagamento aparece uma vez.")
  .refine((lista) => lista.length === 1 || lista.every(({ provedor }) => provedor !== "SANDBOX"), "A demonstração (SANDBOX) não funciona junto com outro provedor.");
export type ConfiguracaoProvedor = z.infer<typeof provedorSchema>;
export type MercadoPago = { /** Instalação ligada às credenciais de teste. Na de verdade, pagamento de teste não vale. */ teste: boolean; ligacao: LigacaoMercadoPago; consulta: ConsultaPagamentos; guarda: Guarda };
/** `contas`: provedor em que este sistema abre a conta do CTG e acompanha a aprovação. `mercadoPago`: o CTG já tem a conta e autoriza a cobrança em nome dele. */
export type Provedor = { adapter: PaymentGatewayAdapter; contas?: ContasAdapter; mercadoPago?: MercadoPago; taxas: ConfiguracaoProvedor["taxas"]; /** Endereço das telas, quando a página de pagamento é do provedor. */ portal: string | null };
export type Pagamentos = readonly Provedor[];

export const criarPagamentos = (configuracao: readonly ConfiguracaoProvedor[]): Pagamentos => configuracao.map(criarProvedor);
export const acharProvedor = (pagamentos: Pagamentos | undefined, nome: string | null): Provedor | undefined => pagamentos?.find(({ adapter }) => adapter.provider === nome);

function criarProvedor(configuracao: ConfiguracaoProvedor): Provedor {
  const { taxas } = configuracao;
  if (configuracao.provedor === "SANDBOX") return { adapter: criarSandbox(configuracao.segredoWebhook), taxas, portal: null };
  if (configuracao.provedor === "MERCADO_PAGO") {
    const { portal, teste } = configuracao, chamar = criarChamadaMercadoPago(configuracao.apiUrl), consulta = criarConsultaMercadoPago(chamar);
    return { adapter: criarMercadoPago({ chamar, consulta, demonstracao: teste }), mercadoPago: { teste, ligacao: criarLigacaoMercadoPago({ ...configuracao, chamar }), consulta, guarda: criarGuarda(configuracao.senhaGuarda) }, taxas, portal };
  }
  const chamar = criarChamadaAsaas(configuracao);
  return { adapter: criarAsaas({ ...configuracao, chamar }), contas: criarContasAsaas({ ...configuracao, chamar }), taxas, portal: null };
}
