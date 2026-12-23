import type { FastifyInstance } from "fastify";
import { openDatabase, rodeios } from "@gestao-campeira/db";

/*
 * O computador do parque pode estar ligado antes de ter o rodeio: no dia da instalação, ou no meio da prova, quando entra no lugar do que se perdeu.
 * Nesse intervalo nenhuma tela pode concluir que a sessão ou a cancha não existem. A resposta é 503: o tablet guarda a armada, as telas esperam e
 * todos seguem de onde estavam assim que o rodeio chega.
 */
type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
/** A própria carga e as provas do equipamento acontecem com o banco vazio. */
const ANTES_DO_RODEIO = /^\/api\/v1\/(sync|preflight)\//;
const HUB_VAZIO = "O computador do parque ainda está sem o rodeio. Aguarde a organização carregar e tente de novo.";

/** Rodeio não sai do banco: depois do primeiro, não é preciso perguntar outra vez. */
export function conferirHubVazio(banco: Banco): () => Promise<boolean> {
  let temRodeio = false;
  return async () => {
    if (!temRodeio) temRodeio = (await banco.select({ id: rodeios.id }).from(rodeios).limit(1)).length > 0;
    return !temRodeio;
  };
}

export function registrarGuardaDoHubVazio(api: FastifyInstance, vazio: () => Promise<boolean>): void {
  api.addHook("onRequest", async (request, reply) => {
    const [caminho = ""] = request.url.split("?");
    // Endereço que não existe no Hub, como os da nuvem, continua não existindo com ou sem rodeio.
    if (request.is404 || !caminho.startsWith("/api/v1/") || ANTES_DO_RODEIO.test(caminho) || !await vazio()) return;
    return reply.header("cache-control", "no-store").code(503).send({ codigo: "HUB_SEM_RODEIO", erro: HUB_VAZIO });
  });
}
