import { createHash, createHmac } from "node:crypto";
import { compare } from "bcryptjs";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { resultadoBinarioSchema, revisaoJulgamentoSchema, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, canchas, homologacao_pin, julgamentos, local_event_store, modalidades, mutation_receipts, openDatabase, rodeios, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { ErroApuracao } from "./apurar.js";
import { atualizarEliminacao } from "./eliminacao.js";
import { recalcularRevisao } from "./recalcular-revisao.js";
import type { Placar } from "../realtime/placar.js";
import { avisarBrete } from "../realtime/brete.js";
import { emitirInterno } from "../realtime/salas.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
const corpoSchema = revisaoJulgamentoSchema.extend({ device_id: z.string().trim().min(1).max(200) }).strict();
export const revisaoEventoSchema = z.strictObject({ julgamento_id: uuidV7Schema, substituto_id: uuidV7Schema, audit_id: uuidV7Schema, pin_evidencia_id: uuidV7Schema, resultado_binario: resultadoBinarioSchema, motivo: z.string().trim().min(10).max(1000), revisado_em: utcTimestampSchema });
type Revisao = z.infer<typeof revisaoEventoSchema> & { tenant_id: string; rodeio_id: string; cancha_id: string; actor_id: string; device_id: string; client_mutation_id: string };

export async function aplicarRevisao(tx: Transacao, entrada: Revisao) {
  const [alvo] = await tx.select().from(julgamentos).where(and(eq(julgamentos.id, entrada.julgamento_id), eq(julgamentos.tenant_id, entrada.tenant_id), eq(julgamentos.rodeio_id, entrada.rodeio_id), eq(julgamentos.cancha_id, entrada.cancha_id)));
  if (!alvo || (alvo.is_superseded === 1 && alvo.conflict_review_required !== 1)) throw new ErroApuracao("Julgamento indisponível para revisão.");
  const [cancha] = await tx.select().from(canchas).where(and(eq(canchas.id, entrada.cancha_id), eq(canchas.tenant_id, entrada.tenant_id), eq(canchas.rodeio_id, entrada.rodeio_id), eq(canchas.ativa, 1)));
  const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, entrada.rodeio_id), eq(rodeios.tenant_id, entrada.tenant_id), eq(rodeios.status, "EM_ANDAMENTO")));
  const [volta] = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.id, alvo.volta_id), eq(voltas_baterias.cancha_id, entrada.cancha_id), eq(voltas_baterias.tenant_id, entrada.tenant_id), eq(voltas_baterias.status, "EM_ANDAMENTO")));
  if (!cancha || !rodeio || !volta || cancha.volta_ativa_id !== volta.id) throw new ErroApuracao("A volta não está ativa nesta cancha.");
  const [modalidade] = await tx.select().from(modalidades).where(and(eq(modalidades.id, volta.modalidade_id), eq(modalidades.tenant_id, entrada.tenant_id), eq(modalidades.rodeio_id, entrada.rodeio_id)));
  if (!modalidade || !["TIRO_DE_LACO", "VACA_PARADA"].includes(modalidade.tipo_motor)) throw new ErroApuracao("A modalidade não possui julgamento binário habilitado.");
  const [ativo] = await tx.select().from(julgamentos).where(and(eq(julgamentos.volta_id, alvo.volta_id), eq(julgamentos.inscricao_id, alvo.inscricao_id), eq(julgamentos.competidor_id, alvo.competidor_id), eq(julgamentos.numero_tentativa, alvo.numero_tentativa), eq(julgamentos.is_superseded, 0)));
  if (!ativo || !resultadoBinarioSchema.safeParse(ativo.resultado_binario).success) throw new ErroApuracao("Não há decisão binária ativa para esta tentativa.");
  if ((ativo.resultado_binario === "REPETICAO") !== (entrada.resultado_binario === "REPETICAO")) {
    await recalcularRevisao(tx, { ativo, resultado: entrada.resultado_binario, regras: modalidade.config_regras_json, motor: modalidade.tipo_motor,
      numeroVolta: volta.numero_volta, tenantId: entrada.tenant_id, rodeioId: entrada.rodeio_id, revisadoEm: entrada.revisado_em });
  }
  await tx.update(julgamentos).set({ is_superseded: 1 }).where(and(eq(julgamentos.id, ativo.id), eq(julgamentos.is_superseded, 0)));
  await tx.insert(julgamentos).values({ ...ativo, id: entrada.substituto_id, client_mutation_id: entrada.client_mutation_id, resultado_binario: entrada.resultado_binario, is_superseded: 0, superseded_by: null, conflict_review_required: 0, juiz_id: entrada.actor_id, device_id: entrada.device_id, hub_event_seq: null, synced_at: null, occurred_at: entrada.revisado_em, created_at: entrada.revisado_em });
  await tx.update(julgamentos).set({ superseded_by: entrada.substituto_id }).where(eq(julgamentos.id, ativo.id));
  await atualizarEliminacao(tx, { modalidade, volta, inscricao_id: ativo.inscricao_id, quando: entrada.revisado_em });
  if (alvo.conflict_review_required === 1) await tx.update(julgamentos).set({ conflict_review_required: 0 }).where(eq(julgamentos.id, alvo.id));
  await tx.insert(audit_logs).values({ id: entrada.audit_id, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, entidade_alvo: "julgamentos", registro_id: alvo.id, acao: "REVISAR_JULGAMENTO", usuario_id: entrada.actor_id, pin_verificado: 1, valor_anterior_json: JSON.stringify({ julgamento_ativo_id: ativo.id, resultado_binario: ativo.resultado_binario }), valor_novo_json: JSON.stringify({ julgamento_id: entrada.substituto_id, resultado_binario: entrada.resultado_binario }), motivo: entrada.motivo, device_id: entrada.device_id, created_at: entrada.revisado_em });
  await tx.insert(homologacao_pin).values({ id: entrada.pin_evidencia_id, client_mutation_id: entrada.client_mutation_id, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, volta_id: alvo.volta_id, usuario_id: entrada.actor_id, audit_log_id: entrada.audit_id, acao: "REVISAR_JULGAMENTO", verificado_em: entrada.revisado_em });
  return { anterior_id: ativo.id, volta_id: ativo.volta_id, inscricao_id: ativo.inscricao_id };
}

export function registrarRevisao(api: FastifyInstance, banco: Banco, segredo: string, placar: Placar): void {
  api.post("/api/v1/canchas/:canchaId/julgamentos/:id/revisar", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.strictObject({ canchaId: uuidV7Schema, id: uuidV7Schema }).safeParse(request.params);
    const corpo = corpoSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira os dados da revisão." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const sessao = await exigirSessao(banco, request, ["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"], cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const entrada = corpo.data;
    const pinHash = createHmac("sha256", segredo).update(entrada.pin).digest("hex");
    const hash = createHash("sha256").update(JSON.stringify(["revisar-julgamento", cancha.id, params.data.id, sessao.actorId, entrada.client_mutation_id, entrada.device_id, entrada.resultado_binario, entrada.motivo, pinHash])).digest("hex");
    try {
      // A conferência bcrypt ocorre fora da trava; hash e perfil são revalidados na transação.
      const [atorAntes] = await banco.select({ pin: usuarios.pin_cancha_hash, papel: usuarios.role }).from(usuarios).where(and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1)));
      const pinConfere = !!atorAntes?.pin && ["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"].includes(atorAntes.papel) && await compare(entrada.pin, atorAntes.pin);
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, entrada.client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          return { status: 200, dados: z.strictObject({ julgamento_id: uuidV7Schema }).parse(JSON.parse(recibo.result_json)), replay: true } as const;
        }
        const [ator] = await tx.select({ pin: usuarios.pin_cancha_hash, papel: usuarios.role }).from(usuarios).where(and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1)));
        if (!pinConfere || !ator?.pin || ator.pin !== atorAntes?.pin || ator.papel !== atorAntes?.papel || !["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"].includes(ator.papel)) return { status: 403, erro: "PIN inválido ou perfil sem autorização." } as const;
        const evento = { julgamento_id: params.data.id, substituto_id: v7(), audit_id: v7(), pin_evidencia_id: v7(), resultado_binario: entrada.resultado_binario, motivo: entrada.motivo, revisado_em: new Date().toISOString() };
        const detalhes = await aplicarRevisao(tx, { ...evento, tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id });
        const dados = { julgamento_id: evento.substituto_id };
        const [registro] = await tx.insert(local_event_store).values({ tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_user_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id, event_type: "JULGAMENTO_REVISADO", payload_json: JSON.stringify(evento), occurred_at: evento.revisado_em }).returning({ seq: local_event_store.seq });
        if (!registro) throw new Error("Evento de revisão não registrado.");
        await tx.insert(mutation_receipts).values({ client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: evento.revisado_em });
        return { status: 200, dados, detalhes, seq: registro.seq, replay: false } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
      if (!resultado.replay) {
        placar.revisar(cancha.id, resultado.detalhes.anterior_id, { seq: resultado.seq, julgamento_id: resultado.dados.julgamento_id, volta_id: resultado.detalhes.volta_id, inscricao_id: resultado.detalhes.inscricao_id, resultado_binario: entrada.resultado_binario });
        await emitirInterno(api, banco, cancha.id, "cancha:julgamento_revisado", { ...resultado.dados, revisado: true });
        await avisarBrete(api, banco, cancha.id);
      }
      return reply.header("cache-control", "no-store").code(resultado.status).send(resultado.dados);
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: erro.message });
      throw erro;
    }
  });
}
