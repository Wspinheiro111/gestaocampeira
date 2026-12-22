import { and, asc, eq, isNull } from "drizzle-orm";
import { resultadoBinarioSchema, tiroDeLacoConfigSchema } from "@gestao-campeira/contracts";
import { resolveNextPointer, TiroDeLacoEngine, VacaParadaEngine } from "@gestao-campeira/engines";
import type { Armada } from "@gestao-campeira/engines";
import { atualizarEliminacao } from "./eliminacao.js";
import { canchas, inscricao_membros, inscricoes, julgamentos, modalidades, openDatabase, ordem_chamada, rodeios, voltas_baterias } from "@gestao-campeira/db";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Entrada = {
  id: string; client_mutation_id: string; tenant_id: string; rodeio_id: string; cancha_id: string;
  volta_id: string; inscricao_id: string; competidor_id: string; numero_tentativa: number;
  resultado_binario: Armada["resultado_binario"]; observacao?: string | undefined; juiz_id: string;
  device_id: string; occurred_at: string; created_at: string;
};
export class ErroApuracao extends Error {}

// Compartilhado pelo escritor LAN e pelo espelho: somente o Hub decide a ordem dos eventos.
export async function aplicarJulgamento(tx: Transacao, entrada: Entrada, opcoes: { efetivarCheckin?: boolean } = {}) {
  const [cancha] = await tx.select().from(canchas).where(and(eq(canchas.id, entrada.cancha_id), eq(canchas.tenant_id, entrada.tenant_id), eq(canchas.rodeio_id, entrada.rodeio_id), eq(canchas.ativa, 1)));
  const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, entrada.rodeio_id), eq(rodeios.tenant_id, entrada.tenant_id), eq(rodeios.status, "EM_ANDAMENTO")));
  const [volta] = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.id, entrada.volta_id), eq(voltas_baterias.cancha_id, entrada.cancha_id), eq(voltas_baterias.tenant_id, entrada.tenant_id), eq(voltas_baterias.status, "EM_ANDAMENTO")));
  if (!cancha || !rodeio || !volta || cancha.volta_ativa_id !== volta.id) throw new ErroApuracao("A volta não está ativa nesta cancha.");
  const [modalidade] = await tx.select().from(modalidades).where(and(eq(modalidades.id, volta.modalidade_id), eq(modalidades.tenant_id, entrada.tenant_id), eq(modalidades.rodeio_id, entrada.rodeio_id)));
  if (!modalidade || !["TIRO_DE_LACO", "VACA_PARADA"].includes(modalidade.tipo_motor)) throw new ErroApuracao("Motor esportivo indisponível para esta modalidade.");
  const [fila] = await tx.select().from(ordem_chamada).where(and(eq(ordem_chamada.volta_id, volta.id), eq(ordem_chamada.inscricao_id, entrada.inscricao_id)));
  if (!fila) throw new ErroApuracao("Inscrição fora da ordem desta volta.");
  const membros = await tx.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, entrada.inscricao_id)).orderBy(asc(inscricao_membros.ordem_na_equipe));
  if (membros.length !== modalidade.tamanho_equipe || membros.some((m, i) => m.ordem_na_equipe !== i + 1) || !membros.some((m) => m.competidor_id === entrada.competidor_id)) throw new ErroApuracao("Integrante fora da equipe.");
  const anteriores = await tx.select().from(julgamentos).where(and(eq(julgamentos.volta_id, volta.id), eq(julgamentos.inscricao_id, entrada.inscricao_id)));
  const conflito = anteriores.find((j) => j.is_superseded === 0 && j.competidor_id === entrada.competidor_id && j.numero_tentativa === entrada.numero_tentativa);
  if (conflito) {
    await tx.insert(julgamentos).values({ ...entrada, is_superseded: 1, superseded_by: conflito.id, conflict_review_required: 1 });
    return { julgamento_id: entrada.id, conflito: true, julgamento_ativo_id: conflito.id, proxima_inscricao_id: null };
  }
  if (fila.status !== "NA_BRETE" || fila.competidor_atual_id !== entrada.competidor_id) throw new ErroApuracao("Este integrante não está na brete.");
  let regras: ReturnType<typeof tiroDeLacoConfigSchema.parse>;
  try { regras = tiroDeLacoConfigSchema.parse(JSON.parse(modalidade.config_regras_json)); }
  catch { throw new ErroApuracao("Configuração esportiva inválida."); }
  if (regras.modo_avaliacao !== modalidade.modo_avaliacao) throw new ErroApuracao("Modo de avaliação divergente da configuração.");
  const engine = modalidade.tipo_motor === "VACA_PARADA" ? new VacaParadaEngine(regras) : new TiroDeLacoEngine(regras);
  const ativas: Armada[] = anteriores.filter((j) => j.is_superseded === 0).map((j) => ({ competidor_id: j.competidor_id, numero_tentativa: j.numero_tentativa, resultado_binario: resultadoBinarioSchema.parse(j.resultado_binario), is_superseded: 0 }));
  let previa;
  try { previa = engine.avaliarVolta(membros.map((m) => m.competidor_id), ativas, volta.numero_volta); }
  catch { throw new ErroApuracao("A sequência de julgamentos está inconsistente."); }
  const ponteiro = resolveNextPointer(previa.membros);
  if (ponteiro.status !== "NA_BRETE" || ponteiro.competidor_atual_id !== entrada.competidor_id || ponteiro.ordem_membro_atual !== fila.ordem_membro_atual || ponteiro.numero_tentativa !== entrada.numero_tentativa) throw new ErroApuracao("Tentativa fora da sequência da equipe.");
  const nova = engine.avaliarVolta(membros.map((m) => m.competidor_id), [...ativas, { competidor_id: entrada.competidor_id, numero_tentativa: entrada.numero_tentativa, resultado_binario: entrada.resultado_binario, is_superseded: 0 }], volta.numero_volta);
  const proximo = resolveNextPointer(nova.membros);
  await tx.insert(julgamentos).values(entrada);
  // Um lançamento desfeito permanece no histórico; a próxima versão fecha o vínculo de supersessão.
  for (const anterior of anteriores) {
    if (anterior.is_superseded === 1 && anterior.superseded_by === null && anterior.conflict_review_required === 0
      && anterior.competidor_id === entrada.competidor_id && anterior.numero_tentativa === entrada.numero_tentativa) {
      await tx.update(julgamentos).set({ superseded_by: entrada.id }).where(and(eq(julgamentos.id, anterior.id), isNull(julgamentos.superseded_by)));
    }
  }
  let proximaInscricaoId: string | null = null;
  if (proximo.status === "NA_BRETE") {
    await tx.update(ordem_chamada).set({ ordem_membro_atual: proximo.ordem_membro_atual, competidor_atual_id: proximo.competidor_atual_id }).where(eq(ordem_chamada.id, fila.id));
  } else {
    await tx.update(ordem_chamada).set({ status: "CONCLUIDO", concluido_em: entrada.created_at }).where(eq(ordem_chamada.id, fila.id));
    await atualizarEliminacao(tx, { modalidade, volta, inscricao_id: entrada.inscricao_id, quando: entrada.created_at });
    const [seguinte] = await tx.select().from(ordem_chamada).where(and(eq(ordem_chamada.volta_id, volta.id), eq(ordem_chamada.status, "AGUARDANDO"))).orderBy(asc(ordem_chamada.posicao)).limit(1);
    if (seguinte) {
      if (!seguinte.competidor_atual_id) throw new ErroApuracao("Próxima inscrição não possui integrante válido.");
      await tx.update(ordem_chamada).set({ status: "NA_BRETE", chamado_em: entrada.created_at }).where(eq(ordem_chamada.id, seguinte.id));
      if (opcoes.efetivarCheckin !== false) await tx.update(inscricoes).set({ check_in_cancha_em: entrada.created_at }).where(and(eq(inscricoes.id, seguinte.inscricao_id), eq(inscricoes.tenant_id, entrada.tenant_id), eq(inscricoes.rodeio_id, entrada.rodeio_id), isNull(inscricoes.check_in_cancha_em)));
      proximaInscricaoId = seguinte.inscricao_id;
    }
  }
  return { julgamento_id: entrada.id, conflito: false, julgamento_ativo_id: entrada.id, proxima_inscricao_id: proximaInscricaoId };
}
