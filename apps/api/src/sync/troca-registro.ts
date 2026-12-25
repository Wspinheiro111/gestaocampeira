import { and, asc, eq } from "drizzle-orm";
import { createSelectSchema } from "drizzle-zod";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { hub_substituicoes, mutation_receipts, openDatabase } from "@gestao-campeira/db";
import type { Transacao } from "../inscricoes/equipe.js";

/*
 * Quem saiu e quem entrou, quando a direção troca o computador do parque. A nuvem usa para recusar o que sair do computador antigo,
 * e avisa com um código próprio: se ele ainda estiver ligado, descobre que foi trocado e para de aceitar lançamentos.
 */
type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
export type Troca = typeof hub_substituicoes.$inferSelect;
export const avisoDeTrocaSchema = z.object({ codigo: z.literal("HUB_SUBSTITUIDO"), erro: z.string(), troca: createSelectSchema(hub_substituicoes).strict() });
export type AvisoDeTroca = z.infer<typeof avisoDeTrocaSchema>;

/** Um computador trocado não volta, nem para outro rodeio: a contagem de registros dele ficou para trás. */
export async function trocaDe(tx: Transacao, tenantId: string, deviceId: string): Promise<Troca | undefined> {
  const [troca] = await tx.select().from(hub_substituicoes).where(and(eq(hub_substituicoes.device_anterior, deviceId), eq(hub_substituicoes.tenant_id, tenantId))).orderBy(asc(hub_substituicoes.criado_em)).limit(1);
  return troca;
}

/** Diz se o computador entrou neste rodeio no lugar de outro. Para os demais rodeios ele é um Hub comum. */
export async function assumiuPorTroca(tx: Transacao, tenantId: string, rodeioId: string, deviceId: string): Promise<boolean> {
  const [troca] = await tx.select({ device: hub_substituicoes.device_novo }).from(hub_substituicoes)
    .where(and(eq(hub_substituicoes.device_novo, deviceId), eq(hub_substituicoes.rodeio_id, rodeioId), eq(hub_substituicoes.tenant_id, tenantId)));
  return troca !== undefined;
}

const HUB_TROCADO = "Este computador foi trocado por outro pela direção do rodeio. Desligue-o e use o computador novo.";
export const avisoDeTroca = (troca: Troca): AvisoDeTroca => ({
  codigo: "HUB_SUBSTITUIDO", troca, erro: HUB_TROCADO,
});

/** Lado do Hub: a troca que a nuvem informou ao recusar este computador, ou nulo quando a recusa é outra. */
export async function trocaNaRecusa(resposta: Response, hubDeviceId: string): Promise<Troca | null> {
  const aviso = avisoDeTrocaSchema.safeParse(await resposta.json().catch(() => null));
  return aviso.success && aviso.data.troca.device_anterior === hubDeviceId ? aviso.data.troca : null;
}

/** Um computador trocado lembra disso mesmo sem internet ou depois de reiniciar. */
export async function foiTrocado(banco: Pick<Banco, "select">, hubDeviceId: string): Promise<boolean> {
  const [troca] = await banco.select({ device: hub_substituicoes.device_novo }).from(hub_substituicoes).where(eq(hub_substituicoes.device_anterior, hubDeviceId)).limit(1);
  return troca !== undefined;
}

export async function lembrarTroca(banco: Banco, troca: Troca): Promise<void> {
  await banco.transaction(async (tx) => { if (!await foiTrocado(tx, troca.device_anterior)) await tx.insert(hub_substituicoes).values(troca); });
}

/** Marca o recibo de uma solicitação que o computador antigo atendeu e cuja resposta não dá para repetir. */
export const RECIBO_RECUPERADO = "recuperado:";
const JA_GRAVADO = "Este pedido já estava gravado quando o computador do parque foi trocado. Atualize a tela para ver o resultado.";
/** Continuam abertas para tirar deste computador o que não chegou à nuvem e precisa ser lançado de novo. */
const CONSULTA_NO_TROCADO = /^\/api\/v1\/(auth\/|sync\/situacao$|canchas\/[^/]+\/contingencia\/export$|rodeios\/[^/]+\/auditoria$)/;

/**
 * No computador que saiu, nada mais é lançado nem mostrado como atual. A resposta é 503 porque o pedido continua valendo: quando o computador novo
 * assumir o endereço, o tablet e as telas repetem a mesma solicitação lá. No que entrou, uma solicitação antiga ganha uma explicação que faz sentido.
 */
export function registrarGuardaDaTroca(api: FastifyInstance, banco: Banco, hubDeviceId: string | undefined): void {
  if (!hubDeviceId) return;
  api.addHook("onRequest", async (request, reply) => {
    const [caminho = ""] = request.url.split("?");
    if (CONSULTA_NO_TROCADO.test(caminho) || !await foiTrocado(banco, hubDeviceId)) return;
    return reply.header("cache-control", "no-store").code(503).send({ codigo: "HUB_SUBSTITUIDO", erro: HUB_TROCADO });
  });
  api.addHook("preSerialization", async (request, reply, resposta: unknown) => {
    if (reply.statusCode !== 409 || request.method === "GET") return resposta;
    const corpo = z.object({ client_mutation_id: uuidV7Schema }).safeParse(request.body);
    if (!corpo.success) return resposta;
    const [recibo] = await banco.select({ request_hash: mutation_receipts.request_hash }).from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, corpo.data.client_mutation_id));
    return recibo?.request_hash.startsWith(RECIBO_RECUPERADO) ? { erro: JA_GRAVADO } : resposta;
  });
}
