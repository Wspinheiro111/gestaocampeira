import { and, asc, eq, notInArray } from "drizzle-orm";
import { calculateAgeOnDate } from "@gestao-campeira/contracts";
import { categorias, competidores, inscricao_membros, inscricoes, rodeios } from "@gestao-campeira/db";
import type { Categoria, Competidor, Transacao } from "./equipe.js";

/*
 * O cadastro da pessoa é um só para todas as inscrições dela. Quem muda o cadastro ou a data do rodeio precisa saber se as inscrições que já existem continuam valendo,
 * porque o banco só confere idade e responsável quando o integrante é incluído. No parque isso acontece de novo, com o rodeio inteiro de uma vez.
 */
type Pessoa = Pick<Competidor, "data_nascimento" | "genero" | "responsavel_legal_nome" | "responsavel_legal_cpf" | "consentimento_lgpd_em" | "consentimento_lgpd_versao">;
type Regra = Pick<Categoria, "idade_min" | "idade_max" | "genero" | "exige_responsavel_menor"> | null;
const FORA_DA_PROVA: readonly string[] = ["CANCELADO", "ESTORNADO"];

/** A mesma conta do banco ao incluir um integrante (gatilho trg_inscricao_membros_lgpd_insert): nascimento quando a categoria pede e responsável identificado para menor. */
export function autorizacaoEmDia(pessoa: Pessoa, regra: Regra, dataInicio: string): boolean {
  const exigeResponsavel = regra?.exige_responsavel_menor === 1, nascimento = pessoa.data_nascimento;
  if (nascimento === null) return !exigeResponsavel && (regra === null || (regra.idade_min === null && regra.idade_max === null));
  if (nascimento > dataInicio) return false;
  if (!exigeResponsavel && calculateAgeOnDate(nascimento, dataInicio) >= 18) return true;
  return !!pessoa.responsavel_legal_nome?.trim() && /^\d{11}$/.test(pessoa.responsavel_legal_cpf ?? "") && !!pessoa.consentimento_lgpd_em && !!pessoa.consentimento_lgpd_versao;
}

export function naFaixaEtaria(pessoa: Pick<Pessoa, "data_nascimento">, regra: Regra, dataInicio: string): boolean {
  if (!regra || pessoa.data_nascimento === null || pessoa.data_nascimento > dataInicio) return true;
  const idade = calculateAgeOnDate(pessoa.data_nascimento, dataInicio);
  return idade >= (regra.idade_min ?? 0) && idade <= (regra.idade_max ?? Number.POSITIVE_INFINITY);
}

/** Alguma inscrição de rodeio que ainda não terminou valia com o cadastro de antes e deixaria de valer com o novo? */
export async function tiraDeRegra(tx: Transacao, antes: Competidor, depois: Competidor): Promise<boolean> {
  const linhas = await tx.select({ status: inscricoes.status_pagamento, data_inicio: rodeios.data_inicio, regra: categorias }).from(inscricao_membros)
    .innerJoin(inscricoes, eq(inscricoes.id, inscricao_membros.inscricao_id)).innerJoin(rodeios, eq(rodeios.id, inscricoes.rodeio_id)).leftJoin(categorias, eq(categorias.id, inscricoes.categoria_id))
    .where(and(eq(inscricao_membros.competidor_id, antes.id), notInArray(rodeios.status, ["ENCERRADO", "CANCELADO_CHUVA", "ARQUIVADO"])));
  return linhas.some(({ status, data_inicio, regra }) => {
    const vale = (pessoa: Competidor) => autorizacaoEmDia(pessoa, regra, data_inicio)
      && (FORA_DA_PROVA.includes(status) || (naFaixaEtaria(pessoa, regra, data_inicio) && (!regra?.genero || pessoa.genero === regra.genero)));
    return vale(antes) && !vale(depois);
  });
}

/**
 * Inscrições do rodeio que o banco do parque recusaria nesta data de início. Entram também as canceladas: elas vão na mesma carga, e uma só fora da regra
 * impede o rodeio inteiro de carregar. `foraDaFaixa` olha só quem ainda pode competir.
 */
export async function conferirInscritos(tx: Pick<Transacao, "select">, escopo: { tenant_id: string; rodeio_id: string }, dataInicio: string): Promise<{ semAutorizacao: string[]; foraDaFaixa: string[] }> {
  const linhas = await tx.select({ codigo: inscricoes.codigo_formacao, status: inscricoes.status_pagamento, pessoa: competidores, regra: categorias }).from(inscricoes)
    .innerJoin(inscricao_membros, eq(inscricao_membros.inscricao_id, inscricoes.id)).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id)).leftJoin(categorias, eq(categorias.id, inscricoes.categoria_id))
    .where(and(eq(inscricoes.rodeio_id, escopo.rodeio_id), eq(inscricoes.tenant_id, escopo.tenant_id))).orderBy(asc(inscricoes.codigo_formacao));
  const codigos = (fora: (linha: typeof linhas[number]) => boolean) => [...new Set(linhas.filter(fora).map(({ codigo }) => codigo))];
  return {
    semAutorizacao: codigos(({ pessoa, regra }) => !autorizacaoEmDia(pessoa, regra, dataInicio)),
    foraDaFaixa: codigos(({ status, pessoa, regra }) => !FORA_DA_PROVA.includes(status) && !naFaixaEtaria(pessoa, regra, dataInicio)),
  };
}

export const listarCodigos = (codigos: readonly string[]): string => `${codigos.slice(0, 5).join(", ")}${codigos.length > 5 ? " e outras" : ""}`;

/** Conferência de antes de o computador do parque assumir. Descobrir aqui custa um aviso; descobrir lá custa o rodeio parado. */
export async function impedimentoDaCarga(tx: Transacao, rodeio: Pick<typeof rodeios.$inferSelect, "id" | "tenant_id" | "data_inicio">): Promise<string | null> {
  const { semAutorizacao } = await conferirInscritos(tx, { tenant_id: rodeio.tenant_id, rodeio_id: rodeio.id }, rodeio.data_inicio);
  if (!semAutorizacao.length) return null;
  return `O computador do parque não aceitaria este rodeio: falta a data de nascimento ou a autorização do responsável em ${listarCodigos(semAutorizacao)}. Nada mudou. Procure o suporte para acertar o cadastro antes de começar.`;
}
