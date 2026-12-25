import type { FastifyCorsOptions } from "@fastify/cors";
import { and, eq, isNull } from "drizzle-orm";
import { enderecoParqueSchema } from "@gestao-campeira/contracts";
import { computadores_parque } from "@gestao-campeira/db";
import type { Banco } from "../rodeios/mutacao.js";

/**
 * As telas do parque também falam com a nuvem: no pré-voo, a mesma página conversa com os dois. Só entra o endereço que um computador instalado registrou.
 * Dois parques podem ter o mesmo número na rede deles, e tudo bem: isto só deixa o navegador perguntar; quem responde continua exigindo a sessão.
 */
export function origemDoParque(banco: Banco, webOrigin: string): FastifyCorsOptions["origin"] {
  const conhecida = async (origem: string) => {
    if (!enderecoParqueSchema.safeParse(origem).success) return false;
    const [computador] = await banco.select({ device_id: computadores_parque.device_id }).from(computadores_parque).where(and(eq(computadores_parque.endereco, origem), isNull(computadores_parque.retirado_em))).limit(1);
    return computador !== undefined;
  };
  return (origem, responder) => {
    if (!origem || origem === webOrigin) { responder(null, webOrigin); return; }
    conhecida(origem).then((aceita) => { responder(null, aceita ? origem : false); }, (erro: unknown) => { responder(erro instanceof Error ? erro : new Error("Falha ao conferir a origem."), false); });
  };
}
