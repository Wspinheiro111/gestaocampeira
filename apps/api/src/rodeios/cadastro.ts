import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import {
  canchaRodeioSchema, criarCanchaSchema, criarModalidadeSchema, editarCanchaSchema, editarModalidadeSchema, excluirModalidadeSchema,
  modalidadeRodeioSchema, tiroDeLacoConfigSchema, uuidV7Schema,
} from "@gestao-campeira/contracts";
import type { CategoriaCadastro, ModalidadeCadastro, ModalidadeRodeio } from "@gestao-campeira/contracts";
import { audit_logs, canchas, categorias, inscricoes, modalidades, mutation_receipts, openDatabase, pre_inscricoes_fila, premiacoes_homologadas, rodeios, voltas_baterias } from "@gestao-campeira/db";
import { FONTE_MODELOS, MODELOS_MODALIDADE } from "@gestao-campeira/engines";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { jsonCanonico } from "../prefila/rotas.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Leitor = Pick<Banco, "select">;
type Campo = { caminho: string; mensagem: string };
type Contexto = { tx: Transacao; tenantId: string; rodeioId: string; actorId: string; alvoId: string; agora: string };

export const PAPEIS_CADASTRO = ["PATRAO", "DIRETOR_CAMPEIRO"] as const;
/** Antes do início, o cadastro é da nuvem. Depois do início, o Hub já recebeu a cópia e é a única autoridade. */
export const SITUACOES_CADASTRO: readonly string[] = ["RASCUNHO", "INSCRICOES_ABERTAS"];

export class ErroCadastro extends Error {
  constructor(readonly status: 404 | 409 | 422, mensagem: string, readonly campos: Campo[] = []) { super(mensagem); }
}
const campo = (caminho: string, mensagem: string) => new ErroCadastro(422, "Confira os dados do cadastro.", [{ caminho, mensagem }]);

/** A data de alteração é a versão do registro: precisa sempre avançar, mesmo com o relógio parado ou atrasado. */
export function versaoSeguinte(anterior: string, agora: string): string {
  return agora > anterior ? agora : new Date(new Date(anterior).getTime() + 1).toISOString();
}

export async function lerModalidades(banco: Leitor, escopo: { tenantId: string; rodeioId: string }, modalidadeId?: string): Promise<ModalidadeRodeio[]> {
  const linhas = await banco.select().from(modalidades).where(and(eq(modalidades.tenant_id, escopo.tenantId), eq(modalidades.rodeio_id, escopo.rodeioId),
    modalidadeId ? eq(modalidades.id, modalidadeId) : undefined)).orderBy(asc(modalidades.ordem_exibicao), asc(modalidades.nome));
  if (!linhas.length) return [];
  const ids = linhas.map(({ id }) => id);
  const grupos = await banco.select().from(categorias).where(inArray(categorias.modalidade_id, ids)).orderBy(asc(categorias.id));
  const inscritos = await banco.select({ id: inscricoes.modalidade_id, total: sql<number>`count(*)` }).from(inscricoes).where(inArray(inscricoes.modalidade_id, ids)).groupBy(inscricoes.modalidade_id);
  const filas = await banco.select({ id: pre_inscricoes_fila.modalidade_id, total: sql<number>`count(*)` }).from(pre_inscricoes_fila)
    .where(and(inArray(pre_inscricoes_fila.modalidade_id, ids), eq(pre_inscricoes_fila.status, "AGUARDANDO_BALCAO"), gt(pre_inscricoes_fila.expira_em, new Date().toISOString()))).groupBy(pre_inscricoes_fila.modalidade_id);
  const total = (itens: { id: string; total: number }[], id: string) => Number(itens.find((item) => item.id === id)?.total ?? 0);
  return linhas.map(({ tenant_id: _tenant, rodeio_id: _rodeio, created_at: _criada, modo_avaliacao: _modo, config_regras_json, ...linha }) => modalidadeRodeioSchema.parse({
    ...linha, regras: tiroDeLacoConfigSchema.parse(JSON.parse(config_regras_json)),
    categorias: grupos.filter(({ modalidade_id }) => modalidade_id === linha.id).map(({ modalidade_id: _modalidade, ...categoria }) => categoria),
    inscricoes: total(inscritos, linha.id), prefilas_ativas: total(filas, linha.id),
  }));
}

async function exigirModalidade({ tx, tenantId, rodeioId, alvoId }: Contexto, versaoEsperada: string): Promise<ModalidadeRodeio> {
  const [atual] = await lerModalidades(tx, { tenantId, rodeioId }, alvoId);
  if (!atual) throw new ErroCadastro(404, "Modalidade não encontrada.");
  if (atual.updated_at !== versaoEsperada) throw new ErroCadastro(409, "A modalidade foi alterada por outra pessoa. Recarregue antes de salvar.");
  return atual;
}

async function auditar({ tx, tenantId, rodeioId, actorId, agora }: Contexto, registro: { entidade: "canchas" | "modalidades"; id: string; acao: string; motivo: string; anterior: unknown; novo: unknown }): Promise<void> {
  await tx.insert(audit_logs).values({
    id: v7(), tenant_id: tenantId, rodeio_id: rodeioId, entidade_alvo: registro.entidade, registro_id: registro.id, acao: registro.acao, usuario_id: actorId, pin_verificado: 0,
    valor_anterior_json: registro.anterior === null ? null : JSON.stringify(registro.anterior), valor_novo_json: JSON.stringify(registro.novo), motivo: registro.motivo, device_id: null, created_at: agora,
  });
}

async function conferirCodigo({ tx, rodeioId, alvoId }: Contexto, codigo: string): Promise<void> {
  const [repetida] = await tx.select({ id: canchas.id, ativa: canchas.ativa }).from(canchas).where(and(eq(canchas.rodeio_id, rodeioId), eq(canchas.codigo, codigo), ne(canchas.id, alvoId)));
  if (repetida) throw new ErroCadastro(409, repetida.ativa === 1 ? `Já existe uma cancha com o código ${codigo}.` : `O código ${codigo} pertence a uma cancha desativada. Reative-a ou use outro código.`);
}

async function conferirVinculos({ tx, tenantId, rodeioId, alvoId }: Contexto, { nome, cancha_padrao_id }: ModalidadeCadastro): Promise<void> {
  if (cancha_padrao_id) {
    const [cancha] = await tx.select({ id: canchas.id }).from(canchas).where(and(eq(canchas.id, cancha_padrao_id), eq(canchas.rodeio_id, rodeioId), eq(canchas.tenant_id, tenantId), eq(canchas.ativa, 1)));
    if (!cancha) throw campo("modalidade.cancha_padrao_id", "Escolha uma cancha ativa deste rodeio.");
  }
  const outras = await tx.select({ nome: modalidades.nome }).from(modalidades).where(and(eq(modalidades.rodeio_id, rodeioId), ne(modalidades.id, alvoId)));
  const igual = (texto: string) => texto.trim().toLocaleLowerCase("pt-BR");
  if (outras.some((outra) => igual(outra.nome) === igual(nome))) throw new ErroCadastro(409, "Já existe uma modalidade com este nome no rodeio.");
}

const colunas = ({ regras, categorias: _categorias, ...dados }: ModalidadeCadastro) => ({ ...dados, modo_avaliacao: regras.modo_avaliacao, config_regras_json: JSON.stringify(regras) });

/** Quem já se inscreveu precisa continuar elegível: a faixa pode abrir, nunca apertar. */
function mantemElegiveis(atual: ModalidadeRodeio["categorias"][number], nova: CategoriaCadastro): boolean {
  return (nova.idade_min === null || (atual.idade_min !== null && nova.idade_min <= atual.idade_min))
    && (nova.idade_max === null || (atual.idade_max !== null && nova.idade_max >= atual.idade_max))
    && (nova.genero === null || nova.genero === atual.genero) && nova.exige_responsavel_menor <= atual.exige_responsavel_menor;
}

async function gravarCategorias({ tx, alvoId }: Contexto, atuais: ModalidadeRodeio["categorias"], novas: CategoriaCadastro[]): Promise<void> {
  const usos = [
    ...await tx.select({ categoria: inscricoes.categoria_id }).from(inscricoes).where(eq(inscricoes.modalidade_id, alvoId)).groupBy(inscricoes.categoria_id),
    ...await tx.select({ categoria: pre_inscricoes_fila.categoria_id }).from(pre_inscricoes_fila).where(eq(pre_inscricoes_fila.modalidade_id, alvoId)).groupBy(pre_inscricoes_fila.categoria_id),
  ].map(({ categoria }) => categoria);
  if (!atuais.length && novas.length && usos.includes(null)) throw new ErroCadastro(409, "Já há inscrições sem categoria nesta modalidade. Cadastre as categorias em uma nova modalidade.");
  const porId = new Map(novas.flatMap((categoria) => categoria.id ? [[categoria.id, categoria] as const] : []));
  for (const atual of atuais) {
    const nova = porId.get(atual.id);
    if (!nova) {
      if (usos.includes(atual.id)) throw new ErroCadastro(409, `A categoria ${atual.nome} já tem inscrições e não pode ser removida.`);
      await tx.delete(categorias).where(and(eq(categorias.id, atual.id), eq(categorias.modalidade_id, alvoId)));
    } else if (usos.includes(atual.id) && !mantemElegiveis(atual, nova)) {
      throw new ErroCadastro(409, `A categoria ${atual.nome} já tem inscrições: idade, gênero e responsável só podem ficar mais abertos.`);
    }
  }
  const existentes = new Set(atuais.map(({ id }) => id));
  for (const [i, { id, ...dados }] of novas.entries()) {
    if (id && !existentes.has(id)) throw campo(`modalidade.categorias.${i}.id`, "Esta categoria não pertence à modalidade.");
    if (id) await tx.update(categorias).set(dados).where(and(eq(categorias.id, id), eq(categorias.modalidade_id, alvoId)));
    else await tx.insert(categorias).values({ id: v7(), modalidade_id: alvoId, ...dados });
  }
}

async function relerModalidade({ tx, tenantId, rodeioId, alvoId }: Contexto): Promise<ModalidadeRodeio> {
  const [gravada] = await lerModalidades(tx, { tenantId, rodeioId }, alvoId);
  if (!gravada) throw new Error("Modalidade ausente após a gravação.");
  return gravada;
}

const canchaResultado = z.strictObject({ cancha: canchaRodeioSchema });
const modalidadeResultado = z.strictObject({ modalidade: modalidadeRodeioSchema });

export function registrarCadastro(api: FastifyInstance, banco: Banco): void {
  registrarMutacao(api, banco, { caminho: "canchas", acao: "criar-cancha", codigo: 201, corpo: criarCanchaSchema, resultado: canchaResultado,
    aplicar: async (contexto, { nome, codigo }) => {
      await conferirCodigo(contexto, codigo);
      const cancha = { id: contexto.alvoId, nome, codigo, ativa: 1 as const };
      await contexto.tx.insert(canchas).values({ ...cancha, tenant_id: contexto.tenantId, rodeio_id: contexto.rodeioId, created_at: contexto.agora });
      await auditar(contexto, { entidade: "canchas", id: cancha.id, acao: "CRIAR_CANCHA", motivo: "Cadastro de cancha pela organização.", anterior: null, novo: cancha });
      return { cancha };
    } });
  registrarMutacao(api, banco, { caminho: "canchas/:alvoId/editar", acao: "editar-cancha", codigo: 200, corpo: editarCanchaSchema, resultado: canchaResultado,
    aplicar: async (contexto, { nome, codigo, ativa, esperada, motivo }) => {
      const { tx, tenantId, rodeioId, alvoId } = contexto;
      const [linha] = await tx.select({ id: canchas.id, nome: canchas.nome, codigo: canchas.codigo, ativa: canchas.ativa }).from(canchas)
        .where(and(eq(canchas.id, alvoId), eq(canchas.rodeio_id, rodeioId), eq(canchas.tenant_id, tenantId)));
      if (!linha) throw new ErroCadastro(404, "Cancha não encontrada.");
      const atual = canchaRodeioSchema.parse(linha);
      if (!isDeepStrictEqual({ nome: atual.nome, codigo: atual.codigo, ativa: atual.ativa }, esperada)) throw new ErroCadastro(409, "A cancha foi alterada por outra pessoa. Recarregue antes de salvar.");
      await conferirCodigo(contexto, codigo);
      if (ativa === 0) {
        const usos = await tx.select({ nome: modalidades.nome }).from(modalidades).where(and(eq(modalidades.rodeio_id, rodeioId), eq(modalidades.cancha_padrao_id, alvoId))).orderBy(asc(modalidades.nome));
        if (usos.length) throw new ErroCadastro(409, `Esta cancha é a padrão de: ${usos.map((uso) => uso.nome).join(", ")}. Troque a cancha dessas modalidades antes de desativar.`);
      }
      const cancha = { id: alvoId, nome, codigo, ativa };
      await tx.update(canchas).set({ nome, codigo, ativa }).where(and(eq(canchas.id, alvoId), eq(canchas.tenant_id, tenantId)));
      await auditar(contexto, { entidade: "canchas", id: alvoId, acao: "EDITAR_CANCHA", motivo: motivo ?? "Edição de cancha pela organização.", anterior: atual, novo: cancha });
      return { cancha };
    } });
  registrarMutacao(api, banco, { caminho: "modalidades", acao: "criar-modalidade", codigo: 201, corpo: criarModalidadeSchema, resultado: modalidadeResultado,
    aplicar: async (contexto, { modalidade }) => {
      await conferirVinculos(contexto, modalidade);
      const { tx, tenantId, rodeioId, alvoId, agora } = contexto;
      await tx.insert(modalidades).values({ id: alvoId, tenant_id: tenantId, rodeio_id: rodeioId, ...colunas(modalidade), created_at: agora, updated_at: agora });
      await gravarCategorias(contexto, [], modalidade.categorias);
      const gravada = await relerModalidade(contexto);
      await auditar(contexto, { entidade: "modalidades", id: alvoId, acao: "CRIAR_MODALIDADE", motivo: "Cadastro de modalidade pela organização.", anterior: null, novo: gravada });
      return { modalidade: gravada };
    } });
  registrarMutacao(api, banco, { caminho: "modalidades/:alvoId/editar", acao: "editar-modalidade", codigo: 200, corpo: editarModalidadeSchema, resultado: modalidadeResultado,
    aplicar: async (contexto, { modalidade, versao_esperada, motivo }) => {
      const atual = await exigirModalidade(contexto, versao_esperada);
      await conferirVinculos(contexto, modalidade);
      if (atual.inscricoes > 0 || atual.prefilas_ativas > 0) {
        if (atual.tipo_motor !== modalidade.tipo_motor || atual.tamanho_equipe !== modalidade.tamanho_equipe) {
          throw new ErroCadastro(409, "Já há inscrições ou pré-filas nesta modalidade: o tipo da prova e o tamanho da equipe não podem mudar.");
        }
        const condicoes = (origem: ModalidadeCadastro | ModalidadeRodeio) => [origem.regras, origem.permite_recompra, origem.max_recompras, origem.valor_recompra_centavos, origem.valor_online_centavos, origem.valor_balcao_centavos];
        if (!motivo && !isDeepStrictEqual(condicoes(atual), condicoes(modalidade))) throw campo("motivo", "Já há inscritos: informe o motivo para mudar regras ou valores.");
      }
      const { tx, tenantId, alvoId, agora } = contexto;
      await gravarCategorias(contexto, atual.categorias, modalidade.categorias);
      await tx.update(modalidades).set({ ...colunas(modalidade), updated_at: versaoSeguinte(atual.updated_at, agora) }).where(and(eq(modalidades.id, alvoId), eq(modalidades.tenant_id, tenantId)));
      const gravada = await relerModalidade(contexto);
      await auditar(contexto, { entidade: "modalidades", id: alvoId, acao: "EDITAR_MODALIDADE", motivo: motivo ?? "Edição de modalidade pela organização.", anterior: atual, novo: gravada });
      return { modalidade: gravada };
    } });
  registrarMutacao(api, banco, { caminho: "modalidades/:alvoId/excluir", acao: "excluir-modalidade", codigo: 200, corpo: excluirModalidadeSchema, resultado: z.strictObject({ excluida: uuidV7Schema }),
    aplicar: async (contexto, { versao_esperada, motivo }) => {
      const atual = await exigirModalidade(contexto, versao_esperada);
      const { tx, tenantId, alvoId } = contexto;
      // Pré-fila expirada também conta: ela guarda o aceite e o consentimento do responsável, que não podem ser apagados junto.
      for (const tabela of [inscricoes, pre_inscricoes_fila, voltas_baterias, premiacoes_homologadas]) {
        const [uso] = await tx.select({ id: tabela.id }).from(tabela).where(eq(tabela.modalidade_id, alvoId)).limit(1);
        if (uso) throw new ErroCadastro(409, "Esta modalidade já tem inscrições, pré-filas ou voltas e não pode ser excluída. Feche a porteira para não receber mais ninguém.");
      }
      await tx.delete(categorias).where(eq(categorias.modalidade_id, alvoId));
      await tx.delete(modalidades).where(and(eq(modalidades.id, alvoId), eq(modalidades.tenant_id, tenantId)));
      await auditar(contexto, { entidade: "modalidades", id: alvoId, acao: "EXCLUIR_MODALIDADE", motivo, anterior: atual, novo: { excluida: true } });
      return { excluida: alvoId };
    } });
  api.get("/api/v1/rodeios/:id/modalidades/modelos", async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    await exigirSessao(banco, request, PAPEIS_CADASTRO, params.data.id);
    return reply.header("cache-control", "no-store").send({ fonte: FONTE_MODELOS, modelos: MODELOS_MODALIDADE });
  });
}

/** Leitura do cadastro, igual na nuvem e no Hub: a secretaria usa a mesma lista nos dois. */
export function registrarConsultaModalidades(api: FastifyInstance, banco: Banco): void {
  api.get("/api/v1/rodeios/:id/modalidades", async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    const sessao = await exigirSessao(banco, request, [...PAPEIS_CADASTRO, "SECRETARIA", "TESOUREIRO"], params.data.id);
    const itens = await lerModalidades(banco, { tenantId: sessao.tenantId, rodeioId: params.data.id });
    return reply.header("cache-control", "no-store").send({ modalidades: itens });
  });
}

type Rota<E, R> = {
  caminho: string; acao: string; codigo: 200 | 201; corpo: z.ZodType<E>; resultado: z.ZodType<R>;
  aplicar: (contexto: Contexto, entrada: E) => Promise<R>;
};
function registrarMutacao<E extends { client_mutation_id: string }, R>(api: FastifyInstance, banco: Banco, rota: Rota<E, R>): void {
  api.post(`/api/v1/rodeios/:id/${rota.caminho}`, async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema, alvoId: uuidV7Schema.optional() }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Confira o endereço da solicitação." });
    const { id: rodeioId } = params.data;
    const sessao = await exigirSessao(banco, request, PAPEIS_CADASTRO, rodeioId);
    const corpo = rota.corpo.safeParse(request.body, { error: () => "Valor ausente ou inválido." });
    if (!corpo.success) return reply.code(422).send({ erro: "Confira os dados do cadastro.", campos: corpo.error.issues.map(({ path, message }) => ({ caminho: path.join("."), mensagem: message })) });
    const { client_mutation_id } = corpo.data;
    const hash = createHash("sha256").update(jsonCanonico([rota.acao, rodeioId, params.data.alvoId ?? null, sessao.actorId, corpo.data])).digest("hex");
    try {
      const dados = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) throw new ErroCadastro(409, "Identificador da solicitação já utilizado.");
          return rota.resultado.parse(JSON.parse(recibo.result_json));
        }
        const [rodeio] = await tx.select({ status: rodeios.status }).from(rodeios).where(and(eq(rodeios.id, rodeioId), eq(rodeios.tenant_id, sessao.tenantId)));
        if (!rodeio) throw new ErroCadastro(404, "Rodeio não encontrado.");
        if (!SITUACOES_CADASTRO.includes(rodeio.status)) {
          throw new ErroCadastro(409, rodeio.status === "EM_ANDAMENTO" ? "O rodeio já começou: canchas e modalidades não mudam mais durante a operação." : "O rodeio está encerrado e o cadastro não pode mais mudar.");
        }
        const agora = new Date().toISOString();
        const resultado = await rota.aplicar({ tx, tenantId: sessao.tenantId, rodeioId, actorId: sessao.actorId, alvoId: params.data.alvoId ?? v7(), agora }, corpo.data);
        await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(resultado), created_at: agora });
        return resultado;
      }));
      return reply.header("cache-control", "no-store").code(rota.codigo).send(dados);
    } catch (erro) {
      if (erro instanceof ErroCadastro) return reply.code(erro.status).send({ erro: erro.message, ...(erro.campos.length ? { campos: erro.campos } : {}) });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      throw erro;
    }
  });
}
