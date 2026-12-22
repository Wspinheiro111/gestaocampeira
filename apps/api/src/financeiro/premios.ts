import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { metodoPremioSchema, pagarPremioSchema, premiacaoListadaSchema, resultadoPagamentoPremioSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { competidores, inscricao_membros, inscricoes, local_event_store, modalidades, mutation_receipts, openDatabase, premiacoes_homologadas, rodeios, sessoes_caixa, tenants, transacoes_financeiras, usuarios } from "@gestao-campeira/db";
import { imprimirPremiacao } from "@gestao-campeira/thermal";
import type { PerfilBobina } from "@gestao-campeira/thermal";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
const PAPEIS_CONSULTA = ["PATRAO", "TESOUREIRO", "DIRETOR_CAMPEIRO", "JUIZ_CHEFE", "SECRETARIA"] as const;
export const PAPEIS_CAIXA = ["SECRETARIA", "TESOUREIRO"] as const;
/** O prêmio assinado continua devido depois que o rodeio acaba ou é cancelado, e o caixa precisa abrir para pagá-lo. */
export const SITUACOES_CAIXA = ["EM_ANDAMENTO", "CANCELADO_CHUVA", "ENCERRADO"] as const;
export const pagamentoPremioEventoSchema = z.strictObject({ acao: z.literal("PAGAR_PREMIO"), premiacao_id: uuidV7Schema, sessao_id: uuidV7Schema, transacao_id: uuidV7Schema, metodo: metodoPremioSchema, valor_centavos: z.number().int().positive().safe() });
export class ErroPremio extends Error {}

/** O caixa só paga o que já foi assinado por PIN, pelo valor assinado e uma única vez. A nuvem repete a mesma regra. */
export async function aplicarPagamentoPremio(tx: Transacao, escopo: { tenant_id: string; rodeio_id: string; actor_id: string; client_mutation_id: string; pago_em: string }, pagamento: Omit<z.infer<typeof pagamentoPremioEventoSchema>, "acao" | "valor_centavos">) {
  const { tenant_id, rodeio_id, actor_id, client_mutation_id, pago_em } = escopo;
  const [linha] = await tx.select({ premio: premiacoes_homologadas }).from(premiacoes_homologadas).innerJoin(rodeios, eq(rodeios.id, premiacoes_homologadas.rodeio_id))
    .where(and(eq(premiacoes_homologadas.id, pagamento.premiacao_id), eq(premiacoes_homologadas.tenant_id, tenant_id), eq(premiacoes_homologadas.rodeio_id, rodeio_id), inArray(rodeios.status, [...SITUACOES_CAIXA])));
  if (!linha?.premio.recibo_codigo) throw new ErroPremio("Este prêmio não está disponível para pagamento.");
  const { premio } = linha;
  const recibo_codigo = linha.premio.recibo_codigo;
  if (premio.pago === 1) throw new ErroPremio("Este prêmio já foi pago.");
  if (premio.valor_premio_centavos === 0) throw new ErroPremio("Esta premiação não tem valor em dinheiro a pagar.");
  const [turno] = await tx.select({ id: sessoes_caixa.id }).from(sessoes_caixa).where(and(eq(sessoes_caixa.id, pagamento.sessao_id), eq(sessoes_caixa.tenant_id, tenant_id), eq(sessoes_caixa.rodeio_id, rodeio_id), eq(sessoes_caixa.operador_id, actor_id), isNull(sessoes_caixa.fechado_em)));
  if (!turno) throw new ErroPremio("Abra um turno de caixa para pagar o prêmio.");
  const valor_centavos = premio.valor_premio_centavos;
  await tx.insert(transacoes_financeiras).values({ id: pagamento.transacao_id, client_mutation_id, tenant_id, rodeio_id, inscricao_id: premio.inscricao_id, sessao_caixa_id: turno.id, tipo: "PREMIO_PAGO", origem: "SECRETARIA",
    metodo: pagamento.metodo, valor_bruto_centavos: valor_centavos, valor_liquido_ctg_centavos: valor_centavos, status: "PAGO", operador_id: actor_id, created_at: pago_em });
  await tx.update(premiacoes_homologadas).set({ pago: 1, pago_em }).where(eq(premiacoes_homologadas.id, premio.id));
  return { premiacao_id: premio.id, transacao_id: pagamento.transacao_id, recibo_codigo, valor_centavos, pago_em };
}

export function registrarPremios(api: FastifyInstance, banco: Banco, perfil: PerfilBobina): void {
  const premioSchema = z.strictObject({ id: uuidV7Schema, premiacaoId: uuidV7Schema });

  api.get("/api/v1/rodeios/:id/premiacoes", async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    const sessao = await exigirSessao(banco, request, PAPEIS_CONSULTA, params.data.id);
    const premiacoes = await banco.transaction(async (tx) => {
      const linhas = await tx.select({ premio: premiacoes_homologadas, modalidade: modalidades.nome, codigo: inscricoes.codigo_formacao, assinante: usuarios.nome }).from(premiacoes_homologadas)
        .innerJoin(modalidades, eq(modalidades.id, premiacoes_homologadas.modalidade_id)).innerJoin(inscricoes, eq(inscricoes.id, premiacoes_homologadas.inscricao_id)).innerJoin(usuarios, eq(usuarios.id, premiacoes_homologadas.homologado_por))
        .where(and(eq(premiacoes_homologadas.rodeio_id, params.data.id), eq(premiacoes_homologadas.tenant_id, sessao.tenantId)))
        .orderBy(asc(modalidades.nome), asc(premiacoes_homologadas.forca), asc(premiacoes_homologadas.colocacao), asc(premiacoes_homologadas.id));
      const pessoas = await tx.select({ inscricao_id: inscricao_membros.inscricao_id, nome: competidores.nome }).from(inscricao_membros).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id))
        .where(inArray(inscricao_membros.inscricao_id, linhas.map(({ premio }) => premio.inscricao_id))).orderBy(asc(inscricao_membros.ordem_na_equipe));
      return linhas.map(({ premio, modalidade, codigo, assinante }) => premiacaoListadaSchema.parse({ id: premio.id, recibo_codigo: premio.recibo_codigo, modalidade_id: premio.modalidade_id, modalidade_nome: modalidade, forca: premio.forca, colocacao: premio.colocacao,
        acordo_racha: premio.por_acordo_racha === 1, valor_centavos: premio.valor_premio_centavos, inscricao_id: premio.inscricao_id, codigo_formacao: codigo, integrantes: pessoas.filter((item) => item.inscricao_id === premio.inscricao_id).map(({ nome }) => nome),
        homologada_por: assinante, homologada_em: premio.homologado_por_pin_em, pago_em: premio.pago_em }));
    });
    return reply.header("cache-control", "no-store").send({ premiacoes });
  });

  /** Recibo da SPEC 8.2. Pode ser reimpresso: o código é o mesmo e a assinatura por PIN já está gravada. */
  api.get("/api/v1/rodeios/:id/premiacoes/:premiacaoId/recibo", async (request, reply) => {
    const params = premioSchema.safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Premiação inválida." });
    const sessao = await exigirSessao(banco, request, PAPEIS_CONSULTA, params.data.id);
    const [linha] = await banco.select({ premio: premiacoes_homologadas, modalidade: modalidades.nome, inscricao: inscricoes.codigo_formacao, diretor: usuarios.nome, evento: rodeios.nome, entidade: tenants.nome_entidade }).from(premiacoes_homologadas)
      .innerJoin(modalidades, eq(modalidades.id, premiacoes_homologadas.modalidade_id)).innerJoin(inscricoes, eq(inscricoes.id, premiacoes_homologadas.inscricao_id)).innerJoin(usuarios, eq(usuarios.id, premiacoes_homologadas.homologado_por))
      .innerJoin(rodeios, eq(rodeios.id, premiacoes_homologadas.rodeio_id)).innerJoin(tenants, eq(tenants.id, premiacoes_homologadas.tenant_id))
      .where(and(eq(premiacoes_homologadas.id, params.data.premiacaoId), eq(premiacoes_homologadas.rodeio_id, params.data.id), eq(premiacoes_homologadas.tenant_id, sessao.tenantId)));
    if (!linha?.premio.recibo_codigo) return reply.code(404).send({ erro: "Premiação não encontrada." });
    const { premio, ...identificacao } = linha;
    const recibo = imprimirPremiacao(perfil, { ...identificacao, codigo: linha.premio.recibo_codigo, forca: premio.forca, colocacao: premio.por_acordo_racha === 1 ? "RACHA" : premio.colocacao, valorCentavos: premio.valor_premio_centavos, homologadoEm: premio.homologado_por_pin_em });
    return reply.header("cache-control", "no-store").send({ recibo_codigo: premio.recibo_codigo, comprovante_base64: Buffer.from(recibo).toString("base64") });
  });
}

export function registrarPagamentoPremio(api: FastifyInstance, banco: Banco): void {
  api.post("/api/v1/rodeios/:id/premiacoes/:premiacaoId/pagar", async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema, premiacaoId: uuidV7Schema }).safeParse(request.params);
    const corpo = pagarPremioSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira os dados do pagamento." });
    const entrada = corpo.data;
    const sessao = await exigirSessao(banco, request, PAPEIS_CAIXA, params.data.id);
    const escopo = { tenant_id: sessao.tenantId, rodeio_id: params.data.id };
    const hash = createHash("sha256").update(JSON.stringify(["pagar-premio", params.data.id, params.data.premiacaoId, sessao.actorId, entrada])).digest("hex");
    try {
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, entrada.client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          return { status: 200, dados: resultadoPagamentoPremioSchema.parse(JSON.parse(recibo.result_json)) } as const;
        }
        const pago_em = new Date().toISOString();
        const pagamento = { premiacao_id: params.data.premiacaoId, sessao_id: entrada.sessao_caixa_id, transacao_id: v7(), metodo: entrada.metodo };
        const dados = await aplicarPagamentoPremio(tx, { ...escopo, actor_id: sessao.actorId, client_mutation_id: entrada.client_mutation_id, pago_em }, pagamento);
        await tx.insert(local_event_store).values({ ...escopo, actor_user_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id, event_type: "CAIXA_MOVIMENTO_REGISTRADO",
          payload_json: JSON.stringify(pagamentoPremioEventoSchema.parse({ acao: "PAGAR_PREMIO", ...pagamento, valor_centavos: dados.valor_centavos })), occurred_at: pago_em });
        await tx.insert(mutation_receipts).values({ client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: pago_em });
        return { status: 200, dados } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
      return reply.header("cache-control", "no-store").send(resultado.dados);
    } catch (erro) {
      if (erro instanceof ErroPremio) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: erro.message });
      throw erro;
    }
  });
}
