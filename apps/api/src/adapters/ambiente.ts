import type { z } from "zod";
import type { pagamentosSchema } from "./index.js";

type Ambiente = Readonly<Record<string, string | undefined>>;

/** Traduz as variáveis de ambiente. Provedor em branco desliga o pagamento online; provedor incompleto impede a API de subir. */
export function lerPagamentos(env: Ambiente): z.input<typeof pagamentosSchema> | undefined {
  const provedor = env.PAYMENT_PROVIDER?.trim();
  if (!provedor) return undefined;
  const exigir = (nome: string) => {
    const valor = env[nome]?.trim();
    if (!valor) throw new Error(`Defina ${nome} para usar o provedor de pagamento ${provedor}.`);
    return valor;
  };
  const numero = (nome: string) => {
    const valor = exigir(nome);
    if (!/^\d+$/.test(valor)) throw new Error(`${nome} deve ser um número inteiro.`);
    return Number(valor);
  };
  const taxas = {
    pix: { fixoCentavos: numero("GATEWAY_PIX_FEE_CENTAVOS"), percentualBps: numero("GATEWAY_PIX_FEE_BPS") },
    cartao: { fixoCentavos: numero("GATEWAY_CARD_FEE_CENTAVOS"), percentualBps: numero("GATEWAY_CARD_FEE_BPS") },
  };
  if (provedor === "SANDBOX") {
    if (env.NODE_ENV === "production") throw new Error("O provedor SANDBOX não cobra de verdade e não pode ser usado em produção.");
    return { provedor, segredoWebhook: exigir("SANDBOX_WEBHOOK_SECRET"), taxas };
  }
  if (provedor === "ASAAS") return { provedor, apiUrl: exigir("ASAAS_API_URL"), chaveApi: exigir("ASAAS_API_KEY"), tokenWebhook: exigir("ASAAS_WEBHOOK_TOKEN"), taxas };
  throw new Error("PAYMENT_PROVIDER deve ser SANDBOX ou ASAAS.");
}

/** Lista separada por vírgulas; aceita IP, faixa CIDR e os nomes loopback, linklocal e uniquelocal. */
export function lerProxies(env: Ambiente): string[] {
  return (env.TRUSTED_PROXIES ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}
