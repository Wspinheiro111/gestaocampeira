import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { ErroEntradas, receberEntradas } from "@gestao-campeira/api/entradas";
import { canchaEventEnvelopeSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { local_event_store, openDatabase } from "@gestao-campeira/db";

const retornoSchema = z.strictObject({
  recebidos: z.array(z.strictObject({ client_mutation_id: uuidV7Schema, seq: z.number().int().positive() })),
});
const configuracaoSchema = z.object({
  databaseUrl: z.string().startsWith("file:"),
  cloudApiUrl: z.url().refine((valor) => {
    const url = new URL(valor);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return (url.protocol === "https:" || (url.protocol === "http:" && local)) && !url.username && !url.password && valor === url.origin;
  }),
  token: z.string().min(32),
  hubDeviceId: uuidV7Schema,
  intervaloMs: z.number().int().min(100).max(300_000).default(2500),
});
export type ConfiguracaoSync = z.input<typeof configuracaoSchema>;

export async function criarWorkerSync(entrada: ConfiguracaoSync) {
  const config = configuracaoSchema.parse(entrada);
  const { db, client } = await openDatabase({ url: config.databaseUrl });
  const encerramento = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let emAndamento: Promise<number> | undefined;
  let iniciado = false;
  let falhaDeLeitura: string | undefined;

  async function processar(): Promise<number> {
    const candidatos = await db.select().from(local_event_store)
      .where(inArray(local_event_store.sync_status, ["PENDING", "FAILED"]))
      .orderBy(asc(local_event_store.seq)).limit(20);
    if (!candidatos.length) return 0;
    const pendentes: typeof candidatos = [];
    try {
      const eventos: Array<z.infer<typeof canchaEventEnvelopeSchema> & { seq: number }> = [];
      let tamanho = 2;
      for (const item of candidatos) {
        let evento;
        try {
          evento = canchaEventEnvelopeSchema.extend({ seq: z.number().int().positive().safe() }).parse({
            seq: item.seq, client_mutation_id: item.client_mutation_id, tenant_id: item.tenant_id, rodeio_id: item.rodeio_id,
            ...(item.cancha_id ? { cancha_id: item.cancha_id } : {}), device_id: item.device_id, actor_user_id: item.actor_user_id,
            event_type: item.event_type, occurred_at: item.occurred_at, payload: JSON.parse(item.payload_json),
          });
        } catch (erro) {
          if (eventos.length) break;
          pendentes.push(item);
          throw erro;
        }
        const bytes = Buffer.byteLength(JSON.stringify(evento), "utf8") + (eventos.length ? 1 : 0);
        if (tamanho + bytes > 120 * 1024) {
          if (eventos.length) break;
          pendentes.push(item);
          throw new Error("O evento excede o tamanho aceito pela nuvem.");
        }
        tamanho += bytes;
        eventos.push(evento);
        pendentes.push(item);
      }
      const resposta = await fetch(new URL("/api/v1/sync/events", config.cloudApiUrl), {
        method: "POST",
        headers: { authorization: `Bearer ${config.token}`, "x-hub-device-id": config.hubDeviceId, "content-type": "application/json" },
        body: JSON.stringify(eventos), redirect: "error",
        signal: AbortSignal.any([encerramento.signal, AbortSignal.timeout(10_000)]),
      });
      if (!resposta.ok) throw new Error(`Nuvem recusou o lote (HTTP ${resposta.status}).`);
      const dados = retornoSchema.parse(await resposta.json());
      if (dados.recebidos.length !== pendentes.length || dados.recebidos.some((ack, indice) =>
        ack.seq !== pendentes[indice]?.seq || ack.client_mutation_id !== pendentes[indice]?.client_mutation_id)) {
        throw new Error("A confirmação da nuvem não corresponde ao lote enviado.");
      }
      const agora = new Date().toISOString();
      await db.transaction(async (tx) => {
        for (const evento of pendentes) {
          await tx.update(local_event_store).set({
            sync_status: "SENT", sent_at: agora, attempts: sql`${local_event_store.attempts} + 1`, last_error: null,
          }).where(andamento(evento.seq));
        }
      });
      return pendentes.length;
    } catch (erro) {
      if (encerramento.signal.aborted) return 0;
      const motivo = erro instanceof Error && (/^Nuvem recusou o lote \(HTTP \d+\)\.$/.test(erro.message)
        || erro.message === "O evento excede o tamanho aceito pela nuvem.")
        ? erro.message : "Falha de conexão ou confirmação da nuvem.";
      await db.transaction(async (tx) => {
        for (const evento of pendentes) {
          await tx.update(local_event_store).set({
            sync_status: "FAILED", attempts: sql`${local_event_store.attempts} + 1`, last_error: motivo,
          }).where(andamento(evento.seq));
        }
      });
      return 0;
    }
  }

  /** Pré-filas e pagamentos que nasceram na nuvem. Uma falha aqui nunca segura o envio dos eventos, e o log só repete quando o motivo muda. */
  async function receber(): Promise<void> {
    try {
      await receberEntradas(db, { cloudApiUrl: config.cloudApiUrl, token: config.token, hubDeviceId: config.hubDeviceId, sinal: encerramento.signal });
      falhaDeLeitura = undefined;
    } catch (erro) {
      if (encerramento.signal.aborted) return;
      const motivo = erro instanceof ErroEntradas ? erro.message : "Falha de conexão ou resposta inválida da nuvem.";
      if (motivo !== falhaDeLeitura) console.error(`Leitura de pré-filas e pagamentos online interrompida: ${motivo}`);
      falhaDeLeitura = motivo;
    }
  }

  function andamento(seq: number) {
    return and(eq(local_event_store.seq, seq), inArray(local_event_store.sync_status, ["PENDING", "FAILED"]));
  }

  function executarUmaVez(): Promise<number> {
    if (encerramento.signal.aborted) throw new Error("O sincronizador está encerrado.");
    if (!emAndamento) emAndamento = processar().finally(receber).finally(() => { emAndamento = undefined; });
    return emAndamento;
  }

  function iniciar(): void {
    if (iniciado || encerramento.signal.aborted) return;
    iniciado = true;
    const ciclo = async () => {
      try { await executarUmaVez(); }
      catch { console.error("Falha ao acessar o banco local da sincronização."); }
      finally {
        if (!encerramento.signal.aborted) timer = setTimeout(() => { void ciclo(); }, config.intervaloMs);
      }
    };
    void ciclo();
  }

  async function parar(): Promise<void> {
    encerramento.abort();
    if (timer) clearTimeout(timer);
    try { await emAndamento; }
    finally { client.close(); }
  }
  return { executarUmaVez, iniciar, parar };
}
