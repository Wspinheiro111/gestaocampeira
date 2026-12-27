import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray } from "drizzle-orm";
import { v7 } from "uuid";
import type { z } from "zod";
import { calculateAgeOnDate, membrosParaRodeioSchema } from "@gestao-campeira/contracts";
import type { CampoCadastro, membroInscricaoSchema } from "@gestao-campeira/contracts";
import { categorias, competidores, entidades_tradicionalistas, modalidades, openDatabase } from "@gestao-campeira/db";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
export type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
export type Membro = z.infer<typeof membroInscricaoSchema>;
export type Modalidade = typeof modalidades.$inferSelect;
export type Categoria = typeof categorias.$inferSelect;
export type Competidor = typeof competidores.$inferSelect;

/** Recusa prevista de uma inscrição, com o código HTTP e o texto que a pessoa lê. */
export class ErroInscricao extends Error {
  constructor(readonly status: 404 | 409 | 422 | 502 | 503, mensagem: string) { super(mensagem); }
}

export async function exigirModalidadeAberta(tx: Transacao, escopo: { tenant_id: string; rodeio_id: string; modalidade_id: string; categoria_id: string | null }): Promise<{ modalidade: Modalidade; categoria: Categoria | null }> {
  const [modalidade] = await tx.select().from(modalidades).where(and(eq(modalidades.id, escopo.modalidade_id),
    eq(modalidades.rodeio_id, escopo.rodeio_id), eq(modalidades.tenant_id, escopo.tenant_id)));
  if (!modalidade) throw new ErroInscricao(404, "Modalidade não encontrada.");
  if (modalidade.porteira_fechada_em) throw new ErroInscricao(409, "A porteira desta modalidade está fechada.");
  const [categoria] = await tx.select().from(categorias).where(and(eq(categorias.modalidade_id, modalidade.id),
    escopo.categoria_id ? eq(categorias.id, escopo.categoria_id) : undefined)).limit(1);
  if (escopo.categoria_id && !categoria) throw new ErroInscricao(422, "A categoria não pertence a esta modalidade.");
  if (!escopo.categoria_id && categoria) throw new ErroInscricao(422, "Selecione uma categoria da modalidade.");
  return { modalidade, categoria: categoria ?? null };
}

/** Confere tamanho, idade, consentimento, gênero e categoria da equipe. A idade vale na data de início do rodeio. */
export async function conferirEquipe(tx: Transacao, entrada: { membros: readonly Membro[]; modalidade: Modalidade; categoria: Categoria | null; dataInicio: string; permiteTurboSimplificado: boolean }): Promise<Membro[]> {
  const { modalidade, categoria, dataInicio, permiteTurboSimplificado } = entrada;
  const exigeIdade = !permiteTurboSimplificado || (categoria !== null && (categoria.idade_min !== null || categoria.idade_max !== null));
  const equipe = membrosParaRodeioSchema({
    dataInicio, tamanhoEquipe: modalidade.tamanho_equipe, exigeIdade, exigeResponsavel: categoria?.exige_responsavel_menor === 1, permiteTurboSimplificado,
  }).safeParse(entrada.membros);
  if (!equipe.success) throw new ErroInscricao(422, "Confira a equipe, a idade e o consentimento do responsável.");
  for (const membro of equipe.data) {
    if (categoria?.genero && membro.genero !== categoria.genero) throw new ErroInscricao(422, "Integrante fora da categoria selecionada.");
    if (categoria && membro.data_nascimento) {
      const idade = calculateAgeOnDate(membro.data_nascimento, dataInicio);
      if ((categoria.idade_min !== null && idade < categoria.idade_min) || (categoria.idade_max !== null && idade > categoria.idade_max)) {
        throw new ErroInscricao(422, "Integrante fora da faixa etária da categoria.");
      }
    }
  }
  const entidades = [...new Set(equipe.data.flatMap(({ entidade_padrao_id }) => entidade_padrao_id ? [entidade_padrao_id] : []))];
  if (entidades.length) {
    const encontradas = await tx.select({ id: entidades_tradicionalistas.id }).from(entidades_tradicionalistas).where(inArray(entidades_tradicionalistas.id, entidades));
    if (encontradas.length !== entidades.length) throw new ErroInscricao(422, "Entidade tradicionalista inválida.");
  }
  return equipe.data;
}

export type CadastroConferido = { competidor: Competidor; situacao: "NOVO" | "COMPLETADO" | "IGUAL" };

/**
 * Junta o que foi informado com o cadastro nacional do CPF. Só preenche o que estava em branco: um dado já registrado nunca é trocado aqui.
 * Quando o informado contradiz o registrado, devolve os campos em conflito para a tela pedir conferência.
 */
export function reconciliarCadastro(existente: Competidor | undefined, membro: Membro, agora: string): CadastroConferido | { conflitos: CampoCadastro[] } {
  const { consentimento } = membro;
  if (!existente) {
    return { situacao: "NOVO", competidor: {
      id: v7(), cpf: membro.cpf, nome: membro.nome, apelido_cancha: null, data_nascimento: membro.data_nascimento ?? null, genero: membro.genero ?? null, cartao_tradicionalista: null,
      entidade_padrao_id: membro.entidade_padrao_id ?? null, telefone_whatsapp: null, cadastro_simplificado_turbo: membro.data_nascimento ? 0 : 1,
      responsavel_legal_nome: consentimento?.responsavel_legal_nome ?? null, responsavel_legal_cpf: consentimento?.responsavel_legal_cpf ?? null, responsavel_legal_telefone: consentimento?.responsavel_legal_telefone ?? null,
      consentimento_lgpd_em: consentimento?.consentimento_lgpd_em ?? null, consentimento_lgpd_versao: consentimento?.consentimento_lgpd_versao ?? null, mascarar_nome_publico: consentimento?.mascarar_nome_publico ?? 0,
      created_at: agora, updated_at: agora,
    } };
  }
  const conflitos: CampoCadastro[] = [];
  if (existente.data_nascimento && membro.data_nascimento && existente.data_nascimento !== membro.data_nascimento) conflitos.push("data_nascimento");
  if (existente.genero && membro.genero && existente.genero !== membro.genero) conflitos.push("genero");
  if (existente.responsavel_legal_cpf && consentimento && existente.responsavel_legal_cpf !== consentimento.responsavel_legal_cpf) conflitos.push("responsavel_legal");
  if (conflitos.length) return { conflitos };
  const completo: Competidor = { ...existente,
    data_nascimento: existente.data_nascimento ?? membro.data_nascimento ?? null, genero: existente.genero ?? membro.genero ?? null, entidade_padrao_id: existente.entidade_padrao_id ?? membro.entidade_padrao_id ?? null };
  if (consentimento && !(existente.responsavel_legal_nome && existente.responsavel_legal_cpf && existente.consentimento_lgpd_em && existente.consentimento_lgpd_versao)) {
    Object.assign(completo, { responsavel_legal_nome: consentimento.responsavel_legal_nome, responsavel_legal_cpf: consentimento.responsavel_legal_cpf, responsavel_legal_telefone: existente.responsavel_legal_telefone ?? consentimento.responsavel_legal_telefone ?? null,
      consentimento_lgpd_em: consentimento.consentimento_lgpd_em, consentimento_lgpd_versao: consentimento.consentimento_lgpd_versao });
  }
  // Pedido de mascarar o nome sempre é atendido; retirar a máscara exige decisão de quem cuida do cadastro.
  if (consentimento?.mascarar_nome_publico === 1) completo.mascarar_nome_publico = 1;
  if (completo.data_nascimento) completo.cadastro_simplificado_turbo = 0;
  const mudou = !isDeepStrictEqual(completo, existente);
  return { situacao: mudou ? "COMPLETADO" : "IGUAL", competidor: mudou ? { ...completo, updated_at: agora } : existente };
}

export async function localizarPorCpf(tx: Transacao, cpfs: readonly string[]): Promise<Map<string, Competidor>> {
  const linhas = cpfs.length ? await tx.select().from(competidores).where(inArray(competidores.cpf, [...cpfs])) : [];
  return new Map(linhas.map((linha) => [linha.cpf, linha]));
}

export async function gravarCadastro(tx: Transacao, { competidor, situacao }: CadastroConferido): Promise<void> {
  if (situacao === "NOVO") await tx.insert(competidores).values(competidor);
  if (situacao === "COMPLETADO") {
    const { id, cpf: _cpf, created_at: _criado, ...campos } = competidor;
    await tx.update(competidores).set(campos).where(eq(competidores.id, id));
  }
}

export function maiorCodigo(prefixo: "ON" | "SEC", codigos: readonly string[]): number {
  const padrao = new RegExp(`^${prefixo}-(\\d+)$`);
  return codigos.reduce((atual, codigo) => Math.max(atual, Number(padrao.exec(codigo)?.[1] ?? 0)), 0);
}
/** Próximo número da sequência do rodeio: ON- nasce na nuvem, SEC- nasce no Hub. `piso` é o último número que não pode mais ser usado, mesmo sem inscrição com ele. */
export function proximoCodigo(prefixo: "ON" | "SEC", codigos: readonly string[], piso = 0): string {
  const maior = Math.max(piso, maiorCodigo(prefixo, codigos));
  if (!Number.isSafeInteger(maior + 1)) throw new Error("Sequência de inscrições esgotada.");
  return `${prefixo}-${String(maior + 1).padStart(4, "0")}`;
}
