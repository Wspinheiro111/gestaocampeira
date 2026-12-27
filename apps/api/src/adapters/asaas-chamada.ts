import { z } from "zod";
import { FalhaProvedor, RecusaProvedor } from "./pagamento.js";

const erroSchema = z.object({ errors: z.array(z.object({ code: z.string().max(80), description: z.string().max(400).nullish() })) });
export type ChamarAsaas = <T>(schema: z.ZodType<T>, caminho: string, corpo?: object) => Promise<T>;

/** Fala com a API do Asaas usando a chave da plataforma. Documentação oficial: docs.asaas.com. */
export function criarChamadaAsaas({ apiUrl, chaveApi }: { apiUrl: string; chaveApi: string }): ChamarAsaas {
  return async (schema, caminho, corpo) => {
    let resposta: Response;
    try {
      resposta = await fetch(new URL(`/v3/${caminho}`, apiUrl), {
        method: corpo ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { access_token: chaveApi, "user-agent": "GestaoCampeira", accept: "application/json", ...(corpo ? { "content-type": "application/json" } : {}) },
        ...(corpo ? { body: JSON.stringify(corpo) } : {}),
      });
    } catch { throw new FalhaProvedor("Asaas sem resposta."); }
    const conteudo: unknown = await resposta.json().catch(() => null);
    if (!resposta.ok) {
      const erros = erroSchema.safeParse(conteudo).data?.errors ?? [];
      const mensagem = `Asaas recusou (${resposta.status}): ${erros.length ? erros.map(({ code }) => code).join(", ") : "sem código"}.`;
      const motivos = erros.flatMap(({ description }) => description?.trim() || []);
      throw resposta.status === 400 && motivos.length ? new RecusaProvedor(mensagem, motivos) : new FalhaProvedor(mensagem);
    }
    const lido = schema.safeParse(conteudo);
    if (!lido.success) throw new FalhaProvedor("Asaas respondeu em formato inesperado.");
    return lido.data;
  };
}
