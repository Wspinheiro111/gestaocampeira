import { createHmac } from "node:crypto";
import { z } from "zod";
import { enviarParaFora, servidorExterno } from "./rede.js";

const LOCAIS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];
/** Quem instala escolhe o endereço padrão, que pode ser a própria máquina ou um ERP da rede. */
const enderecoPadraoSchema = z.url({ abort: true }).max(2_000).refine((valor) => {
  const { protocol, hostname, username, password } = new URL(valor);
  return !username && !password && (protocol === "https:" || (protocol === "http:" && LOCAIS.includes(hostname)));
}, "O endereço do ERP deve usar HTTPS.");
/** O endereço cadastrado pela entidade só alcança a internet: a nuvem não pode servir de porta para a rede interna. */
export function enderecoErpValido(valor: string): boolean {
  const url = valor.length <= 2_000 && URL.canParse(valor) ? new URL(valor) : null;
  return url?.protocol === "https:" && !url.username && !url.password && servidorExterno(url.hostname);
}
export const servidorErp = (valor: string | null) => valor && URL.canParse(valor) ? new URL(valor).hostname : null;
export const erpSchema = z.strictObject({ urlPadrao: enderecoPadraoSchema.optional(), segredo: z.string().min(32, "EXTERNAL_ERP_WEBHOOK_SECRET tem 32 caracteres ou mais.") });
export type ConfiguracaoErp = z.infer<typeof erpSchema>;

export type EnvioErp = { id: string; enviado_em: string; conteudo: object };
/** Falha no envio. A mensagem não traz o endereço nem a resposta do outro sistema. */
export class FalhaErp extends Error {}
export interface ErpWebhookAdapter {
  /** Falso quando não há para onde mandar: a entidade não tem endereço próprio e a instalação não tem um padrão. */
  aceita(urlDaEntidade: string | null): boolean;
  enviar(urlDaEntidade: string | null, envio: EnvioErp): Promise<void>;
}

/** Assinatura no formato Standard Webhooks (standardwebhooks.com): cobre identificador, horário e corpo. */
export function assinarErp(segredo: string, id: string, segundos: string, corpo: string): string {
  return `v1,${createHmac("sha256", segredo).update(`${id}.${segundos}.${corpo}`).digest("base64")}`;
}

const PRAZO_MS = 15_000;
async function enviarAoPadrao(destino: string, corpo: string, headers: Record<string, string>): Promise<number> {
  const resposta = await fetch(destino, { method: "POST", redirect: "error", signal: AbortSignal.timeout(PRAZO_MS), body: corpo, headers });
  await resposta.body?.cancel();
  return resposta.status;
}

export function criarErp({ urlPadrao, segredo }: ConfiguracaoErp): ErpWebhookAdapter {
  return {
    aceita: (urlDaEntidade) => Boolean(urlDaEntidade ?? urlPadrao),
    async enviar(urlDaEntidade, { id, enviado_em, conteudo }) {
      const destino = urlDaEntidade ?? urlPadrao;
      if (!destino || (urlDaEntidade !== null && !enderecoErpValido(urlDaEntidade))) throw new FalhaErp("O endereço do ERP cadastrado para a entidade não é válido. Use um endereço HTTPS.");
      const corpo = JSON.stringify(conteudo), segundos = String(Math.floor(Date.parse(enviado_em) / 1_000));
      const headers = { "content-type": "application/json", "user-agent": "GestaoCampeira", "webhook-id": id, "webhook-timestamp": segundos, "webhook-signature": assinarErp(segredo, id, segundos, corpo) };
      let status: number;
      try { status = urlDaEntidade === null ? await enviarAoPadrao(destino, corpo, headers) : await enviarParaFora(destino, corpo, headers, PRAZO_MS); }
      catch { throw new FalhaErp("Não foi possível falar com o ERP."); }
      if (status < 200 || status > 299) throw new FalhaErp(`O ERP recusou o envio (HTTP ${status}).`);
    },
  };
}
