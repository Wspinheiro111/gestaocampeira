import { and, asc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { breteAtualizadaSchema, formatPublicDisplayName, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { BreteAtualizada } from "@gestao-campeira/contracts";
import { audit_logs, canchas, competidores, inscricao_membros, inscricoes, julgamentos, openDatabase, ordem_chamada, rodeios, voltas_baterias } from "@gestao-campeira/db";
import { ErroApuracao } from "./apurar.js";
import { ordensComWo } from "./wo-assinado.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Escopo = { tenant_id: string; rodeio_id: string; cancha_id: string };
type Autoria = Escopo & { actor_id: string; device_id: string };

export const PAPEIS_FILA = ["NARRADOR", "JUIZ", "DIRETOR_CAMPEIRO"] as const;
/** Quem pode assinar W.O. também pode dar outra chance à equipe pulada. */
export const PAPEIS_RECHAMADA = [...PAPEIS_FILA, "JUIZ_CHEFE"] as const;
export const motivoFilaSchema = z.string().trim().min(3).max(300);
export const chamadaEventoSchema = z.strictObject({ volta_id: uuidV7Schema, inscricao_id: uuidV7Schema, ordem_id: uuidV7Schema, chamado_em: utcTimestampSchema });
export const puloEventoSchema = z.strictObject({
  volta_id: uuidV7Schema, inscricao_id: uuidV7Schema, ordem_id: uuidV7Schema, audit_id: uuidV7Schema, motivo: motivoFilaSchema, pulado_em: utcTimestampSchema,
  estava_na_brete: z.boolean(), proxima: z.strictObject({ inscricao_id: uuidV7Schema, ordem_id: uuidV7Schema }).nullable(),
});
export const rechamadaEventoSchema = z.strictObject({
  volta_id: uuidV7Schema, inscricao_id: uuidV7Schema, ordem_id: uuidV7Schema, audit_id: uuidV7Schema, motivo: motivoFilaSchema, rechamada_em: utcTimestampSchema,
  situacao: z.enum(["AGUARDANDO", "NA_BRETE"]),
});

export async function exigirVoltaAtiva(tx: Transacao, escopo: Escopo, voltaEsperada?: string) {
  const [cancha] = await tx.select().from(canchas).where(and(eq(canchas.id, escopo.cancha_id), eq(canchas.tenant_id, escopo.tenant_id), eq(canchas.rodeio_id, escopo.rodeio_id), eq(canchas.ativa, 1)));
  const [rodeio] = await tx.select({ id: rodeios.id }).from(rodeios).where(and(eq(rodeios.id, escopo.rodeio_id), eq(rodeios.tenant_id, escopo.tenant_id), eq(rodeios.status, "EM_ANDAMENTO")));
  const [volta] = cancha?.volta_ativa_id ? await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.id, cancha.volta_ativa_id), eq(voltas_baterias.cancha_id, escopo.cancha_id), eq(voltas_baterias.tenant_id, escopo.tenant_id), eq(voltas_baterias.status, "EM_ANDAMENTO"))) : [];
  if (!rodeio || !volta) throw new ErroApuracao("Não há volta em andamento nesta cancha.");
  if (voltaEsperada && voltaEsperada !== volta.id) throw new ErroApuracao("A volta da cancha mudou. Atualize a tela antes de continuar.");
  return volta;
}

async function obterNaBrete(tx: Transacao, voltaId: string) {
  const [brete] = await tx.select().from(ordem_chamada).where(and(eq(ordem_chamada.volta_id, voltaId), eq(ordem_chamada.status, "NA_BRETE")));
  return brete;
}

async function obterSeguinte(tx: Transacao, voltaId: string) {
  const [seguinte] = await tx.select().from(ordem_chamada).where(and(eq(ordem_chamada.volta_id, voltaId), eq(ordem_chamada.status, "AGUARDANDO"))).orderBy(asc(ordem_chamada.posicao)).limit(1);
  return seguinte;
}

// A chamada é a prova de presença: o primeiro carimbo de check-in é preservado nas voltas seguintes.
async function levarABrete(tx: Transacao, escopo: Escopo, item: typeof ordem_chamada.$inferSelect, quando: string): Promise<void> {
  if (!item.competidor_atual_id) throw new ErroApuracao("Próxima inscrição não possui integrante válido.");
  await tx.update(ordem_chamada).set({ status: "NA_BRETE", chamado_em: quando }).where(eq(ordem_chamada.id, item.id));
  await tx.update(inscricoes).set({ check_in_cancha_em: quando }).where(and(eq(inscricoes.id, item.inscricao_id), eq(inscricoes.tenant_id, escopo.tenant_id), eq(inscricoes.rodeio_id, escopo.rodeio_id), isNull(inscricoes.check_in_cancha_em)));
}

type Chamada = Escopo & { chamado_em: string; esperada?: { volta_id: string; inscricao_id: string } | undefined };
export async function aplicarChamada(tx: Transacao, entrada: Chamada): Promise<z.infer<typeof chamadaEventoSchema>> {
  const volta = await exigirVoltaAtiva(tx, entrada, entrada.esperada?.volta_id);
  if (await obterNaBrete(tx, volta.id)) throw new ErroApuracao("Já há uma inscrição na brete.");
  const proxima = await obterSeguinte(tx, volta.id);
  if (!proxima) throw new ErroApuracao("Não há inscrição disponível para chamar.");
  if (entrada.esperada && entrada.esperada.inscricao_id !== proxima.inscricao_id) throw new ErroApuracao("A próxima da fila mudou. Atualize a tela antes de chamar.");
  await levarABrete(tx, entrada, proxima, entrada.chamado_em);
  return { volta_id: volta.id, inscricao_id: proxima.inscricao_id, ordem_id: proxima.id, chamado_em: entrada.chamado_em };
}

type Pulo = Autoria & { volta_id: string; inscricao_id: string; audit_id: string; motivo: string; pulado_em: string };
/** Retira a equipe da vez sem lançar resultado: não é WO e continua pendente até ser rechamada. */
export async function aplicarPulo(tx: Transacao, entrada: Pulo): Promise<z.infer<typeof puloEventoSchema>> {
  const volta = await exigirVoltaAtiva(tx, entrada, entrada.volta_id);
  const [item] = await tx.select().from(ordem_chamada).where(and(eq(ordem_chamada.volta_id, volta.id), eq(ordem_chamada.inscricao_id, entrada.inscricao_id)));
  if (!item) throw new ErroApuracao("Inscrição fora da ordem desta volta.");
  if (item.status !== "NA_BRETE" && item.status !== "AGUARDANDO") throw new ErroApuracao(item.status === "PULADO" ? "Esta equipe já foi pulada." : "Esta equipe já concluiu a volta.");
  const [armada] = await tx.select({ id: julgamentos.id }).from(julgamentos).where(and(eq(julgamentos.volta_id, volta.id), eq(julgamentos.inscricao_id, item.inscricao_id), eq(julgamentos.is_superseded, 0))).limit(1);
  if (armada) throw new ErroApuracao("A equipe já tem armada lançada nesta volta. O jurado precisa concluir a equipe.");
  const [inscricao] = await tx.select({ check_in: inscricoes.check_in_cancha_em }).from(inscricoes).where(and(eq(inscricoes.id, item.inscricao_id), eq(inscricoes.tenant_id, entrada.tenant_id), eq(inscricoes.rodeio_id, entrada.rodeio_id)));
  if (!inscricao) throw new ErroApuracao("Inscrição fora do rodeio.");
  const estavaNaBrete = item.status === "NA_BRETE";
  await tx.update(ordem_chamada).set({ status: "PULADO", chamado_em: null }).where(eq(ordem_chamada.id, item.id));
  // Quem foi chamado e pulado sem laçar não pode constar como presente; a chamada continua no histórico de eventos.
  const checkinDestaChamada = estavaNaBrete && item.chamado_em !== null && inscricao.check_in === item.chamado_em;
  if (checkinDestaChamada) await tx.update(inscricoes).set({ check_in_cancha_em: null }).where(eq(inscricoes.id, item.inscricao_id));
  const seguinte = estavaNaBrete ? await obterSeguinte(tx, volta.id) : undefined;
  if (seguinte) await levarABrete(tx, entrada, seguinte, entrada.pulado_em);
  await tx.insert(audit_logs).values({ id: entrada.audit_id, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, entidade_alvo: "ordem_chamada", registro_id: item.id, acao: "PULAR_INSCRICAO", usuario_id: entrada.actor_id, motivo: entrada.motivo, device_id: entrada.device_id,
    valor_anterior_json: JSON.stringify({ status: item.status, chamado_em: item.chamado_em, check_in_cancha_em: inscricao.check_in }),
    valor_novo_json: JSON.stringify({ status: "PULADO", check_in_cancha_em: checkinDestaChamada ? null : inscricao.check_in, proxima_inscricao_id: seguinte?.inscricao_id ?? null }), created_at: entrada.pulado_em });
  return { volta_id: volta.id, inscricao_id: item.inscricao_id, ordem_id: item.id, audit_id: entrada.audit_id, motivo: entrada.motivo, pulado_em: entrada.pulado_em,
    estava_na_brete: estavaNaBrete, proxima: seguinte ? { inscricao_id: seguinte.inscricao_id, ordem_id: seguinte.id } : null };
}

type Rechamada = Autoria & { volta_id: string; inscricao_id: string; audit_id: string; motivo: string; rechamada_em: string };
/** Devolve a equipe pulada à posição do sorteio. Se não resta ninguém aguardando e a brete está vazia, ela entra direto. */
export async function aplicarRechamada(tx: Transacao, entrada: Rechamada): Promise<z.infer<typeof rechamadaEventoSchema>> {
  const volta = await exigirVoltaAtiva(tx, entrada, entrada.volta_id);
  const [item] = await tx.select().from(ordem_chamada).where(and(eq(ordem_chamada.volta_id, volta.id), eq(ordem_chamada.inscricao_id, entrada.inscricao_id)));
  if (!item) throw new ErroApuracao("Inscrição fora da ordem desta volta.");
  if (item.status !== "PULADO") throw new ErroApuracao("Esta equipe não está pulada.");
  const situacao = !await obterNaBrete(tx, volta.id) && !await obterSeguinte(tx, volta.id) ? "NA_BRETE" : "AGUARDANDO";
  if (situacao === "NA_BRETE") await levarABrete(tx, entrada, item, entrada.rechamada_em);
  else await tx.update(ordem_chamada).set({ status: "AGUARDANDO", chamado_em: null }).where(eq(ordem_chamada.id, item.id));
  await tx.insert(audit_logs).values({ id: entrada.audit_id, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, entidade_alvo: "ordem_chamada", registro_id: item.id, acao: "RECHAMAR_INSCRICAO", usuario_id: entrada.actor_id, motivo: entrada.motivo, device_id: entrada.device_id,
    valor_anterior_json: JSON.stringify({ status: "PULADO" }), valor_novo_json: JSON.stringify({ status: situacao, posicao: item.posicao }), created_at: entrada.rechamada_em });
  return { volta_id: volta.id, inscricao_id: item.inscricao_id, ordem_id: item.id, audit_id: entrada.audit_id, motivo: entrada.motivo, rechamada_em: entrada.rechamada_em, situacao };
}

/** Uma equipe chamada depois deste instante já concluiu? A posição não basta: rechamadas correm fora da ordem do sorteio. O W.O. assinado não conta: quem não foi chamada não fez a fila andar. */
export async function filaAvancouDesde(tx: Transacao, voltaId: string, ordemId: string, instante: string): Promise<boolean> {
  const concluidas = await tx.select({ id: ordem_chamada.id, chamado_em: ordem_chamada.chamado_em, concluido_em: ordem_chamada.concluido_em }).from(ordem_chamada).where(and(eq(ordem_chamada.volta_id, voltaId), eq(ordem_chamada.status, "CONCLUIDO")));
  const ausentes = await ordensComWo(tx, voltaId);
  return concluidas.some((item) => {
    const referencia = item.chamado_em ?? item.concluido_em;
    return item.id !== ordemId && !ausentes.has(item.id) && (referencia === null || referencia >= instante);
  });
}

/** Aviso sanitizado para todas as sessões da cancha; não menciona resultados. */
export async function descreverBrete(tx: Transacao, canchaId: string, voltaId: string, quando: string): Promise<BreteAtualizada> {
  const brete = await obterNaBrete(tx, voltaId);
  if (!brete) return breteAtualizadaSchema.parse({ cancha_id: canchaId, volta_id: voltaId, atualizada_em: quando, inscricao: null });
  const equipe = await tx.select({ codigo: inscricoes.codigo_formacao, ordem: inscricao_membros.ordem_na_equipe, nome: competidores.nome, apelido: competidores.apelido_cancha, mascarar: competidores.mascarar_nome_publico }).from(inscricao_membros)
    .innerJoin(inscricoes, eq(inscricoes.id, inscricao_membros.inscricao_id)).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id))
    .where(eq(inscricao_membros.inscricao_id, brete.inscricao_id)).orderBy(asc(inscricao_membros.ordem_na_equipe));
  return breteAtualizadaSchema.parse({ cancha_id: canchaId, volta_id: voltaId, atualizada_em: quando, inscricao: { id: brete.inscricao_id, codigo: equipe[0]?.codigo, membro_atual: brete.ordem_membro_atual,
    membros: equipe.map((m) => ({ ordem: m.ordem, nome: formatPublicDisplayName(m.nome, m.apelido, m.mascarar !== 0, m.mascarar !== 0) })) } });
}
