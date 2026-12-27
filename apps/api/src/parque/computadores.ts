import { X509Certificate } from "node:crypto";
import { and, asc, desc, eq, exists, gt, isNull, notExists, or, sql } from "drizzle-orm";
import { computadoresSchema, conferenciaParqueSchema } from "@gestao-campeira/contracts";
import type { Computadores } from "@gestao-campeira/contracts";
import { codigos_instalacao, computadores_parque, hub_authorities, hub_substituicoes, premiacoes_homologadas, rodeios, sessoes_caixa } from "@gestao-campeira/db";
import { numeroAutoridade } from "./autoridade.js";
import type { Transacao } from "../rodeios/mutacao.js";
import type { Instalacao } from "./instalacao.js";
import { escreverCodigo } from "./segredos.js";

/** Depois que o rodeio termina, o parque ainda fecha o caixa e paga os prêmios. */
export async function restaNoParque(tx: Transacao, rodeio_id: string): Promise<boolean> {
  const [turno] = await tx.select({ id: sessoes_caixa.id }).from(sessoes_caixa).where(and(eq(sessoes_caixa.rodeio_id, rodeio_id), isNull(sessoes_caixa.fechado_em))).limit(1);
  const [premio] = await tx.select({ id: premiacoes_homologadas.id }).from(premiacoes_homologadas).where(and(eq(premiacoes_homologadas.rodeio_id, rodeio_id), eq(premiacoes_homologadas.pago, 0), gt(premiacoes_homologadas.valor_premio_centavos, 0))).limit(1);
  return turno !== undefined || premio !== undefined;
}

/** Instalados que nunca comandaram rodeio. A troca exige isso: a contagem de registros de um computador usado não recomeça. */
export async function lerReservas(tx: Transacao, tenantId: string): Promise<{ device_id: string; nome: string; maquina: string }[]> {
  const este = computadores_parque.device_id;
  return tx.select({ device_id: este, nome: computadores_parque.nome, maquina: computadores_parque.maquina }).from(computadores_parque)
    .where(and(eq(computadores_parque.tenant_id, tenantId), isNull(computadores_parque.retirado_em),
      notExists(tx.select({ um: sql`1` }).from(hub_authorities).where(eq(hub_authorities.device_id, este))),
      notExists(tx.select({ um: sql`1` }).from(hub_substituicoes).where(or(eq(hub_substituicoes.device_anterior, este), eq(hub_substituicoes.device_novo, este))))))
    .orderBy(asc(computadores_parque.instalado_em));
}

/** Rodeios que ainda precisam deste computador: os que estão correndo e os que terminaram com caixa aberto ou prêmio por pagar. */
export async function rodeiosPresos(tx: Transacao, tenantId: string, deviceId: string): Promise<string[]> {
  const comandados = await tx.select({ id: rodeios.id, nome: rodeios.nome, status: rodeios.status }).from(hub_authorities).innerJoin(rodeios, eq(rodeios.id, hub_authorities.rodeio_id))
    .where(and(eq(hub_authorities.device_id, deviceId), eq(hub_authorities.tenant_id, tenantId))).orderBy(asc(rodeios.nome));
  const presos: string[] = [];
  for (const { id, nome, status } of comandados) if (status === "EM_ANDAMENTO" || await restaNoParque(tx, id)) presos.push(nome);
  return presos;
}

/**
 * Onde os aparelhos do rodeio ainda procuram o computador do parque: o endereço do último que mandou registro. Numa sequência de trocas,
 * quem foi escolhido e nunca funcionou não deixou aparelho nenhum apontando para ele.
 */
export async function enderecoAnterior(tx: Transacao, tenantId: string, rodeio_id: string): Promise<string | null> {
  const trocas = await tx.select({ anterior: hub_substituicoes.device_anterior, ultima_seq: hub_substituicoes.ultima_seq }).from(hub_substituicoes).where(and(eq(hub_substituicoes.rodeio_id, rodeio_id), eq(hub_substituicoes.tenant_id, tenantId))).orderBy(desc(hub_substituicoes.criado_em));
  const operou = trocas.find(({ ultima_seq }, i) => trocas[i + 1]?.ultima_seq !== ultima_seq);
  if (!operou) return null;
  const [computador] = await tx.select({ endereco: computadores_parque.endereco }).from(computadores_parque).where(and(eq(computadores_parque.device_id, operou.anterior), eq(computadores_parque.tenant_id, tenantId)));
  return computador?.endereco ?? null;
}

export async function apresentarComputadores(tx: Transacao, tenantId: string, instalacao: Instalacao | null): Promise<Computadores> {
  const c = computadores_parque, trocado = sql<number>`${exists(tx.select({ um: sql`1` }).from(hub_substituicoes).where(eq(hub_substituicoes.device_anterior, c.device_id)))}`;
  const instalados = await tx.select({ device_id: c.device_id, nome: c.nome, maquina: c.maquina, versao: c.versao, endereco: c.endereco, certificado_pem: c.certificado_pem, conferencia_json: c.conferencia_json,
    conferido_em: c.conferido_em, instalado_em: c.instalado_em, retirado_em: c.retirado_em, trocado }).from(c).where(eq(c.tenant_id, tenantId)).orderBy(asc(sql`${c.retirado_em} IS NOT NULL`), desc(c.instalado_em));
  const computadores: Computadores["computadores"] = [];
  for (const { conferencia_json, certificado_pem, trocado: saiu, ...dados } of instalados) {
    const presos = await rodeiosPresos(tx, tenantId, dados.device_id);
    computadores.push({ ...dados, certificado: certificado_pem === null ? null : numeroAutoridade(new X509Certificate(certificado_pem).publicKey), conferencia: conferencia_json === null ? null : conferenciaParqueSchema.parse(JSON.parse(conferencia_json)), rodeios: presos,
      situacao: dados.retirado_em ? "RETIRADO" : saiu ? "TROCADO" : presos.length ? "OPERANDO" : "PRONTO" });
  }
  if (!instalacao) return computadoresSchema.parse({ disponivel: false, computadores, codigos: [] });
  const abertos = await tx.select().from(codigos_instalacao).where(and(eq(codigos_instalacao.tenant_id, tenantId), isNull(codigos_instalacao.usado_em), isNull(codigos_instalacao.cancelado_em),
    gt(codigos_instalacao.expira_em, new Date().toISOString()))).orderBy(asc(codigos_instalacao.created_at));
  return computadoresSchema.parse({ disponivel: true, computadores, codigos: abertos.map(({ id, nome, device_id, expira_em }) => {
    const codigo = escreverCodigo(instalacao.segredos.codigo(id));
    return { id, nome, device_id, codigo, comando: instalacao.comando(codigo), expira_em };
  }) });
}
