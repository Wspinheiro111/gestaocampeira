import { julgamentoSchema, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { julgamentos, local_event_store } from "@gestao-campeira/db";

export const julgamentoEventoSchema = julgamentoSchema.extend({ id: uuidV7Schema, created_at: utcTimestampSchema, media_exibir_em: utcTimestampSchema.optional() }).strict();

// Um prazo só é confiável se o evento íntegro corresponder ao julgamento ativo.
export function prazoJulgamento(evento: typeof local_event_store.$inferSelect, julgamento: typeof julgamentos.$inferSelect): string | null {
  try {
    const p = julgamentoEventoSchema.parse(JSON.parse(evento.payload_json));
    if (!p.media_exibir_em || evento.event_type !== "JULGAMENTO_REGISTRADO" || evento.occurred_at !== p.created_at
      || p.created_at !== julgamento.created_at || p.occurred_at !== julgamento.occurred_at || p.id !== julgamento.id
      || p.client_mutation_id !== evento.client_mutation_id || p.client_mutation_id !== julgamento.client_mutation_id
      || p.device_id !== evento.device_id || p.device_id !== julgamento.device_id || evento.actor_user_id !== julgamento.juiz_id
      || p.volta_id !== julgamento.volta_id || p.inscricao_id !== julgamento.inscricao_id || p.competidor_id !== julgamento.competidor_id
      || p.numero_tentativa !== julgamento.numero_tentativa || p.resultado_binario !== julgamento.resultado_binario
      || (p.observacao ?? null) !== julgamento.observacao || p.media_exibir_em < p.created_at
      || Date.parse(p.media_exibir_em) - Date.parse(p.created_at) > 2147483647) return null;
    return p.media_exibir_em;
  } catch { return null; }
}
