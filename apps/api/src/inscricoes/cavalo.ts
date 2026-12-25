import { and, eq, inArray, isNull, notInArray } from "drizzle-orm";
import { v7 } from "uuid";
import { audit_logs, competidores, inscricao_membros, inscricoes } from "@gestao-campeira/db";
import { ErroInscricao } from "./equipe.js";
import type { Transacao } from "./equipe.js";

type Escopo = { tenant_id: string; rodeio_id: string; modalidade_id: string };
type Integrante = { cpf: string; nome: string; chave: string | null };
/** Inscrição que já existia e passa a dividir o cavalo com quem chega agora. */
export type CavaloVinculado = { membro_id: string; chave: string; audit_id: string };

/**
 * Dá a mesma chave a quem monta o mesmo cavalo, e a fila passa a respeitar o descanso dele. O parceiro pode estar na equipe que chega ou já inscrito na modalidade.
 * Nada é gravado aqui: a prévia usa a mesma resposta. `chaves` segue a ordem dos integrantes.
 */
export async function vincularCavalos(tx: Transacao, escopo: Escopo, integrantes: readonly Integrante[], pares: readonly { cpf: string; com_cpf: string }[]): Promise<{ chaves: (string | null)[]; vinculados: CavaloVinculado[] }> {
  const equipe = integrantes.map((integrante) => ({ ...integrante }));
  const vinculados: CavaloVinculado[] = [];
  for (const { cpf, com_cpf } of pares) {
    const quem = equipe.find((integrante) => integrante.cpf === cpf);
    if (!quem) throw new ErroInscricao(422, "Escolha qual integrante da equipe divide o cavalo.");
    const daEquipe = equipe.find((integrante) => integrante.cpf === com_cpf);
    const inscrito = daEquipe ? [] : await tx.select({ membro_id: inscricao_membros.id, nome: competidores.nome, chave: inscricao_membros.chave_cavalo_compartilhado }).from(inscricao_membros)
      .innerJoin(inscricoes, eq(inscricoes.id, inscricao_membros.inscricao_id)).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id))
      .where(and(eq(competidores.cpf, com_cpf), eq(inscricoes.tenant_id, escopo.tenant_id), eq(inscricoes.rodeio_id, escopo.rodeio_id), eq(inscricoes.modalidade_id, escopo.modalidade_id),
        notInArray(inscricoes.status_pagamento, ["CANCELADO", "ESTORNADO", "CONVERTIDO_CREDITO"])));
    const nome = daEquipe?.nome ?? inscrito[0]?.nome;
    if (nome === undefined) throw new ErroInscricao(409, `Quem divide o cavalo com ${quem.nome} ainda não está inscrito nesta modalidade. Marque ao inscrever o segundo.`);
    // Chaves já anotadas nesta mesma confirmação contam: dois filhos podem montar o cavalo do pai.
    const doParceiro = daEquipe ? [daEquipe.chave] : inscrito.map(({ membro_id, chave }) => chave ?? vinculados.find((vinculo) => vinculo.membro_id === membro_id)?.chave ?? null);
    const existentes = [...new Set([quem.chave, ...doParceiro].filter((chave) => chave !== null))];
    if (existentes.length > 1) throw new ErroInscricao(409, `${quem.nome} e ${nome} já dividem cavalos diferentes com outras pessoas. Confira antes de continuar.`);
    const chave = existentes[0] ?? v7();
    quem.chave = chave;
    if (daEquipe) daEquipe.chave = chave;
    for (const { membro_id, chave: anterior } of inscrito) {
      if (anterior === null && !vinculados.some((vinculo) => vinculo.membro_id === membro_id)) vinculados.push({ membro_id, chave, audit_id: v7() });
    }
  }
  return { chaves: equipe.map(({ chave }) => chave), vinculados };
}

/** Só anota a chave em quem ainda não tem, na mesma modalidade, e deixa registrado quem mexeu na inscrição de outra equipe. */
export async function gravarCavalosVinculados(tx: Transacao, escopo: Escopo & { actor_id: string; device_id: string }, vinculados: readonly CavaloVinculado[], inscricaoId: string, chavesDaEquipe: readonly (string | null)[], quando: string): Promise<void> {
  const daModalidade = tx.select({ id: inscricoes.id }).from(inscricoes).where(and(eq(inscricoes.tenant_id, escopo.tenant_id), eq(inscricoes.rodeio_id, escopo.rodeio_id), eq(inscricoes.modalidade_id, escopo.modalidade_id)));
  for (const { membro_id, chave, audit_id } of vinculados) {
    const alterados = chavesDaEquipe.includes(chave) ? await tx.update(inscricao_membros).set({ chave_cavalo_compartilhado: chave })
      .where(and(eq(inscricao_membros.id, membro_id), isNull(inscricao_membros.chave_cavalo_compartilhado), inArray(inscricao_membros.inscricao_id, daModalidade))).returning({ id: inscricao_membros.id }) : [];
    if (alterados.length !== 1) throw new ErroInscricao(409, "O cavalo compartilhado mudou. Confira de novo antes de receber.");
    await tx.insert(audit_logs).values({ id: audit_id, tenant_id: escopo.tenant_id, rodeio_id: escopo.rodeio_id, usuario_id: escopo.actor_id, device_id: escopo.device_id, created_at: quando, entidade_alvo: "inscricao_membros", registro_id: membro_id,
      acao: "COMPARTILHAR_CAVALO", valor_novo_json: JSON.stringify({ chave, inscricao_id: inscricaoId }), motivo: "Cavalo compartilhado informado no balcão ao inscrever outra equipe" });
  }
}
