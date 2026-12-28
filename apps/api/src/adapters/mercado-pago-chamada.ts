import { z } from "zod";
import { AutorizacaoRecusada, FalhaProvedor } from "./pagamento.js";

const erroSchema = z.object({ error: z.string().max(80).nullish(), cause: z.array(z.object({ code: z.union([z.string().max(80), z.number()]).nullish() })).nullish().catch(null) });
type Pedido = { acesso?: string; corpo?: object; idempotencia?: string };
export type ChamarMercadoPago = <T>(schema: z.ZodType<T>, caminho: string, pedido: Pedido) => Promise<T>;

/** O Mercado Pago respondeu que não achou o recurso, ou que ele não é desta conta. */
export class NaoEncontrado extends FalhaProvedor {}
/** O código ou a renovação da autorização não vale mais. */
export class ConcessaoRecusada extends FalhaProvedor {}

/** Fala com a API do Mercado Pago em nome de quem autorizou. Documentação oficial: mercadopago.com.br/developers. */
export function criarChamadaMercadoPago(apiUrl: string): ChamarMercadoPago {
  return async (schema, caminho, { acesso, corpo, idempotencia }) => {
    let resposta: Response;
    try {
      resposta = await fetch(new URL(`/${caminho}`, apiUrl), {
        method: corpo ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { "user-agent": "GestaoCampeira", accept: "application/json", ...(acesso ? { authorization: `Bearer ${acesso}` } : {}), ...(corpo ? { "content-type": "application/json" } : {}), ...(idempotencia ? { "x-idempotency-key": idempotencia } : {}) },
        ...(corpo ? { body: JSON.stringify(corpo) } : {}),
      });
    } catch { throw new FalhaProvedor("Mercado Pago sem resposta."); }
    const conteudo: unknown = await resposta.json().catch(() => null);
    if (!resposta.ok) {
      // A mensagem deles pode repetir o que a pessoa digitou: só os códigos seguem adiante.
      const lido = erroSchema.safeParse(conteudo).data, codigos = [lido?.error, ...(lido?.cause ?? []).map(({ code }) => code)].filter((codigo) => codigo !== null && codigo !== undefined && /^[\w.-]+$/.test(String(codigo)));
      const mensagem = `Mercado Pago recusou (${resposta.status}): ${codigos.join(", ") || "sem código"}.`;
      if (lido?.error === "invalid_grant") throw new ConcessaoRecusada(mensagem);
      if (resposta.status === 401) throw acesso ? new AutorizacaoRecusada(mensagem) : new FalhaProvedor(mensagem);
      throw resposta.status === 404 ? new NaoEncontrado(mensagem) : new FalhaProvedor(mensagem);
    }
    const aceito = schema.safeParse(conteudo);
    if (!aceito.success) throw new FalhaProvedor("Mercado Pago respondeu em formato inesperado.");
    return aceito.data;
  };
}
