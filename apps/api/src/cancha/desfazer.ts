import { createHash } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { resultadoBinarioSchema, tiroDeLacoConfigSchema, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { resolveNextPointer, TiroDeLacoEngine, VacaParadaEngine } from "@gestao-campeira/engines";
import type { Armada } from "@gestao-campeira/engines";
import { audit_logs, canchas, inscricao_membros, julgamentos, local_event_store, modalidades, mutation_receipts, openDatabase, ordem_chamada, rodeios, voltas_baterias } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { ErroApuracao } from "./apurar.js";
import { atualizarEliminacao } from "./eliminacao.js";
import { filaAvancouDesde } from "./fila.js";
import { ordensComWo } from "./wo-assinado.js";
import type { Placar } from "../realtime/placar.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { avisarBrete } from "../realtime/brete.js";
import { emitirInterno } from "../realtime/salas.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
const corpoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, device_id: z.string().trim().min(1).max(200) });
export const desfazerEventoSchema = z.strictObject({ julgamento_id: uuidV7Schema, audit_id: uuidV7Schema, desfeito_em: utcTimestampSchema, ocorrido_no_dispositivo_em: utcTimestampSchema.optional() });
const respostaSchema = z.strictObject({ julgamento_id: uuidV7Schema, desfeito_em: utcTimestampSchema });

type Desfazer = z.infer<typeof desfazerEventoSchema> & { tenant_id: string; rodeio_id: string; cancha_id: string; actor_id: string; device_id: string };
export async function aplicarDesfazer(tx: Transacao, entrada: Desfazer): Promise<void> {
  const [alvo] = await tx.select().from(julgamentos).where(and(eq(julgamentos.id, entrada.julgamento_id), eq(julgamentos.tenant_id, entrada.tenant_id), eq(julgamentos.rodeio_id, entrada.rodeio_id), eq(julgamentos.cancha_id, entrada.cancha_id)));
  if (!alvo || alvo.is_superseded !== 0) throw new ErroApuracao("Julgamento não está ativo nesta cancha.");
  const intervalo = Date.parse(entrada.desfeito_em) - Date.parse(alvo.created_at);
  if (intervalo < 0 || intervalo > 5000) throw new ErroApuracao("O prazo de cinco segundos para desfazer expirou.");
  if (entrada.ocorrido_no_dispositivo_em) {
    const intervaloDispositivo = Date.parse(entrada.ocorrido_no_dispositivo_em) - Date.parse(alvo.occurred_at);
    if (intervaloDispositivo < 0 || intervaloDispositivo > 5000) throw new ErroApuracao("O prazo de cinco segundos no dispositivo expirou.");
  }
  const [cancha] = await tx.select().from(canchas).where(and(eq(canchas.id, entrada.cancha_id), eq(canchas.tenant_id, entrada.tenant_id), eq(canchas.rodeio_id, entrada.rodeio_id), eq(canchas.ativa, 1)));
  const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, entrada.rodeio_id), eq(rodeios.tenant_id, entrada.tenant_id), eq(rodeios.status, "EM_ANDAMENTO")));
  const [volta] = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.id, alvo.volta_id), eq(voltas_baterias.cancha_id, entrada.cancha_id), eq(voltas_baterias.tenant_id, entrada.tenant_id), eq(voltas_baterias.status, "EM_ANDAMENTO")));
  if (!cancha || !rodeio || !volta || cancha.volta_ativa_id !== volta.id) throw new ErroApuracao("A volta não está ativa nesta cancha.");
  const [modalidade] = await tx.select().from(modalidades).where(and(eq(modalidades.id, volta.modalidade_id), eq(modalidades.tenant_id, entrada.tenant_id), eq(modalidades.rodeio_id, entrada.rodeio_id)));
  const [fila] = await tx.select().from(ordem_chamada).where(and(eq(ordem_chamada.volta_id, volta.id), eq(ordem_chamada.inscricao_id, alvo.inscricao_id)));
  if (!modalidade || !fila || !["TIRO_DE_LACO", "VACA_PARADA"].includes(modalidade.tipo_motor)) throw new ErroApuracao("Ordem ou modalidade indisponível.");
  if ((await ordensComWo(tx, volta.id)).has(fila.id)) throw new ErroApuracao("O W.O. foi assinado pela comissão. Só ela corrige, revisando as armadas com PIN.");
  const config = tiroDeLacoConfigSchema.safeParse(JSON.parse(modalidade.config_regras_json));
  if (!config.success) throw new ErroApuracao("Configuração esportiva inválida.");
  const membros = await tx.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, alvo.inscricao_id)).orderBy(asc(inscricao_membros.ordem_na_equipe));
  const todos = await tx.select().from(julgamentos).where(and(eq(julgamentos.volta_id, volta.id), eq(julgamentos.inscricao_id, alvo.inscricao_id), eq(julgamentos.is_superseded, 0)));
  const indiceAlvo = membros.findIndex((m) => m.competidor_id === alvo.competidor_id);
  if (indiceAlvo < 0 || todos.some((j) => {
    const indice = membros.findIndex((m) => m.competidor_id === j.competidor_id);
    return indice < 0 || indice > indiceAlvo || (indice === indiceAlvo && j.numero_tentativa > alvo.numero_tentativa);
  })) throw new ErroApuracao("Somente o último julgamento pode ser desfeito.");
  const ativos: Armada[] = todos.map((j) => ({ competidor_id: j.competidor_id, numero_tentativa: j.numero_tentativa, resultado_binario: resultadoBinarioSchema.parse(j.resultado_binario), is_superseded: 0 }));
  const anteriores = ativos.filter((a) => !(a.competidor_id === alvo.competidor_id && a.numero_tentativa === alvo.numero_tentativa));
  const engine = modalidade.tipo_motor === "VACA_PARADA" ? new VacaParadaEngine(config.data) : new TiroDeLacoEngine(config.data);
  let antes; let depois;
  try {
    antes = resolveNextPointer(engine.avaliarVolta(membros.map((m) => m.competidor_id), anteriores, volta.numero_volta).membros);
    depois = resolveNextPointer(engine.avaliarVolta(membros.map((m) => m.competidor_id), ativos, volta.numero_volta).membros);
  } catch { throw new ErroApuracao("Sequência de julgamentos inconsistente para desfazer."); }
  if (antes.status !== "NA_BRETE" || antes.competidor_atual_id !== alvo.competidor_id || antes.numero_tentativa !== alvo.numero_tentativa) throw new ErroApuracao("Somente o último julgamento pode ser desfeito.");
  if (depois.status === "NA_BRETE") {
    if (fila.status !== "NA_BRETE" || fila.competidor_atual_id !== depois.competidor_atual_id || fila.ordem_membro_atual !== depois.ordem_membro_atual) throw new ErroApuracao("A brete foi alterada após este julgamento.");
  } else {
    if (fila.status !== "CONCLUIDO" || fila.concluido_em !== alvo.created_at) throw new ErroApuracao("A fila foi alterada após este julgamento.");
    if (await filaAvancouDesde(tx, volta.id, fila.id, alvo.created_at)) throw new ErroApuracao("A fila avançou após este julgamento.");
    const [naBrete] = await tx.select().from(ordem_chamada).where(and(eq(ordem_chamada.volta_id, volta.id), eq(ordem_chamada.status, "NA_BRETE")));
    if (naBrete) {
      if (naBrete.chamado_em !== alvo.created_at) throw new ErroApuracao("Outra inscrição já foi chamada.");
      const [lancamento] = await tx.select({ id: julgamentos.id }).from(julgamentos).where(and(eq(julgamentos.volta_id, volta.id), eq(julgamentos.inscricao_id, naBrete.inscricao_id))).limit(1);
      if (lancamento) throw new ErroApuracao("A equipe seguinte já possui julgamento.");
      await tx.update(ordem_chamada).set({ status: "AGUARDANDO", chamado_em: null }).where(eq(ordem_chamada.id, naBrete.id));
    }
  }
  await tx.update(julgamentos).set({ is_superseded: 1 }).where(and(eq(julgamentos.id, alvo.id), eq(julgamentos.is_superseded, 0)));
  await tx.update(ordem_chamada).set({ status: "NA_BRETE", concluido_em: null, ordem_membro_atual: antes.ordem_membro_atual, competidor_atual_id: antes.competidor_atual_id }).where(eq(ordem_chamada.id, fila.id));
  await atualizarEliminacao(tx, { modalidade, volta, inscricao_id: alvo.inscricao_id, quando: entrada.desfeito_em });
  await tx.insert(audit_logs).values({ id: entrada.audit_id, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, entidade_alvo: "julgamentos", registro_id: alvo.id, acao: "DESFAZER_JULGAMENTO", usuario_id: entrada.actor_id, motivo: "Correção imediata na janela de cinco segundos", device_id: entrada.device_id, valor_anterior_json: JSON.stringify({ resultado_binario: alvo.resultado_binario }), valor_novo_json: JSON.stringify({ is_superseded: 1, ...(entrada.ocorrido_no_dispositivo_em ? { ocorrido_no_dispositivo_em: entrada.ocorrido_no_dispositivo_em } : {}) }), created_at: entrada.desfeito_em });
}

export function registrarDesfazer(api: FastifyInstance, banco: Banco, placar: Placar): void {
  api.post("/api/v1/canchas/:canchaId/julgamentos/:id/desfazer", async (request, reply) => {
    const params = z.strictObject({ canchaId: uuidV7Schema, id: uuidV7Schema }).safeParse(request.params);
    const corpo = corpoSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira os dados da correção." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const sessao = await exigirSessao(banco, request, ["JUIZ", "JUIZ_CHEFE"], cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const hash = createHash("sha256").update(JSON.stringify(["desfazer-julgamento", cancha.id, params.data.id, sessao.actorId, corpo.data])).digest("hex");
    try {
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, corpo.data.client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          return { status: 200, dados: respostaSchema.parse(JSON.parse(recibo.result_json)), replay: true, seq: 0 } as const;
        }
        const evento = { julgamento_id: params.data.id, audit_id: v7(), desfeito_em: new Date().toISOString() };
        await aplicarDesfazer(tx, { ...evento, tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_id: sessao.actorId, device_id: corpo.data.device_id });
        const dados = { julgamento_id: evento.julgamento_id, desfeito_em: evento.desfeito_em };
        const [registro] = await tx.insert(local_event_store).values({ tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_user_id: sessao.actorId, device_id: corpo.data.device_id, client_mutation_id: corpo.data.client_mutation_id, event_type: "JULGAMENTO_DESFEITO", payload_json: JSON.stringify(evento), occurred_at: evento.desfeito_em }).returning({ seq: local_event_store.seq });
        if (!registro) throw new Error("Evento de correção não registrado.");
        await tx.insert(mutation_receipts).values({ client_mutation_id: corpo.data.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: evento.desfeito_em });
        return { status: 200, dados, replay: false, seq: registro.seq } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
      if (!resultado.replay) {
        placar.desfazer(cancha.id, resultado.dados.julgamento_id, resultado.seq);
        await emitirInterno(api, banco, cancha.id, "cancha:julgamento_desfeito", resultado.dados);
        await avisarBrete(api, banco, cancha.id);
      }
      return reply.header("cache-control", "no-store").code(resultado.status).send(resultado.dados);
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      throw erro;
    }
  });
}
