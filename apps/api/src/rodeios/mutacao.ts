import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, mutation_receipts, openDatabase, rodeios } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { jsonCanonico } from "../prefila/rotas.js";

export type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
export type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
export type Leitor = Pick<Banco, "select">;
type Campo = { caminho: string; mensagem: string };
export type Contexto = { tx: Transacao; tenantId: string; rodeioId: string; actorId: string; alvoId: string; agora: string };

export const PAPEIS_CADASTRO = ["PATRAO", "DIRETOR_CAMPEIRO"] as const;
/** Antes do início, o cadastro é da nuvem. Depois do início, o Hub já recebeu a cópia e é a única autoridade. */
export const SITUACOES_CADASTRO: readonly string[] = ["RASCUNHO", "INSCRICOES_ABERTAS"];

export class ErroCadastro extends Error {
  constructor(readonly status: 403 | 404 | 409 | 410 | 422 | 424, mensagem: string, readonly campos: Campo[] = []) { super(mensagem); }
}
export const campo = (caminho: string, mensagem: string) => new ErroCadastro(422, "Confira os dados do cadastro.", [{ caminho, mensagem }]);

/** A data de alteração é a versão do registro: precisa sempre avançar, mesmo com o relógio parado ou atrasado. */
export function versaoSeguinte(anterior: string, agora: string): string {
  return agora > anterior ? agora : new Date(new Date(anterior).getTime() + 1).toISOString();
}

/** Versão de uma linha sem data de alteração: muda quando qualquer coluna muda. */
export const versaoDaLinha = (linha: object) => createHash("sha256").update(jsonCanonico(linha)).digest("hex").slice(0, 16);
/** O rodeio acontece no Rio Grande do Sul: o dia vira à meia-noite de Brasília, e não à do servidor. */
export const hojeEmBrasilia = (agora: string) => new Date(Date.parse(agora) - 3 * 3_600_000).toISOString().slice(0, 10);

type Entidade = "canchas" | "modalidades" | "rodeios" | "patrocinadores_midia" | "usuarios" | "tenants" | "entidades_tradicionalistas";
export async function auditar({ tx, tenantId, rodeioId, actorId, agora }: Contexto, registro: { entidade: Entidade; id: string; acao: string; motivo: string; anterior: unknown; novo: unknown }): Promise<void> {
  await tx.insert(audit_logs).values({
    id: v7(), tenant_id: tenantId, rodeio_id: rodeioId, entidade_alvo: registro.entidade, registro_id: registro.id, acao: registro.acao, usuario_id: actorId, pin_verificado: 0,
    valor_anterior_json: registro.anterior === null ? null : JSON.stringify(registro.anterior), valor_novo_json: JSON.stringify(registro.novo), motivo: registro.motivo, device_id: null, created_at: agora,
  });
}

/** Repetir a mesma solicitação devolve o resultado gravado; reaproveitar o identificador com outro conteúdo é recusado. */
export async function comRecibo<R>(banco: Banco, pedido: { client_mutation_id: string; tenantId: string; resumo: unknown; resultado: z.ZodType<R> }, aplicar: (tx: Transacao, agora: string) => Promise<R>): Promise<R> {
  const { client_mutation_id, tenantId, resultado } = pedido, hash = createHash("sha256").update(jsonCanonico(pedido.resumo)).digest("hex");
  return repetirTransacao(() => banco.transaction(async (tx) => {
    const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
    if (recibo) {
      if (recibo.tenant_id !== tenantId || recibo.request_hash !== hash) throw new ErroCadastro(409, "Identificador da solicitação já utilizado.");
      return resultado.parse(JSON.parse(recibo.result_json));
    }
    const agora = new Date().toISOString();
    const dados = await aplicar(tx, agora);
    await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id: tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: agora });
    return dados;
  }));
}

export function responderErro(reply: FastifyReply, erro: unknown) {
  if (erro instanceof ErroCadastro) return reply.code(erro.status).send({ erro: erro.message, ...(erro.campos.length ? { campos: erro.campos } : {}) });
  if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
  throw erro;
}
/** Diz qual campo está errado sem devolver o que foi digitado. */
export const camposInvalidos = (erro: z.ZodError) => ({ erro: "Confira os dados do cadastro.", campos: erro.issues.map(({ path, message }) => ({ caminho: path.join("."), mensagem: message })) });
export const semDetalhe = { error: () => "Valor ausente ou inválido." };

type Sessao = Awaited<ReturnType<typeof exigirSessao>>;
type Rota<E, R, P> = {
  caminho: string; acao: string; codigo: 200 | 201; corpo: z.ZodType<E>; resultado: z.ZodType<R>;
  papeis?: readonly ("PATRAO" | "DIRETOR_CAMPEIRO" | "TESOUREIRO")[];
  /** Situações do rodeio em que a rota funciona. Nulo libera todas: é o caso do que pertence à entidade, e não ao rodeio. */
  situacoes?: null;
  /** Limite do corpo em bytes, para rotas que recebem imagem. */
  limite?: number;
  /** Tentativas por minuto, para rotas que gastam bcrypt. */
  tentativas?: number;
  /** O que entra no resumo da solicitação quando o corpo traz senha ou PIN. */
  resumir?: (entrada: E) => unknown;
  /** Trabalho lento, feito antes de segurar o banco. */
  preparar?: (entrada: E, sessao: Sessao, alvoId: string | null) => Promise<P>;
  aplicar: (contexto: Contexto, entrada: E, preparado: P | undefined) => Promise<R>;
  /** Monta a resposta a partir do que ficou no recibo, para o que não pode ser gravado (o código de um link, por exemplo). */
  apresentar?: (dados: R) => unknown;
};
export function registrarMutacao<E extends { client_mutation_id: string }, R, P = undefined>(api: FastifyInstance, banco: Banco, rota: Rota<E, R, P>): void {
  const opcoes = { ...(rota.limite ? { bodyLimit: rota.limite } : {}), ...(rota.tentativas ? { config: { rateLimit: { max: rota.tentativas, timeWindow: "1 minute" } } } : {}) };
  api.post(`/api/v1/rodeios/:id/${rota.caminho}`, opcoes, async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema, alvoId: uuidV7Schema.optional() }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Confira o endereço da solicitação." });
    const { id: rodeioId } = params.data;
    const sessao = await exigirSessao(banco, request, rota.papeis ?? PAPEIS_CADASTRO, rodeioId);
    const corpo = rota.corpo.safeParse(request.body, semDetalhe);
    if (!corpo.success) return reply.code(422).send(camposInvalidos(corpo.error));
    const { client_mutation_id } = corpo.data;
    try {
      const preparado = await rota.preparar?.(corpo.data, sessao, params.data.alvoId ?? null);
      const resumo = [rota.acao, rodeioId, params.data.alvoId ?? null, sessao.actorId, rota.resumir ? rota.resumir(corpo.data) : corpo.data];
      const dados = await comRecibo(banco, { client_mutation_id, tenantId: sessao.tenantId, resumo, resultado: rota.resultado }, async (tx, agora) => {
        const [rodeio] = await tx.select({ status: rodeios.status }).from(rodeios).where(and(eq(rodeios.id, rodeioId), eq(rodeios.tenant_id, sessao.tenantId)));
        if (!rodeio) throw new ErroCadastro(404, "Rodeio não encontrado.");
        if (rota.situacoes !== null && !SITUACOES_CADASTRO.includes(rodeio.status)) {
          throw new ErroCadastro(409, rodeio.status === "EM_ANDAMENTO" ? "O rodeio já começou: o cadastro não muda mais durante a operação." : "O rodeio está encerrado e o cadastro não pode mais mudar.");
        }
        return rota.aplicar({ tx, tenantId: sessao.tenantId, rodeioId, actorId: sessao.actorId, alvoId: params.data.alvoId ?? v7(), agora }, corpo.data, preparado);
      });
      return reply.header("cache-control", "no-store").code(rota.codigo).send(rota.apresentar ? rota.apresentar(dados) : dados);
    } catch (erro) { return responderErro(reply, erro); }
  });
}
