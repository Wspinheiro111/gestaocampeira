import { and, asc, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { faseVoltaSchema, painelRodeioSchema, statusRodeioSchema, tiroDeLacoConfigSchema, uuidV7Schema, voltaPainelSchema } from "@gestao-campeira/contracts";
import type { PainelRodeio, ProvaPainel, VoltaPainel } from "@gestao-campeira/contracts";
import { canchas, competidores, inscricao_membros, inscricoes, julgamentos, modalidades, ordem_chamada, premiacoes_homologadas, rodeios, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { listarPendentes } from "../inscricoes/online.js";
import { obterHomologacao } from "../voltas/evidencia.js";
import type { Banco, Transacao } from "./mutacao.js";

/** Quem trabalha no painel: a patronagem, a comissão e quem cuida do dinheiro. */
export const PAPEIS_PAINEL = ["PATRAO", "DIRETOR_CAMPEIRO", "JUIZ_CHEFE", "TESOUREIRO"] as const;
type Servico = "NUVEM" | "HUB";
type Volta = typeof voltas_baterias.$inferSelect;
const campeaSchema = z.object({ campeao_inscricao_id: uuidV7Schema });

/** Só vale a campeã que está na homologação assinada; o estado da inscrição não substitui a assinatura. */
async function lerCampea(tx: Transacao, volta: Volta, rodeioId: string): Promise<string | null> {
  const evidencia = await obterHomologacao(tx, volta, rodeioId);
  if (!evidencia?.valor_novo_json) return null;
  try { return campeaSchema.safeParse(JSON.parse(evidencia.valor_novo_json)).data?.campeao_inscricao_id ?? null; } catch { return null; }
}
function permiteRacha(regras: string): boolean {
  try { return tiroDeLacoConfigSchema.safeParse(JSON.parse(regras)).data?.permite_acordo_racha ?? false; } catch { return false; }
}

async function montar(tx: Transacao, escopo: { tenant_id: string; rodeio_id: string }, servico: Servico): Promise<Omit<PainelRodeio, "sincronizacao"> | null> {
  const { tenant_id, rodeio_id } = escopo;
  const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, rodeio_id), eq(rodeios.tenant_id, tenant_id)));
  if (!rodeio) return null;
  const locais = await tx.select().from(canchas).where(and(eq(canchas.tenant_id, tenant_id), eq(canchas.rodeio_id, rodeio_id))).orderBy(asc(canchas.codigo));
  const provas = await tx.select().from(modalidades).where(and(eq(modalidades.tenant_id, tenant_id), eq(modalidades.rodeio_id, rodeio_id))).orderBy(asc(modalidades.ordem_exibicao), asc(modalidades.nome), asc(modalidades.id));
  const pagas = await tx.select({ id: inscricoes.id, modalidade_id: inscricoes.modalidade_id, eliminado: inscricoes.eliminado, forca: inscricoes.forca_atribuida }).from(inscricoes)
    .where(and(eq(inscricoes.tenant_id, tenant_id), eq(inscricoes.rodeio_id, rodeio_id), eq(inscricoes.status_pagamento, "PAGO")));
  // Decidir sobre dinheiro que chegou depois do início é tarefa da secretaria no Hub; na nuvem não há o que fazer com a lista.
  const adiados = servico === "HUB" && rodeio.status === "EM_ANDAMENTO" ? await listarPendentes(tx, escopo) : [];
  const voltas = await tx.select({ volta: voltas_baterias, assinou: usuarios.nome }).from(voltas_baterias).leftJoin(usuarios, eq(usuarios.id, voltas_baterias.homologada_por))
    .where(and(eq(voltas_baterias.tenant_id, tenant_id), inArray(voltas_baterias.modalidade_id, provas.map(({ id }) => id)))).orderBy(asc(voltas_baterias.numero_volta), asc(voltas_baterias.forca), asc(voltas_baterias.id));
  const ids = voltas.map(({ volta }) => volta.id);
  const fila = await tx.select({ volta_id: ordem_chamada.volta_id, status: ordem_chamada.status }).from(ordem_chamada).where(inArray(ordem_chamada.volta_id, ids));
  const divergentes = await tx.select({ volta_id: julgamentos.volta_id }).from(julgamentos).where(and(inArray(julgamentos.volta_id, ids), eq(julgamentos.conflict_review_required, 1)));
  const premios = await tx.select({ modalidade_id: premiacoes_homologadas.modalidade_id, forca: premiacoes_homologadas.forca, racha: premiacoes_homologadas.por_acordo_racha }).from(premiacoes_homologadas)
    .where(and(eq(premiacoes_homologadas.tenant_id, tenant_id), eq(premiacoes_homologadas.rodeio_id, rodeio_id)));

  const campeas = new Map<string, string>();
  for (const { volta } of voltas) {
    const campea = volta.encerrado_por_acordo_racha === 1 ? null : await lerCampea(tx, volta, rodeio_id);
    if (campea) campeas.set(volta.id, campea);
  }
  const linhas = await tx.select({ id: inscricoes.id, codigo: inscricoes.codigo_formacao, nome: competidores.nome }).from(inscricoes)
    .innerJoin(inscricao_membros, eq(inscricao_membros.inscricao_id, inscricoes.id)).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id))
    .where(and(eq(inscricoes.tenant_id, tenant_id), eq(inscricoes.rodeio_id, rodeio_id), inArray(inscricoes.id, [...campeas.values()]))).orderBy(asc(inscricao_membros.ordem_na_equipe));
  const descrever = (inscricaoId: string | undefined): VoltaPainel["campea"] => {
    const equipe = linhas.filter(({ id }) => id === inscricaoId), [primeiro] = equipe;
    return primeiro ? { inscricao_id: primeiro.id, codigo_formacao: primeiro.codigo, integrantes: equipe.map(({ nome }) => nome) } : null;
  };

  const montarVolta = ({ volta, assinou }: typeof voltas[number]): VoltaPainel => {
    const daVolta = fila.filter(({ volta_id }) => volta_id === volta.id);
    const naDisputa = pagas.filter((item) => item.modalidade_id === volta.modalidade_id && item.eliminado === 0 && (!volta.forca || item.forca === volta.forca)).length;
    const campea = descrever(campeas.get(volta.id));
    return {
      id: volta.id, cancha_id: volta.cancha_id, numero_volta: volta.numero_volta, fase: faseVoltaSchema.parse(volta.fase), forca: volta.forca, status: voltaPainelSchema.shape.status.parse(volta.status),
      equipes: volta.status === "PENDENTE" ? naDisputa : daVolta.length, concluidas: daVolta.filter(({ status }) => status === "CONCLUIDO").length, puladas: daVolta.filter(({ status }) => status === "PULADO").length,
      conflitos: divergentes.filter(({ volta_id }) => volta_id === volta.id).length,
      desfecho: volta.encerrado_por_acordo_racha === 1 ? "RACHA" : campea ? "CAMPEA" : null, campea,
      premio_assinado: premios.some((premio) => premio.modalidade_id === volta.modalidade_id && premio.forca === volta.forca && premio.racha === 0),
      homologada_por: volta.status === "HOMOLOGADA" ? assinou : null, homologada_em: volta.homologada_por_pin_em,
    };
  };
  return {
    gerado_em: new Date().toISOString(), fonte: servico,
    rodeio: { id: rodeio.id, nome: rodeio.nome, slug: rodeio.slug, status: statusRodeioSchema.parse(rodeio.status), data_inicio: rodeio.data_inicio, data_fim: rodeio.data_fim },
    canchas: locais.map(({ id, nome, codigo, ativa, volta_ativa_id }) => ({ id, nome, codigo, ativa: ativa === 1, volta_ativa_id })),
    provas: provas.map((prova): ProvaPainel => ({
      modalidade_id: prova.id, nome: prova.nome, cancha_padrao_id: prova.cancha_padrao_id, permite_racha: permiteRacha(prova.config_regras_json), porteira_aberta: prova.porteira_fechada_em === null,
      inscricoes: pagas.filter(({ modalidade_id }) => modalidade_id === prova.id).length, pagamentos_a_decidir: adiados.filter(({ inscricao }) => inscricao.modalidade_id === prova.id).length,
      voltas: voltas.filter(({ volta }) => volta.modalidade_id === prova.id).map(montarVolta),
    })),
  };
}

export function registrarPainel(api: FastifyInstance, banco: Banco, servico: Servico): void {
  api.get("/api/v1/rodeios/:id/painel", async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    const sessao = await exigirSessao(banco, request, PAPEIS_PAINEL, params.data.id);
    const retrato = await banco.transaction((tx) => montar(tx, { tenant_id: sessao.tenantId, rodeio_id: params.data.id }, servico));
    if (!retrato) return reply.code(404).send({ erro: "Rodeio não encontrado." });
    const sincronizacao = api.sincronizacao ? await api.sincronizacao.ler(params.data.id) : null;
    return reply.header("cache-control", "no-store").send(painelRodeioSchema.parse({ ...retrato, sincronizacao }));
  });
}
