import type { FastifyInstance } from "fastify";
import type { openDatabase } from "@gestao-campeira/db";
import { migracaoDoBanco, migracaoDoPrograma } from "./migracoes.js";

/**
 * Diz se a nuvem está em condições de atender: o banco responde e está na versão deste programa. Quem pergunta é o próprio servidor, antes de abrir
 * as portas para uma versão nova, e o vigia, de minuto em minuto. A resposta é pública e por isso não conta nada além de sim ou não.
 */
export function registrarSaude(api: FastifyInstance, client: Awaited<ReturnType<typeof openDatabase>>["client"]): void {
  let esperada: Promise<number> | undefined;
  api.get("/api/v1/saude", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    try {
      esperada ??= migracaoDoPrograma();
      const [banco, programa] = await Promise.all([migracaoDoBanco(client), esperada]);
      if (banco === programa) return { situacao: "OK" };
      request.log.error({ banco, programa }, "O banco não está na versão deste programa");
    } catch (erro) { esperada = undefined; request.log.error({ err: erro }, "O banco da nuvem não respondeu"); }
    return reply.code(503).send({ situacao: "FALHA" });
  });
}
