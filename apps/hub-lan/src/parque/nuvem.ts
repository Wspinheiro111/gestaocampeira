import { request } from "node:https";
import { z } from "zod";
import { v7 } from "uuid";
import { computadorConfiguradoSchema, rodeiosDoComputadorSchema, situacaoHubSchema } from "@gestao-campeira/contracts";
import type { ComputadorConfigurado, ConferenciaParque, RodeiosDoComputador, SituacaoHub } from "@gestao-campeira/contracts";
import type { Pedido } from "./configuracao.js";
import { ErroParque, PORTA_HUB } from "./sistema.js";

const recusaSchema = z.object({ erro: z.string().min(1).max(500) });
/** A nuvem respondeu, e a resposta foi não. */
export class Recusa extends ErroParque { constructor(readonly status: number, mensagem: string) { super(mensagem); } }
export class SemResposta extends ErroParque {}

async function pedir(origem: string, caminho: string, { token, corpo, limiteMs = 20_000 }: { token?: string; corpo?: object; limiteMs?: number } = {}): Promise<Response> {
  let resposta: Response;
  try {
    resposta = await fetch(new URL(caminho, origem), { method: corpo ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(limiteMs),
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(corpo ? { "content-type": "application/json" } : {}) }, ...(corpo ? { body: JSON.stringify(corpo) } : {}) });
  } catch { throw new SemResposta(`Não houve resposta de ${new URL(origem).host}. Confira a internet deste computador.`); }
  if (resposta.ok) return resposta;
  const recusa = recusaSchema.safeParse(await resposta.json().catch(() => null));
  throw new Recusa(resposta.status, recusa.success ? recusa.data.erro : `${new URL(origem).host} respondeu ${resposta.status}. Tente de novo daqui a pouco.`);
}
/** Troca o código pela identidade do computador. Repetir o mesmo pedido devolve a mesma. */
export async function pedirIdentidade({ nuvem, ...pedido }: Pedido): Promise<ComputadorConfigurado> { return computadorConfiguradoSchema.parse(await (await pedir(nuvem, "/api/v1/instalacao", { corpo: pedido })).json()); }
export type ContatoNuvem = { rodeios: RodeiosDoComputador["rodeios"]; /** Quanto o relógio daqui está adiantado em relação ao da nuvem. */ adiantadoMs: number };
export async function consultarNuvem(nuvem: string, token: string): Promise<ContatoNuvem> {
  const antes = Date.now(), resposta = await pedir(nuvem, "/api/v1/sync/rodeios", { token }), agora = (antes + Date.now()) / 2, la = Date.parse(resposta.headers.get("date") ?? "");
  return { rodeios: rodeiosDoComputadorSchema.parse(await resposta.json()).rodeios, adiantadoMs: Number.isNaN(la) ? 0 : agora - la };
}
export async function contarSituacao(nuvem: string, token: string, situacao: { maquina: string; versao: string; endereco: string | null; certificado_pem: string; conferencia: ConferenciaParque }): Promise<void> {
  await pedir(nuvem, "/api/v1/instalacao/situacao", { token, corpo: { client_mutation_id: v7(), ...situacao } });
}

/** Direto no Hub, por dentro da máquina. */
export const situacaoDoHub = async (token: string): Promise<SituacaoHub> => situacaoHubSchema.parse(await (await pedir(`http://127.0.0.1:${PORTA_HUB}`, "/api/v1/sync/situacao", { token, limiteMs: 8_000 })).json());

/** O mesmo caminho de um tablet: pelo número da rede, com HTTPS, confiando só no certificado do parque. */
export function pedirComoTablet(ip: string, caminho: string, { raiz, token, limiteMs = 10_000 }: { raiz: string; token?: string; limiteMs?: number }): Promise<{ status: number; corpo: string }> {
  return new Promise((resolver, rejeitar) => {
    const pedido = request({ host: ip, port: 443, path: caminho, ca: [raiz], agent: false, signal: AbortSignal.timeout(limiteMs), headers: token ? { authorization: `Bearer ${token}` } : {} }, (resposta) => {
      const partes: Buffer[] = [];
      resposta.on("data", (parte: Buffer) => { partes.push(parte); });
      resposta.on("error", rejeitar);
      resposta.on("end", () => { resolver({ status: resposta.statusCode ?? 0, corpo: Buffer.concat(partes).toString("utf8") }); });
    });
    pedido.on("error", rejeitar);
    pedido.end();
  });
}
