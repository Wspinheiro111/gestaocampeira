import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { encerrarOperacaoSchema, motivoCadastroSchema, previaEncerramentoSchema, resultadoEncerramentoSchema, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, inscricoes, lacadores_entidade, local_event_store, modalidades, mutation_receipts, openDatabase, premiacoes_homologadas, rodeios, sessoes_caixa, voltas_baterias } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { liberarReservas, plural, temCampeao } from "../financeiro/creditos.js";
import { listarPendentes } from "../inscricoes/online.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Escopo = { tenant_id: string; rodeio_id: string };

/*
 * Extensão da SPEC: ela prevê a situação ENCERRADO, mas nenhuma rota que leve o rodeio até lá. Sem isso, o Hub nunca devolveria os créditos
 * reservados nem poderia receber os cadastros novos do próximo rodeio.
 */
export const PAPEIS_ENCERRAMENTO = ["PATRAO", "DIRETOR_CAMPEIRO"] as const;
export class ErroEncerramento extends Error {}
export const encerramentoEventoSchema = z.strictObject({ audit_id: uuidV7Schema, motivo: motivoCadastroSchema, alertas: z.array(z.string().min(1).max(500)).max(1000), encerrado_em: utcTimestampSchema });
type Assinatura = Escopo & { actor_id: string; device_id: string };

const FORA_DE_ANDAMENTO = "Só um rodeio em andamento neste Hub pode ser encerrado.";
const contarAbertas = async (tx: Transacao, { tenant_id, rodeio_id }: Escopo) => (await tx.select({ id: voltas_baterias.id }).from(voltas_baterias).innerJoin(modalidades, eq(modalidades.id, voltas_baterias.modalidade_id))
  .where(and(eq(voltas_baterias.tenant_id, tenant_id), eq(modalidades.rodeio_id, rodeio_id), inArray(voltas_baterias.status, ["EM_ANDAMENTO", "PAUSADA", "ENCERRADA"])))).length;
async function exigirEmAndamento(tx: Transacao, { tenant_id, rodeio_id }: Escopo): Promise<void> {
  const [rodeio] = await tx.select({ status: rodeios.status }).from(rodeios).where(and(eq(rodeios.id, rodeio_id), eq(rodeios.tenant_id, tenant_id)));
  if (rodeio?.status !== "EM_ANDAMENTO") throw new ErroEncerramento(FORA_DE_ANDAMENTO);
}

/** Impedimento é o que se perderia de vez. Alerta é o que fica por fazer e a pessoa assume ao confirmar. */
async function levantar(tx: Transacao, escopo: Escopo) {
  const doRodeio = (tabela: typeof modalidades | typeof inscricoes | typeof premiacoes_homologadas | typeof sessoes_caixa) => and(eq(tabela.tenant_id, escopo.tenant_id), eq(tabela.rodeio_id, escopo.rodeio_id));
  const abertas = await contarAbertas(tx, escopo), pendentes = await listarPendentes(tx, escopo);
  const impedimentos = [
    ...abertas ? [`${plural(abertas, "volta ainda não foi homologada", "voltas ainda não foram homologadas")}. Termine e assine antes de encerrar.`] : [],
    ...pendentes.length ? [`${plural(pendentes.length, "pagamento online espera", "pagamentos online esperam")} decisão da secretaria ou do diretor.`] : [],
  ];

  const provas = await tx.select({ id: modalidades.id, nome: modalidades.nome }).from(modalidades).where(doRodeio(modalidades)).orderBy(asc(modalidades.nome), asc(modalidades.id));
  const pagas = await tx.select({ modalidade_id: inscricoes.modalidade_id }).from(inscricoes).where(and(doRodeio(inscricoes), eq(inscricoes.status_pagamento, "PAGO")));
  const premios = await tx.select().from(premiacoes_homologadas).where(doRodeio(premiacoes_homologadas));
  const voltas = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.tenant_id, escopo.tenant_id), inArray(voltas_baterias.modalidade_id, provas.map(({ id }) => id)))).orderBy(asc(voltas_baterias.numero_volta), asc(voltas_baterias.id));
  const alertas: string[] = [];
  for (const { id, nome } of provas) {
    const equipes = pagas.filter(({ modalidade_id }) => modalidade_id === id).length;
    if (!equipes) continue;
    const daProva = voltas.filter(({ modalidade_id }) => modalidade_id === id), decididas = [];
    for (const volta of daProva) if (await temCampeao(tx, volta, escopo.rodeio_id)) decididas.push(volta);
    const porDisputar = daProva.filter(({ status }) => status === "PENDENTE").length;
    if (!decididas.length) alertas.push(`${nome}: ${plural(equipes, "inscrição paga", "inscrições pagas")} e nenhuma disputa decidida. A prova não continua depois de encerrar.`);
    else if (porDisputar) alertas.push(`${nome}: ${plural(porDisputar, "volta preparada não foi disputada", "voltas preparadas não foram disputadas")}. A prova não continua depois de encerrar.`);
    for (const { forca, encerrado_por_acordo_racha } of decididas) {
      if (encerrado_por_acordo_racha === 1 || premios.some((premio) => premio.modalidade_id === id && premio.forca === forca && premio.colocacao === 1)) continue;
      alertas.push(`${nome}${forca ? `, Força ${forca}` : ""}: campeã sem prêmio assinado. Depois de encerrar não dá mais para assinar.`);
    }
  }
  const devidos = premios.filter(({ pago, valor_premio_centavos }) => pago === 0 && valor_premio_centavos > 0).length;
  if (devidos) alertas.push(`${plural(devidos, "prêmio assinado ainda não foi pago", "prêmios assinados ainda não foram pagos")}. O caixa continua abrindo para pagar.`);
  const turnos = (await tx.select({ id: sessoes_caixa.id }).from(sessoes_caixa).where(and(doRodeio(sessoes_caixa), isNull(sessoes_caixa.fechado_em)))).length;
  if (turnos) alertas.push(`${plural(turnos, "turno de caixa aberto", "turnos de caixa abertos")}. O fechamento continua disponível.`);
  return { impedimentos, alertas, versao: createHash("sha256").update(JSON.stringify(["encerramento-v1", impedimentos, alertas])).digest("hex") };
}

/** Encerrar é definitivo: a prova para, os créditos que sobraram voltam para a entidade e só o caixa segue funcionando. */
export async function aplicarEncerramento(tx: Transacao, assinatura: Assinatura, { audit_id, motivo, alertas, encerrado_em }: z.infer<typeof encerramentoEventoSchema>): Promise<z.infer<typeof resultadoEncerramentoSchema>> {
  const { tenant_id, rodeio_id, actor_id, device_id } = assinatura;
  await exigirEmAndamento(tx, assinatura);
  if (await contarAbertas(tx, assinatura)) throw new ErroEncerramento("Há volta sem homologação neste rodeio.");
  await tx.insert(audit_logs).values({ id: audit_id, tenant_id, rodeio_id, entidade_alvo: "rodeios", registro_id: rodeio_id, acao: "ENCERRAR_OPERACAO", usuario_id: actor_id, pin_verificado: 0,
    valor_anterior_json: JSON.stringify({ status: "EM_ANDAMENTO" }), valor_novo_json: JSON.stringify({ status: "ENCERRADO", alertas }), motivo, device_id, created_at: encerrado_em });
  await tx.update(rodeios).set({ status: "ENCERRADO", updated_at: encerrado_em }).where(and(eq(rodeios.id, rodeio_id), eq(rodeios.tenant_id, tenant_id)));
  await liberarReservas(tx, assinatura);
  return { rodeio_id, status: "ENCERRADO", encerrado_em };
}

export function registrarEncerramento(api: FastifyInstance, banco: Banco): void {
  const caminho = "/api/v1/rodeios/:id/encerrar-operacao";
  const paramsSchema = z.strictObject({ id: uuidV7Schema });

  api.get(caminho, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    const sessao = await exigirSessao(banco, request, PAPEIS_ENCERRAMENTO, params.data.id);
    const escopo = { tenant_id: sessao.tenantId, rodeio_id: params.data.id };
    try {
      const previa = await banco.transaction(async (tx) => { await exigirEmAndamento(tx, escopo); return previaEncerramentoSchema.parse({ rodeio_id: escopo.rodeio_id, ...await levantar(tx, escopo) }); });
      return reply.header("cache-control", "no-store").send(previa);
    } catch (erro) {
      if (erro instanceof ErroEncerramento) return reply.code(409).send({ erro: erro.message });
      throw erro;
    }
  });

  api.post(caminho, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    const corpo = encerrarOperacaoSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira a prévia e informe um motivo com pelo menos 10 caracteres." });
    const sessao = await exigirSessao(banco, request, PAPEIS_ENCERRAMENTO, params.data.id);
    const { client_mutation_id, device_id, motivo, versao_previa } = corpo.data;
    const escopo = { tenant_id: sessao.tenantId, rodeio_id: params.data.id };
    const hash = createHash("sha256").update(JSON.stringify(["encerrar-operacao", params.data.id, sessao.actorId, corpo.data])).digest("hex");
    try {
      const { dados, replay } = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) throw new ErroEncerramento("Identificador da solicitação já utilizado.");
          return { dados: resultadoEncerramentoSchema.parse(JSON.parse(recibo.result_json)), replay: true };
        }
        await exigirEmAndamento(tx, escopo);
        const { impedimentos, alertas, versao } = await levantar(tx, escopo);
        if (versao !== versao_previa) throw new ErroEncerramento("A situação do rodeio mudou; confira a prévia novamente antes de encerrar.");
        if (impedimentos.length) throw new ErroEncerramento(impedimentos.join(" "));
        const evento = encerramentoEventoSchema.parse({ audit_id: v7(), motivo, alertas, encerrado_em: new Date().toISOString() });
        const resultado = await aplicarEncerramento(tx, { ...escopo, actor_id: sessao.actorId, device_id }, evento);
        // O balcão não inscreve mais ninguém: a cópia do quadro social não tem por que ficar no computador do parque.
        const [outro] = await tx.select({ id: rodeios.id }).from(rodeios).where(and(eq(rodeios.tenant_id, escopo.tenant_id), eq(rodeios.status, "EM_ANDAMENTO"))).limit(1);
        if (!outro) await tx.delete(lacadores_entidade).where(eq(lacadores_entidade.tenant_id, escopo.tenant_id));
        await tx.insert(local_event_store).values({ ...escopo, cancha_id: null, actor_user_id: sessao.actorId, device_id, client_mutation_id, event_type: "OPERACAO_ENCERRADA", payload_json: JSON.stringify(evento), occurred_at: evento.encerrado_em });
        await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(resultado), created_at: evento.encerrado_em });
        return { dados: resultado, replay: false };
      }));
      if (!replay) { api.salas.to(`rodeio:${params.data.id}`).emit("rodeio:situacao", { rodeio_id: params.data.id, status: dados.status }); await api.midia.avisarRodeio(params.data.id); }
      return reply.header("cache-control", "no-store").send(dados);
    } catch (erro) {
      if (erro instanceof ErroEncerramento) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: erro.message });
      throw erro;
    }
  });
}
