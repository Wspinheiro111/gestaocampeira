import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import type { ChamarMercadoPago } from "./mercado-pago-chamada.js";
import { AssinaturaInvalida, AvisoIlegivel } from "./pagamento.js";

// Documentação oficial: mercadopago.com.br/developers (OAuth com PKCE, renovação do token, assinatura dos webhooks).
export type Autorizacao = { acesso: string; renovacao: string; expira_em: string; /** Número da conta que autorizou. */ conta: string };
export type Notificacao = { tipo: "PAGAMENTO"; conta: string; pagamento: string } | { tipo: "DESLIGADA"; conta: string } | { tipo: "OUTRA" };
export type LigacaoMercadoPago = {
  /** Página em que o patrão autoriza. O pedido vai assinado no `state` e volta igual. */
  endereco(pedidoId: string): string;
  /** O pedido que este `state` representa, ou nulo se não foi assinado aqui. */
  lerEstado(estado: string): string | null;
  trocarCodigo(pedidoId: string, codigo: string): Promise<Autorizacao>;
  renovar(renovacao: string): Promise<Autorizacao>;
  /** E-mail da conta, só para o patrão reconhecer qual ligou. */
  lerEmail(acesso: string): Promise<string | null>;
  lerNotificacao(cabecalhos: IncomingHttpHeaders, consulta: unknown, corpo: Buffer): Notificacao;
};
type Configuracao = { chamar: ChamarMercadoPago; autorizacaoUrl: string; clienteId: string; clienteSegredo: string; segredoWebhook: string; portal: string; teste: boolean };

/** Página do painel que recebe o patrão de volta. É o endereço cadastrado na aplicação do Mercado Pago. */
export const CAMINHO_RETORNO = "/painel/ctg/mercado-pago";
const idSchema = z.union([z.number().int().positive(), z.string().regex(/^\d{1,30}$/)]).transform(String);
const tokenSchema = z.object({ access_token: z.string().min(10).max(2_000), refresh_token: z.string().min(10).max(2_000), expires_in: z.number().int().positive(), user_id: idSchema });
const pessoaSchema = z.object({ email: z.email().max(254).nullish().catch(null) });
const consultaSchema = z.object({ "data.id": z.string().max(100).optional() });
const corpoSchema = z.object({ type: z.string().max(80).nullish(), action: z.string().max(120).nullish(), user_id: idSchema.nullish(), live_mode: z.boolean().nullish(), data: z.object({ id: z.union([z.number(), z.string().max(100)]).transform(String).nullish() }).nullish() });

export function criarLigacaoMercadoPago({ chamar, autorizacaoUrl, clienteId, clienteSegredo, segredoWebhook, portal, teste }: Configuracao): LigacaoMercadoPago {
  const redirect_uri = `${portal}${CAMINHO_RETORNO}`;
  const assinar = (assunto: string, id: string) => createHmac("sha256", clienteSegredo).update(`${assunto}:${id}`).digest("base64url");
  const iguais = (a: string, b: string) => { const esperado = Buffer.from(a), recebido = Buffer.from(b); return esperado.length === recebido.length && timingSafeEqual(esperado, recebido); };
  // Derivada do pedido: não precisa ser guardada, e só este servidor a conhece.
  const verificador = (id: string) => assinar("pkce", id);
  async function pedirToken(corpo: object): Promise<Autorizacao> {
    const { access_token, refresh_token, expires_in, user_id } = await chamar(tokenSchema, "oauth/token", { corpo: { client_id: clienteId, client_secret: clienteSegredo, ...corpo, ...(teste ? { test_token: true } : {}) } });
    return { acesso: access_token, renovacao: refresh_token, expira_em: new Date(Date.now() + expires_in * 1_000).toISOString(), conta: user_id };
  }
  return {
    endereco: (id) => `${autorizacaoUrl}/authorization?${new URLSearchParams({ client_id: clienteId, response_type: "code", platform_id: "mp", state: `${id}.${assinar("pedido", id)}`, redirect_uri,
      code_challenge: createHash("sha256").update(verificador(id)).digest("base64url"), code_challenge_method: "S256" })}`,
    lerEstado(estado) {
      const [id = "", selo = "", ...resto] = estado.split(".");
      return !resto.length && uuidV7Schema.safeParse(id).success && iguais(assinar("pedido", id), selo) ? id : null;
    },
    trocarCodigo: (id, code) => pedirToken({ grant_type: "authorization_code", code, redirect_uri, code_verifier: verificador(id) }),
    renovar: (refresh_token) => pedirToken({ grant_type: "refresh_token", refresh_token }),
    lerEmail: async (acesso) => (await chamar(pessoaSchema, "users/me", { acesso })).email ?? null,
    lerNotificacao(cabecalhos, consulta, bytes) {
      const cabecalho = (nome: string) => { const valor = cabecalhos[nome]; return typeof valor === "string" ? valor : ""; };
      const partes = new Map(cabecalho("x-signature").split(",").map((parte): [string, string] => { const [nome = "", valor = ""] = parte.split("="); return [nome.trim(), valor.trim()]; }));
      const id = consultaSchema.safeParse(consulta).data?.["data.id"]?.toLowerCase(), pedido = cabecalho("x-request-id"), ts = partes.get("ts");
      // Parte que não veio no aviso também não entra no texto assinado.
      const texto = `${id ? `id:${id};` : ""}${pedido ? `request-id:${pedido};` : ""}${ts ? `ts:${ts};` : ""}`;
      if (!ts || !iguais(createHmac("sha256", segredoWebhook).update(texto).digest("hex"), partes.get("v1") ?? "")) throw new AssinaturaInvalida();
      let conteudo: unknown;
      try { conteudo = JSON.parse(bytes.toString("utf8")); } catch { throw new AvisoIlegivel(); }
      const lido = corpoSchema.safeParse(conteudo);
      if (!lido.success) throw new AvisoIlegivel();
      const { type, action, user_id, live_mode } = lido.data;
      if (!user_id) return { tipo: "OUTRA" };
      if (action === "application.deauthorized") return { tipo: "DESLIGADA", conta: user_id };
      // O número do pagamento vem do endereço, que é a parte assinada. O aviso de teste só vale na instalação de teste.
      return type === "payment" && id && /^\d{1,30}$/.test(id) && (teste || live_mode !== false) ? { tipo: "PAGAMENTO", conta: user_id, pagamento: id } : { tipo: "OUTRA" };
    },
  };
}
