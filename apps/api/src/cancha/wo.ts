import { createHash } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { declararWoSchema, tiroDeLacoConfigSchema, utcTimestampSchema, uuidV7Schema, woDeclaradoSchema } from "@gestao-campeira/contracts";
import { resolveNextPointer, TiroDeLacoEngine, VacaParadaEngine } from "@gestao-campeira/engines";
import type { Armada } from "@gestao-campeira/engines";
import { audit_logs, canchas, inscricao_membros, inscricoes, julgamentos, local_event_store, modalidades, mutation_receipts, openDatabase, ordem_chamada } from "@gestao-campeira/db";
import { conferirPin, resumoDoPin } from "../auth/pin.js";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { avisarBrete } from "../realtime/brete.js";
import type { Placar } from "../realtime/placar.js";
import { ErroApuracao } from "./apurar.js";
import { atualizarEliminacao } from "./eliminacao.js";
import { exigirVoltaAtiva } from "./fila.js";
import { woAuditadoSchema } from "./wo-assinado.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
export const PAPEIS_WO = ["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"] as const;
const identidadeSchema = z.strictObject({ id: uuidV7Schema, client_mutation_id: uuidV7Schema });
export const woEventoSchema = z.strictObject({
  volta_id: uuidV7Schema, inscricao_id: uuidV7Schema, ordem_id: uuidV7Schema, audit_id: uuidV7Schema, motivo: z.string().trim().min(10).max(1000), declarado_em: utcTimestampSchema,
  // Uma equipe tem no máximo dez integrantes; o teto só impede que um evento adulterado cresça sem limite.
  armadas: z.array(identidadeSchema.extend({ competidor_id: uuidV7Schema, numero_tentativa: z.number().int().positive() })).min(1).max(500),
});
type EventoWo = z.infer<typeof woEventoSchema>;
type Declaracao = Pick<EventoWo, "volta_id" | "inscricao_id" | "audit_id" | "motivo" | "declarado_em"> & {
  tenant_id: string; rodeio_id: string; cancha_id: string; actor_id: string; device_id: string;
  /** O Hub cria os identificadores; o espelho repete os que recebeu e confere o restante. */
  identificar: (indice: number) => z.infer<typeof identidadeSchema> | undefined;
};

/**
 * Encerra a equipe pulada com W.O. em todas as armadas da volta. Pular nunca chega aqui sozinho: é sempre uma decisão assinada.
 * A pontuação e a eliminação saem do motor da modalidade, como em qualquer volta zerada. A brete e o restante da fila não se movem.
 */
export async function aplicarWo(tx: Transacao, entrada: Declaracao): Promise<EventoWo> {
  const volta = await exigirVoltaAtiva(tx, entrada, entrada.volta_id);
  const [item] = await tx.select().from(ordem_chamada).where(and(eq(ordem_chamada.volta_id, volta.id), eq(ordem_chamada.inscricao_id, entrada.inscricao_id)));
  const [inscricao] = await tx.select({ id: inscricoes.id }).from(inscricoes).where(and(eq(inscricoes.id, entrada.inscricao_id), eq(inscricoes.tenant_id, entrada.tenant_id), eq(inscricoes.rodeio_id, entrada.rodeio_id)));
  if (!item || !inscricao) throw new ErroApuracao("Inscrição fora da ordem desta volta.");
  if (item.status !== "PULADO") throw new ErroApuracao("O W.O. só vale para equipe pulada. Atualize a tela antes de decidir.");
  const [modalidade] = await tx.select().from(modalidades).where(and(eq(modalidades.id, volta.modalidade_id), eq(modalidades.tenant_id, entrada.tenant_id), eq(modalidades.rodeio_id, entrada.rodeio_id)));
  if (!modalidade || !["TIRO_DE_LACO", "VACA_PARADA"].includes(modalidade.tipo_motor)) throw new ErroApuracao("Motor esportivo indisponível para esta modalidade.");
  const membros = await tx.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricao.id)).orderBy(asc(inscricao_membros.ordem_na_equipe));
  if (membros.length !== modalidade.tamanho_equipe || membros.some((membro, indice) => membro.ordem_na_equipe !== indice + 1)) throw new ErroApuracao("A formação da equipe precisa de conferência.");
  const anteriores = await tx.select().from(julgamentos).where(and(eq(julgamentos.volta_id, volta.id), eq(julgamentos.inscricao_id, inscricao.id)));
  if (anteriores.some((armada) => armada.is_superseded === 0)) throw new ErroApuracao("A equipe já tem armada lançada nesta volta.");

  const lancadas: Armada[] = [], armadas: EventoWo["armadas"] = [];
  try {
    const regras = tiroDeLacoConfigSchema.parse(JSON.parse(modalidade.config_regras_json));
    const engine = modalidade.tipo_motor === "VACA_PARADA" ? new VacaParadaEngine(regras) : new TiroDeLacoEngine(regras);
    const ids = membros.map(({ competidor_id }) => competidor_id);
    // O motor diz qual é a próxima armada até a volta da equipe acabar: o limite de cada integrante é o da modalidade.
    const proxima = () => resolveNextPointer(engine.avaliarVolta(ids, lancadas, volta.numero_volta).membros);
    for (let ponteiro = proxima(); ponteiro.status === "NA_BRETE"; ponteiro = proxima()) {
      const identidade = entrada.identificar(armadas.length), casa = { competidor_id: ponteiro.competidor_atual_id, numero_tentativa: ponteiro.numero_tentativa };
      if (!identidade) throw new ErroApuracao("O W.O. não cobre todas as armadas da equipe.");
      armadas.push({ ...identidade, ...casa });
      lancadas.push({ ...casa, resultado_binario: "WO", is_superseded: 0 });
    }
  } catch (erro) { throw erro instanceof ErroApuracao ? erro : new ErroApuracao("Configuração esportiva inválida."); }

  await tx.insert(julgamentos).values(armadas.map((armada) => ({ ...armada, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, cancha_id: entrada.cancha_id, volta_id: volta.id, inscricao_id: inscricao.id,
    resultado_binario: "WO", juiz_id: entrada.actor_id, device_id: entrada.device_id, occurred_at: entrada.declarado_em, created_at: entrada.declarado_em })));
  // Uma armada desfeita antes do pulo continua no histórico e passa a apontar para o que valeu no lugar dela.
  for (const { id, competidor_id, numero_tentativa } of armadas) {
    for (const desfeita of anteriores.filter((anterior) => anterior.superseded_by === null && anterior.conflict_review_required === 0 && anterior.competidor_id === competidor_id && anterior.numero_tentativa === numero_tentativa)) {
      await tx.update(julgamentos).set({ superseded_by: id }).where(and(eq(julgamentos.id, desfeita.id), isNull(julgamentos.superseded_by)));
    }
  }
  await tx.update(ordem_chamada).set({ status: "CONCLUIDO", concluido_em: entrada.declarado_em }).where(eq(ordem_chamada.id, item.id));
  await atualizarEliminacao(tx, { modalidade, volta, inscricao_id: inscricao.id, quando: entrada.declarado_em });
  await tx.insert(audit_logs).values({ id: entrada.audit_id, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, entidade_alvo: "ordem_chamada", registro_id: item.id, acao: "DECLARAR_WO", usuario_id: entrada.actor_id, pin_verificado: 1, motivo: entrada.motivo, device_id: entrada.device_id,
    valor_anterior_json: JSON.stringify({ status: "PULADO" }), valor_novo_json: JSON.stringify(woAuditadoSchema.parse({ status: "CONCLUIDO", resultado: "WO", total_armadas: armadas.length, armadas: armadas.map(({ id }) => id) })), created_at: entrada.declarado_em });
  return { volta_id: volta.id, inscricao_id: inscricao.id, ordem_id: item.id, audit_id: entrada.audit_id, motivo: entrada.motivo, declarado_em: entrada.declarado_em, armadas };
}

export function registrarWo(api: FastifyInstance, banco: Banco, segredo: string, placar: Placar): void {
  api.post("/api/v1/canchas/:canchaId/declarar-wo", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.strictObject({ canchaId: uuidV7Schema }).safeParse(request.params);
    const corpo = declararWoSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Informe o PIN e o motivo do W.O. com pelo menos dez letras." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const sessao = await exigirSessao(banco, request, PAPEIS_WO, cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const { pin, ...entrada } = corpo.data;
    const hash = createHash("sha256").update(JSON.stringify(["declarar-wo", cancha.id, sessao.actorId, entrada, resumoDoPin(segredo, pin)])).digest("hex");
    try {
      const pinValido = await conferirPin(banco, sessao, pin, PAPEIS_WO);
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, entrada.client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          return { status: 200, dados: woDeclaradoSchema.parse(JSON.parse(recibo.result_json)), evento: null } as const;
        }
        if (!await pinValido(tx)) return { status: 403, erro: "PIN inválido ou perfil sem autorização." } as const;
        const evento = await aplicarWo(tx, { volta_id: entrada.volta_id, inscricao_id: entrada.inscricao_id, motivo: entrada.motivo, audit_id: v7(), declarado_em: new Date().toISOString(), identificar: () => ({ id: v7(), client_mutation_id: v7() }),
          tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_id: sessao.actorId, device_id: entrada.device_id });
        const dados = { volta_id: evento.volta_id, inscricao_id: evento.inscricao_id, declarado_em: evento.declarado_em, armadas: evento.armadas.length };
        const [registro] = await tx.insert(local_event_store).values({ tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_user_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id, event_type: "INSCRICAO_WO_PIN", payload_json: JSON.stringify(evento), occurred_at: evento.declarado_em }).returning({ seq: local_event_store.seq });
        if (!registro) throw new Error("Evento de W.O. não registrado.");
        await tx.insert(mutation_receipts).values({ client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: evento.declarado_em });
        return { status: 200, dados, evento: { ...evento, seq: registro.seq } } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
      const { evento } = resultado;
      if (evento) {
        placar.declararWo(cancha.id, evento.armadas.map(({ id }) => ({ seq: evento.seq, julgamento_id: id, volta_id: evento.volta_id, inscricao_id: evento.inscricao_id, resultado_binario: "WO" })));
        await avisarBrete(api, banco, cancha.id);
      }
      return reply.header("cache-control", "no-store").send(resultado.dados);
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      throw erro;
    }
  });
}
