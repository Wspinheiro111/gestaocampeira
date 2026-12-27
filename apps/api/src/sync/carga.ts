import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import { hub_authorities, hub_cargas, hub_eventos, hub_sync_receipts, premiacoes_homologadas, rodeios, sessoes_caixa } from "@gestao-campeira/db";
import type { Transacao } from "../inscricoes/equipe.js";
import type { EventoDoHub } from "./aplicar.js";
import type { SnapshotRodeio } from "./contrato.js";

/*
 * O computador do parque pode queimar, molhar ou ser levado no meio do rodeio. A nuvem já recebeu os fatos, mas não na forma em que o Hub trabalha.
 * Por isso ela guarda a carga que entregou no início e cada evento exatamente como chegou: repetidos na ordem, eles refazem o banco em outro computador.
 * As duas cópias têm dados pessoais. Quando não resta nada para o Hub fazer, elas saem; recibos, auditoria e resultados ficam.
 */

/** Deve ser chamado com o mesmo conteúdo que o Hub vai receber. Depois do primeiro evento, a carga não muda mais. */
export async function guardarCarga(tx: Transacao, deviceId: string, snapshot: SnapshotRodeio): Promise<void> {
  const rodeio_id = snapshot.rodeio.id, tenant_id = snapshot.tenant.id;
  const [recibo] = await tx.select({ id: hub_sync_receipts.client_mutation_id }).from(hub_sync_receipts).where(eq(hub_sync_receipts.rodeio_id, rodeio_id)).limit(1);
  if (recibo) return;
  const conteudo = { snapshot_json: JSON.stringify(snapshot), gerada_em: snapshot.gerado_em };
  const [atual] = await tx.select({ rodeio_id: hub_cargas.rodeio_id }).from(hub_cargas).where(eq(hub_cargas.rodeio_id, rodeio_id));
  if (atual) await tx.update(hub_cargas).set(conteudo).where(eq(hub_cargas.rodeio_id, rodeio_id));
  else await tx.insert(hub_cargas).values({ rodeio_id, tenant_id, device_id: deviceId, ...conteudo });
}

/** Sem a carga do início, os eventos sozinhos não refazem nada. É o caso dos rodeios que já corriam quando esta cópia passou a existir. */
export async function guardarEvento(tx: Transacao, evento: EventoDoHub): Promise<void> {
  const [carga] = await tx.select({ rodeio_id: hub_cargas.rodeio_id }).from(hub_cargas).where(eq(hub_cargas.rodeio_id, evento.rodeio_id));
  if (!carga) return;
  await tx.insert(hub_eventos).values({ client_mutation_id: evento.client_mutation_id, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, hub_seq: evento.seq, evento_json: JSON.stringify(evento) });
}

/** Rodeio terminado, caixa fechado e prêmios pagos: não há mais o que recuperar, e guardar CPF em dobro deixa de se justificar. */
export async function dispensarRecuperacao(tx: Transacao, tenantId: string, rodeioId: string): Promise<void> {
  const [terminado] = await tx.select({ id: rodeios.id }).from(rodeios).where(and(eq(rodeios.id, rodeioId), eq(rodeios.tenant_id, tenantId), inArray(rodeios.status, ["ENCERRADO", "CANCELADO_CHUVA"])));
  if (!terminado) return;
  const [turno] = await tx.select({ id: sessoes_caixa.id }).from(sessoes_caixa).where(and(eq(sessoes_caixa.rodeio_id, rodeioId), isNull(sessoes_caixa.fechado_em))).limit(1);
  const [premio] = await tx.select({ id: premiacoes_homologadas.id }).from(premiacoes_homologadas).where(and(eq(premiacoes_homologadas.rodeio_id, rodeioId), eq(premiacoes_homologadas.pago, 0), gt(premiacoes_homologadas.valor_premio_centavos, 0))).limit(1);
  if (turno || premio) return;
  await tx.delete(hub_eventos).where(eq(hub_eventos.rodeio_id, rodeioId));
  await tx.delete(hub_cargas).where(eq(hub_cargas.rodeio_id, rodeioId));
}

/** Computador que tem a autoridade do rodeio agora. */
export async function autoridadeDoRodeio(tx: Transacao, tenantId: string, rodeioId: string) {
  const [autoridade] = await tx.select().from(hub_authorities).where(and(eq(hub_authorities.rodeio_id, rodeioId), eq(hub_authorities.tenant_id, tenantId)));
  return autoridade;
}
