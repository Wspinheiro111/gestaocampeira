import type { z } from "zod";
import type { emailConfigSchema } from "./email.js";
import type { erpSchema } from "./erp.js";
import type { gestaoctgConfigSchema } from "./gestaoctg.js";
import type { pagamentosSchema } from "./index.js";
import type { instalacaoSchema } from "../parque/instalacao.js";

type Ambiente = Readonly<Record<string, string | undefined>>;

/** Traduz as variáveis de ambiente. PAYMENT_PROVIDER traz um provedor ou uma lista separada por vírgula. Em branco desliga o pagamento online; provedor incompleto impede a API de subir. */
export function lerPagamentos(env: Ambiente): z.input<typeof pagamentosSchema> | undefined {
  const provedores = (env.PAYMENT_PROVIDER ?? "").split(",").map((nome) => nome.trim()).filter(Boolean);
  return provedores.length ? provedores.map((provedor) => lerProvedor(env, provedor)) : undefined;
}
function lerProvedor(env: Ambiente, provedor: string): z.input<typeof pagamentosSchema>[number] {
  const opcional = (nome: string) => env[nome]?.trim() || undefined;
  const exigir = (nome: string) => {
    const valor = opcional(nome);
    if (!valor) throw new Error(`Defina ${nome} para usar o provedor de pagamento ${provedor}.`);
    return valor;
  };
  const numero = (nome: string, padrao?: number) => {
    const valor = padrao === undefined ? exigir(nome) : opcional(nome) ?? String(padrao);
    if (!/^\d+$/.test(valor)) throw new Error(`${nome} deve ser um número inteiro.`);
    return Number(valor);
  };
  if (provedor === "MERCADO_PAGO") {
    const teste = opcional("MERCADO_PAGO_TESTE") ?? "nao";
    if (teste !== "sim" && teste !== "nao") throw new Error("MERCADO_PAGO_TESTE deve ser sim ou nao.");
    // Sem as taxas, valem as públicas para receber na hora. O parcelamento é cobrado de quem paga, na página deles.
    return { provedor, clienteId: exigir("MERCADO_PAGO_CLIENT_ID"), clienteSegredo: exigir("MERCADO_PAGO_CLIENT_SECRET"), segredoWebhook: exigir("MERCADO_PAGO_WEBHOOK_SECRET"), senhaGuarda: exigir("MERCADO_PAGO_TOKEN_SECRET"),
      portal: exigir("WEB_ORIGIN"), teste: teste === "sim", apiUrl: opcional("MERCADO_PAGO_API_URL"), autorizacaoUrl: opcional("MERCADO_PAGO_AUTH_URL"), taxas: {
        pix: { fixoCentavos: numero("MERCADO_PAGO_PIX_FEE_CENTAVOS", 0), percentualBps: numero("MERCADO_PAGO_PIX_FEE_BPS", 99) },
        cartao: { fixoCentavos: numero("MERCADO_PAGO_CARD_FEE_CENTAVOS", 0), percentualBps: numero("MERCADO_PAGO_CARD_FEE_BPS", 498) },
      } };
  }
  const taxas = {
    pix: { fixoCentavos: numero("GATEWAY_PIX_FEE_CENTAVOS"), percentualBps: numero("GATEWAY_PIX_FEE_BPS") },
    cartao: { fixoCentavos: numero("GATEWAY_CARD_FEE_CENTAVOS"), percentualBps: numero("GATEWAY_CARD_FEE_BPS") },
    // Sem as duas, vale a tarifa pública do Asaas para 2 a 6 parcelas.
    ...(opcional("GATEWAY_CARD_INSTALLMENT_FEE_CENTAVOS") || opcional("GATEWAY_CARD_INSTALLMENT_FEE_BPS")
      ? { cartao_parcelado: { fixoCentavos: numero("GATEWAY_CARD_INSTALLMENT_FEE_CENTAVOS"), percentualBps: numero("GATEWAY_CARD_INSTALLMENT_FEE_BPS") } } : {}),
  };
  if (provedor === "SANDBOX") {
    if (env.NODE_ENV === "production") throw new Error("O provedor SANDBOX não cobra de verdade e não pode ser usado em produção.");
    return { provedor, segredoWebhook: exigir("SANDBOX_WEBHOOK_SECRET"), taxas };
  }
  if (provedor === "ASAAS") return { provedor, apiUrl: exigir("ASAAS_API_URL"), chaveApi: exigir("ASAAS_API_KEY"), tokenWebhook: exigir("ASAAS_WEBHOOK_TOKEN"),
    apiPublica: exigir("PUBLIC_API_URL"), emailAvisos: exigir("ASAAS_ALERT_EMAIL"), taxas };
  throw new Error("PAYMENT_PROVIDER deve ser SANDBOX, ASAAS ou MERCADO_PAGO.");
}

/** Sem segredo não há envio ao ERP. Endereço sem segredo impede a API de subir, porque o ERP não teria como conferir quem mandou. */
export function lerErp(env: Ambiente): z.input<typeof erpSchema> | undefined {
  const urlPadrao = env.EXTERNAL_ERP_WEBHOOK_URL?.trim() || undefined, segredo = env.EXTERNAL_ERP_WEBHOOK_SECRET?.trim();
  if (segredo) return { urlPadrao, segredo };
  if (urlPadrao) throw new Error("Defina EXTERNAL_ERP_WEBHOOK_SECRET para enviar o fechamento ao ERP.");
  return undefined;
}

/** Sem as duas, o cadastro do CTG é digitado. Só uma delas impede a API de subir. */
export function lerGestaoCtg(env: Ambiente): z.input<typeof gestaoctgConfigSchema> | undefined {
  const url = env.GESTAOCTG_URL?.trim(), segredo = env.GESTAOCTG_SECRET?.trim();
  if (url && segredo) return { url, segredo };
  if (url || segredo) throw new Error("Defina GESTAOCTG_URL e GESTAOCTG_SECRET para ligar com o GestãoCTG.");
  return undefined;
}

/** Sem servidor de e-mail, quem esquece a senha pede o link à patronagem. Servidor sem remetente impede a API de subir. */
export function lerEmail(env: Ambiente): z.input<typeof emailConfigSchema> | undefined {
  const smtpUrl = env.SMTP_URL?.trim(), remetente = env.EMAIL_FROM?.trim();
  if (smtpUrl && remetente) return { smtpUrl, remetente };
  if (smtpUrl) throw new Error("Defina EMAIL_FROM com o remetente das mensagens.");
  return undefined;
}

/** Sem as duas, o computador do parque é configurado à mão. Só uma delas impede a API de subir. */
export function lerInstalacao(env: Ambiente): z.input<typeof instalacaoSchema> | undefined {
  const segredo = env.HUB_INSTALL_SECRET?.trim(), pacoteDir = env.PARQUE_PACOTE_DIR?.trim(), apiPublica = env.PUBLIC_API_URL?.trim();
  if (!segredo && !pacoteDir) return undefined;
  if (segredo && pacoteDir && apiPublica) return { segredo, pacoteDir, apiPublica };
  throw new Error("Defina HUB_INSTALL_SECRET, PARQUE_PACOTE_DIR e PUBLIC_API_URL para instalar o computador do parque com código.");
}

/** Lista separada por vírgulas; aceita IP, faixa CIDR e os nomes loopback, linklocal e uniquelocal. */
export function lerProxies(env: Ambiente): string[] {
  return (env.TRUSTED_PROXIES ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}
