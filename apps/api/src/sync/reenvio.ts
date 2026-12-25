import { and, asc, eq, gt, inArray, ne, or } from "drizzle-orm";
import { createSelectSchema } from "drizzle-zod";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { hub_authorities, inscricoes, local_event_store, openDatabase, pre_inscricoes_fila } from "@gestao-campeira/db";
import { repetirTransacao } from "../db/transacao.js";
import { ErroEntradas, ErroHubTrocado } from "./entradas.js";
import { ultimaSequencia } from "./snapshot.js";
import { avisoDeTroca, trocaDe, trocaNaRecusa } from "./troca-registro.js";
import type { CredenciaisHub } from "./credenciais.js";

/*
 * Uma nuvem que voltou de uma cópia de segurança não tem os últimos registros que o Hub já deu por enviados. Sem esta conferência, o próximo registro
 * chegaria fora de ordem e seria recusado para sempre. O Hub pergunta até onde a nuvem recebeu e envia de novo o que ela perdeu, com os mesmos identificadores.
 */
type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Nuvem = { cloudApiUrl: string; token: string; hubDeviceId: string; sinal: AbortSignal };
const LOTE_PREFILAS = 20;
const posicaoSchema = z.strictObject({ ultima_seq: z.number().int().nonnegative().safe() });
/** O código volta para a nuvem como estava antes de ser usado; quem o marca como usado é o registro do resgate, que vem depois. */
const prefilasSchema = z.array(createSelectSchema(pre_inscricoes_fila, { status: z.literal("AGUARDANDO_BALCAO"), inscricao_gerada_id: z.null() }).strict()).min(1).max(LOTE_PREFILAS);
export const comPrefilaSchema = z.object({ comando: z.object({ prefila_id: uuidV7Schema }) });

export function registrarReenvio(api: FastifyInstance, banco: Banco, credenciais: CredenciaisHub): void {
  const limite = { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } };
  async function identificar(request: FastifyRequest): Promise<{ tenantId: string; deviceId: string } | { status: number; erro: string }> {
    if (!credenciais.configurada) return { status: 503, erro: "Sincronização do Hub não configurada." };
    const credencial = await credenciais.porToken(request);
    if (!credencial) return { status: 401, erro: "Credencial de sincronização inválida." };
    const hub = uuidV7Schema.safeParse(request.headers["x-hub-device-id"]);
    return hub.success ? { tenantId: credencial.tenantId, deviceId: hub.data } : { status: 422, erro: "Informe a identidade do Hub." };
  }

  api.get("/api/v1/sync/posicao", limite, async (request, reply) => {
    const hub = await identificar(request);
    if ("erro" in hub) return reply.code(hub.status).send({ erro: hub.erro });
    const posicao = await banco.transaction(async (tx) => {
      const troca = await trocaDe(tx, hub.tenantId, hub.deviceId);
      return troca ? avisoDeTroca(troca) : { ultima_seq: await ultimaSequencia(tx, hub.tenantId, hub.deviceId) };
    });
    return reply.header("cache-control", "no-store").code("codigo" in posicao ? 409 : 200).send(posicao);
  });

  api.post("/api/v1/sync/prefilas/:rodeioId", limite, async (request, reply) => {
    const hub = await identificar(request);
    if ("erro" in hub) return reply.code(hub.status).send({ erro: hub.erro });
    const params = z.strictObject({ rodeioId: uuidV7Schema }).safeParse(request.params), corpo = prefilasSchema.safeParse(request.body);
    if (!params.success || !corpo.success || corpo.data.some(({ tenant_id, rodeio_id }) => tenant_id !== hub.tenantId || rodeio_id !== params.data.rodeioId)) return reply.code(422).send({ erro: "Confira os códigos de pré-fila." });
    const { rodeioId } = params.data;
    const gravadas = await repetirTransacao(() => banco.transaction(async (tx) => {
      const [autoridade] = await tx.select({ rodeio_id: hub_authorities.rodeio_id }).from(hub_authorities).where(and(eq(hub_authorities.rodeio_id, rodeioId), eq(hub_authorities.tenant_id, hub.tenantId), eq(hub_authorities.device_id, hub.deviceId)));
      if (!autoridade) return null;
      let novas = 0;
      for (const prefila of corpo.data) {
        const jaTem = await tx.$count(pre_inscricoes_fila, or(eq(pre_inscricoes_fila.id, prefila.id), and(eq(pre_inscricoes_fila.rodeio_id, rodeioId), eq(pre_inscricoes_fila.codigo_curto, prefila.codigo_curto))));
        if (jaTem) continue;
        // Código de recompra aponta a inscrição de origem. Se ela também se perdeu, chega com os registros, e o código entra na próxima tentativa.
        if (prefila.inscricao_origem_id && !await tx.$count(inscricoes, eq(inscricoes.id, prefila.inscricao_origem_id))) continue;
        await tx.insert(pre_inscricoes_fila).values(prefila);
        novas++;
      }
      return novas;
    }));
    if (gravadas === null) return reply.code(403).send({ erro: "Hub sem autoridade para este rodeio." });
    return reply.header("cache-control", "no-store").send({ gravadas });
  });
}

/** Lado do Hub: devolve à fila o que a nuvem já teve e perdeu, e diz quantos registros são. */
async function devolverRegistros(banco: Banco, nuvem: Nuvem): Promise<number> {
  const resposta = await fetch(new URL("/api/v1/sync/posicao", nuvem.cloudApiUrl), {
    headers: { authorization: `Bearer ${nuvem.token}`, "x-hub-device-id": nuvem.hubDeviceId }, redirect: "error", signal: AbortSignal.any([nuvem.sinal, AbortSignal.timeout(10_000)]) });
  if (!resposta.ok) {
    const troca = await trocaNaRecusa(resposta, nuvem.hubDeviceId);
    if (troca) throw new ErroHubTrocado(troca);
    throw new ErroEntradas(`A nuvem não informou até onde recebeu (HTTP ${resposta.status}).`);
  }
  const { ultima_seq } = posicaoSchema.parse(await resposta.json());
  const devolvidos = await repetirTransacao(() => banco.update(local_event_store).set({ sync_status: "PENDING", last_error: "A nuvem voltou de uma cópia sem este registro." })
    .where(and(eq(local_event_store.sync_status, "SENT"), gt(local_event_store.seq, ultima_seq))).returning({ seq: local_event_store.seq }));
  return devolvidos.length;
}

/** O código usado no balcão pode ter nascido na nuvem depois da última cópia. Sem ele lá, o registro do resgate nunca seria aceito. */
async function devolverPrefilas(banco: Banco, nuvem: Nuvem): Promise<void> {
  const resgates = await banco.select({ payload: local_event_store.payload_json }).from(local_event_store)
    .where(and(ne(local_event_store.sync_status, "SENT"), eq(local_event_store.event_type, "PRE_FILA_RESGATADA"))).orderBy(asc(local_event_store.seq)).limit(LOTE_PREFILAS);
  const ids = resgates.flatMap(({ payload }) => comPrefilaSchema.safeParse(JSON.parse(payload)).data?.comando.prefila_id ?? []);
  const usadas = ids.length ? await banco.select().from(pre_inscricoes_fila).where(inArray(pre_inscricoes_fila.id, ids)) : [];
  for (const rodeioId of new Set(usadas.map(({ rodeio_id }) => rodeio_id))) {
    const resposta = await fetch(new URL(`/api/v1/sync/prefilas/${rodeioId}`, nuvem.cloudApiUrl), { method: "POST",
      headers: { authorization: `Bearer ${nuvem.token}`, "x-hub-device-id": nuvem.hubDeviceId, "content-type": "application/json" }, redirect: "error", signal: AbortSignal.any([nuvem.sinal, AbortSignal.timeout(10_000)]),
      body: JSON.stringify(usadas.filter(({ rodeio_id }) => rodeio_id === rodeioId).map((prefila) => ({ ...prefila, status: "AGUARDANDO_BALCAO", inscricao_gerada_id: null }))) });
    if (!resposta.ok) throw new ErroEntradas(`A nuvem não aceitou de volta os códigos de pré-fila (HTTP ${resposta.status}).`);
  }
}

/** Diz quantos registros voltaram para a fila de envio. `recusado` conta que a nuvem acabou de recusar um envio, e pode ser por falta de um código. */
export async function devolverPerdidos(banco: Banco, nuvem: Nuvem, recusado: boolean): Promise<number> {
  const devolvidos = await devolverRegistros(banco, nuvem);
  if (devolvidos || recusado) await devolverPrefilas(banco, nuvem);
  return devolvidos;
}
