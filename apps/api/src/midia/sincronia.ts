import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { CanchaEventEnvelope } from "@gestao-campeira/contracts";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { hub_sync_receipts, julgamentos, openDatabase, rodeios } from "@gestao-campeira/db";
import { configuracaoMidia } from "./configuracao.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
/** Eventos que mudam o rodeio inteiro, e não uma cancha. */
const DO_RODEIO = new Set<string>(["OPERACAO_ENCERRADA", "CREDITOS_CHUVA_CONVERTIDOS_PIN"]);
const desfeitoSchema = z.object({ julgamento_id: uuidV7Schema });

/**
 * Avisa as telas da nuvem depois que um lote do Hub foi gravado. Vários eventos da mesma cancha viram um aviso só.
 * Falhar aqui não pode desfazer nem repetir a sincronização: as telas também consultam sozinhas.
 */
export async function avisarLote(api: FastifyInstance, banco: Banco, eventos: readonly CanchaEventEnvelope[]): Promise<void> {
  try {
    const revisadas = new Set<string>(), agendar = new Map<string, string>(), avisar = new Set<string>(), inteiros = new Set<string>();
    const atrasos = new Map<string, number>();
    const atrasoDo = async (rodeioId: string) => {
      const guardado = atrasos.get(rodeioId);
      if (guardado !== undefined) return guardado;
      const [rodeio] = await banco.select({ config: rodeios.config_midia_json }).from(rodeios).where(eq(rodeios.id, rodeioId));
      const atraso = configuracaoMidia(rodeio?.config ?? "").broadcastDelayMs;
      atrasos.set(rodeioId, atraso);
      return atraso;
    };
    for (const evento of eventos) {
      if (DO_RODEIO.has(evento.event_type)) { inteiros.add(evento.rodeio_id); continue; }
      if (!evento.cancha_id) continue;
      avisar.add(evento.cancha_id);
      if (evento.event_type === "JULGAMENTO_REGISTRADO") agendar.set(evento.cancha_id, evento.rodeio_id);
      if (evento.event_type === "JULGAMENTO_REVISADO") revisadas.add(evento.cancha_id);
      const desfeito = evento.event_type === "JULGAMENTO_DESFEITO" ? desfeitoSchema.safeParse(evento.payload) : null;
      if (!desfeito?.success) continue;
      const [original] = await banco.select({ quando: hub_sync_receipts.received_at }).from(julgamentos).innerJoin(hub_sync_receipts, eq(hub_sync_receipts.client_mutation_id, julgamentos.client_mutation_id))
        .where(and(eq(julgamentos.id, desfeito.data.julgamento_id), eq(julgamentos.tenant_id, evento.tenant_id)));
      // O público só precisa do selo de correção se chegou a ver o resultado retirado.
      if (original && Date.parse(original.quando) + await atrasoDo(evento.rodeio_id) <= Date.now()) revisadas.add(evento.cancha_id);
    }
    for (const canchaId of avisar) api.midia.avisar(canchaId, revisadas.has(canchaId));
    for (const [canchaId, rodeioId] of agendar) api.midia.agendar(canchaId, await atrasoDo(rodeioId));
    for (const rodeioId of inteiros) await api.midia.avisarRodeio(rodeioId);
  } catch { api.log.error("Não foi possível avisar as telas públicas sobre a sincronização."); }
}
