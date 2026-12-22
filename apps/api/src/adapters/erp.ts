import { createHmac } from "node:crypto";
import { z } from "zod";

const LOCAIS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];
/** O endereço padrão da instalação aceita a própria máquina, para teste. O que a entidade cadastra, não. */
const enderecoSchema = (aceitaLocal: boolean) => z.url({ abort: true }).max(2_000).refine((valor) => {
  const { protocol, hostname, username, password } = new URL(valor);
  const local = LOCAIS.includes(hostname);
  return !username && !password && (local ? aceitaLocal && ["https:", "http:"].includes(protocol) : protocol === "https:");
}, "O endereço do ERP deve usar HTTPS.");
export const erpSchema = z.strictObject({ urlPadrao: enderecoSchema(true).optional(), segredo: z.string().min(32) });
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

export function criarErp({ urlPadrao, segredo }: ConfiguracaoErp): ErpWebhookAdapter {
  return {
    aceita: (urlDaEntidade) => Boolean(urlDaEntidade ?? urlPadrao),
    async enviar(urlDaEntidade, { id, enviado_em, conteudo }) {
      const destino = urlDaEntidade === null ? urlPadrao : enderecoSchema(false).safeParse(urlDaEntidade).data;
      if (!destino) throw new FalhaErp("O endereço do ERP cadastrado para a entidade não é válido. Use um endereço HTTPS.");
      const corpo = JSON.stringify(conteudo), segundos = String(Math.floor(Date.parse(enviado_em) / 1_000));
      let resposta: Response;
      try {
        resposta = await fetch(destino, { method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000), body: corpo,
          headers: { "content-type": "application/json", "user-agent": "GestaoCampeira", "webhook-id": id, "webhook-timestamp": segundos, "webhook-signature": assinarErp(segredo, id, segundos, corpo) } });
      } catch { throw new FalhaErp("Não foi possível falar com o ERP."); }
      await resposta.body?.cancel();
      if (!resposta.ok) throw new FalhaErp(`O ERP recusou o envio (HTTP ${resposta.status}).`);
    },
  };
}
