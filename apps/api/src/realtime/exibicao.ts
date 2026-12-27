import { z } from "zod";
import { resultadoBinarioSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, homologacao_pin, julgamentos, local_event_store } from "@gestao-campeira/db";
import { revisaoEventoSchema } from "../cancha/revisar.js";
import { prazoJulgamento } from "./validar-julgamento.js";

type Evidencia = {
  julgamento: typeof julgamentos.$inferSelect; evento: typeof local_event_store.$inferSelect | null;
  pin: typeof homologacao_pin.$inferSelect | null; auditoria: typeof audit_logs.$inferSelect | null;
};

/** Revisão assinada: vale na hora, mas só quando evento, PIN, auditoria e julgamento contam a mesma história. */
function momentoDaRevisao({ julgamento, evento, pin, auditoria }: Evidencia): string | null {
  if (!evento || !pin || !auditoria) return null;
  try {
    const revisao = revisaoEventoSchema.parse(JSON.parse(evento.payload_json));
    if (revisao.substituto_id !== julgamento.id || revisao.resultado_binario !== julgamento.resultado_binario
      || revisao.revisado_em !== evento.occurred_at || revisao.revisado_em !== julgamento.created_at
      || evento.actor_user_id !== julgamento.juiz_id || evento.device_id !== julgamento.device_id
      || pin.id !== revisao.pin_evidencia_id || pin.audit_log_id !== revisao.audit_id || pin.acao !== "REVISAR_JULGAMENTO"
      || pin.tenant_id !== julgamento.tenant_id || pin.rodeio_id !== julgamento.rodeio_id || pin.volta_id !== julgamento.volta_id
      || pin.usuario_id !== evento.actor_user_id || pin.verificado_em !== revisao.revisado_em
      || auditoria.acao !== "REVISAR_JULGAMENTO" || auditoria.pin_verificado !== 1
      || auditoria.tenant_id !== julgamento.tenant_id || auditoria.rodeio_id !== julgamento.rodeio_id
      || auditoria.usuario_id !== evento.actor_user_id || auditoria.registro_id !== revisao.julgamento_id
      || auditoria.entidade_alvo !== "julgamentos" || auditoria.device_id !== evento.device_id || auditoria.motivo !== revisao.motivo
      || auditoria.created_at !== revisao.revisado_em) return null;
    const publicado = z.strictObject({ julgamento_id: uuidV7Schema, resultado_binario: resultadoBinarioSchema }).parse(JSON.parse(auditoria.valor_novo_json ?? ""));
    return publicado.julgamento_id === julgamento.id && publicado.resultado_binario === julgamento.resultado_binario ? revisao.revisado_em : null;
  } catch { return null; }
}

/** Quando o julgamento pode aparecer em telas do público. Nulo: a evidência não permite dizer, e o resultado não é publicado. */
export function momentoDeExibicao(evidencia: Evidencia): string | null {
  const { evento, julgamento } = evidencia;
  if (!evento) return null;
  const exibirEm = evento.event_type === "JULGAMENTO_REVISADO" ? momentoDaRevisao(evidencia) : evento.event_type === "JULGAMENTO_REGISTRADO" ? prazoJulgamento(evento, julgamento) : null;
  return exibirEm === null || exibirEm < evento.occurred_at || Date.parse(exibirEm) - Date.parse(evento.occurred_at) > 2147483647 ? null : exibirEm;
}
