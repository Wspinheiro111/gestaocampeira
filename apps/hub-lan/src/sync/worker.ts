import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { ErroEntradas, ErroHubTrocado, receberEntradas, recusaDefinitiva } from "@gestao-campeira/api/entradas";
import { devolverPerdidos } from "@gestao-campeira/api/reenvio";
import { foiTrocado, lembrarTroca, trocaNaRecusa } from "@gestao-campeira/api/troca";
import type { ContatoNuvem } from "@gestao-campeira/api";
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
/** Com o intervalo padrão, uma pergunta por minuto. Entre elas, uma nuvem que perdeu registros só faz o envio esperar. */
const CICLOS_ENTRE_CONFERENCIAS = 24;

/** Falha que repetir não resolve: a nuvem não aceitou, ou o próprio evento não pode ser enviado. */
class EnvioRecusado extends Error {}

/** `aoConcluirCiclo` recebe o resultado de cada ciclo que de fato falou com a nuvem, ou tentou. */
export async function criarWorkerSync(entrada: ConfiguracaoSync, aoConcluirCiclo?: (contato: ContatoNuvem) => Promise<void>) {
  const config = configuracaoSchema.parse(entrada);
  const { db, client } = await openDatabase({ url: config.databaseUrl });
  const encerramento = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let emAndamento: Promise<number> | undefined;
  let iniciado = false;
  let falhaDeLeitura: string | undefined;
  let envio: ContatoNuvem["modo"] | undefined;
  let leitura: ContatoNuvem["modo"] | undefined;
  let trocado = false;
  let ciclosAteConferir = 0;
  let falhaDeConferencia: string | undefined;
  const equipes: NonNullable<Parameters<typeof receberEntradas>[1]["equipes"]> = new Map();

  async function processar(): Promise<number> {
    envio = undefined;
    // Trocado por outro computador, este nunca mais envia. O que ficou para trás continua guardado aqui, para ser conferido e lançado no novo.
    trocado ||= await foiTrocado(db, config.hubDeviceId);
    if (trocado) { envio = "SUBSTITUIDO"; return 0; }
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
          throw new EnvioRecusado("O evento gravado no Hub é inválido.", { cause: erro });
        }
        const bytes = Buffer.byteLength(JSON.stringify(evento), "utf8") + (eventos.length ? 1 : 0);
        if (tamanho + bytes > 120 * 1024) {
          if (eventos.length) break;
          pendentes.push(item);
          throw new EnvioRecusado("O evento excede o tamanho aceito pela nuvem.");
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
      if (!resposta.ok) {
        const troca = await trocaNaRecusa(resposta, config.hubDeviceId);
        if (troca) { await lembrarTroca(db, troca); trocado = true; throw new EnvioRecusado("Este computador foi trocado por outro antes deste envio."); }
        const recusa = `Nuvem recusou o lote (HTTP ${resposta.status}).`;
        throw recusaDefinitiva(resposta.status) ? new EnvioRecusado(recusa) : new Error(recusa);
      }
      const dados = retornoSchema.parse(await resposta.json());
      if (dados.recebidos.length !== pendentes.length || dados.recebidos.some((ack, indice) =>
        ack.seq !== pendentes[indice]?.seq || ack.client_mutation_id !== pendentes[indice]?.client_mutation_id)) {
        throw new EnvioRecusado("A confirmação da nuvem não corresponde ao lote enviado.");
      }
      const agora = new Date().toISOString();
      await db.transaction(async (tx) => {
        for (const evento of pendentes) {
          await tx.update(local_event_store).set({
            sync_status: "SENT", sent_at: agora, attempts: sql`${local_event_store.attempts} + 1`, last_error: null,
          }).where(andamento(evento.seq));
        }
      });
      envio = "ONLINE";
      return pendentes.length;
    } catch (erro) {
      if (encerramento.signal.aborted) return 0;
      envio = trocado ? "SUBSTITUIDO" : erro instanceof EnvioRecusado ? "RECUSADO" : "OFFLINE";
      const motivo = erro instanceof EnvioRecusado || (erro instanceof Error && /^Nuvem recusou o lote \(HTTP \d+\)\.$/.test(erro.message))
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

  /** Sem nada para enviar, ou com o envio recusado, confere se a nuvem ainda tem tudo o que já recebeu daqui. Quem avisa sobre a conexão são o envio e a leitura. */
  async function conferir(): Promise<void> {
    if (trocado || envio === "ONLINE" || envio === "OFFLINE" || ciclosAteConferir-- > 0) return;
    ciclosAteConferir = CICLOS_ENTRE_CONFERENCIAS;
    try {
      const devolvidos = await devolverPerdidos(db, { cloudApiUrl: config.cloudApiUrl, token: config.token, hubDeviceId: config.hubDeviceId, sinal: encerramento.signal }, envio === "RECUSADO");
      falhaDeConferencia = undefined;
      if (devolvidos) console.error(`A nuvem voltou de uma cópia sem ${devolvidos} registros deste computador. Eles serão enviados de novo.`);
    } catch (erro) {
      if (encerramento.signal.aborted) return;
      if (erro instanceof ErroHubTrocado) { await lembrarTroca(db, erro.troca); trocado = true; envio = "SUBSTITUIDO"; return; }
      const motivo = erro instanceof ErroEntradas ? erro.message : "Falha de conexão ou resposta inválida da nuvem.";
      if (motivo !== falhaDeConferencia) console.error(`Conferência do que a nuvem já recebeu interrompida: ${motivo}`);
      falhaDeConferencia = motivo;
    }
  }

  /** Pré-filas, pagamentos e mudanças da equipe que nasceram na nuvem. Uma falha aqui nunca segura o envio dos eventos, e o log só repete quando o motivo muda. */
  async function receber(): Promise<void> {
    leitura = undefined;
    if (trocado) return;
    try {
      const { leituras } = await receberEntradas(db, { cloudApiUrl: config.cloudApiUrl, token: config.token, hubDeviceId: config.hubDeviceId, sinal: encerramento.signal, equipes });
      if (leituras) leitura = "ONLINE";
      falhaDeLeitura = undefined;
    } catch (erro) {
      if (encerramento.signal.aborted) return;
      const motivo = erro instanceof ErroEntradas ? erro.message : "Falha de conexão ou resposta inválida da nuvem.";
      if (motivo !== falhaDeLeitura) console.error(`Leitura de pré-filas e pagamentos online interrompida: ${motivo}`);
      falhaDeLeitura = motivo;
      if (erro instanceof ErroHubTrocado) { await lembrarTroca(db, erro.troca); trocado = true; }
      leitura = trocado ? "SUBSTITUIDO" : erro instanceof ErroEntradas && erro.definitivo ? "RECUSADO" : "OFFLINE";
    }
  }

  /** Vale a pior das duas direções. Um ciclo que não falou com a nuvem não prova nada e não avisa. */
  async function avisar(): Promise<void> {
    if (encerramento.signal.aborted) return;
    const resultados = [envio, leitura], modo = (["SUBSTITUIDO", "RECUSADO", "OFFLINE", "ONLINE"] as const).find((pior) => resultados.includes(pior));
    if (modo) await aoConcluirCiclo?.({ modo, em: new Date().toISOString() });
  }

  function andamento(seq: number) {
    return and(eq(local_event_store.seq, seq), inArray(local_event_store.sync_status, ["PENDING", "FAILED"]));
  }

  function executarUmaVez(): Promise<number> {
    if (encerramento.signal.aborted) throw new Error("O sincronizador está encerrado.");
    if (!emAndamento) emAndamento = processar().finally(conferir).finally(receber).finally(avisar).finally(() => { emAndamento = undefined; });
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
