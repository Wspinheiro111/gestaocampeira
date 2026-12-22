import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { armadaRecusadaSchema, desconsiderarArmadasSchema, situacaoArmadasSchema, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, canchas, inscricoes, julgamentos, local_event_store, mutation_receipts, openDatabase, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { conferirPin, resumoDoPin } from "../auth/pin.js";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { ErroApuracao } from "./apurar.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
const PAPEIS_COMISSAO = ["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"] as const;
export const desconsideradasEventoSchema = z.strictObject({
  registrado_em: utcTimestampSchema, motivo: z.string().trim().min(10).max(1000),
  armadas: z.array(armadaRecusadaSchema.extend({ audit_id: uuidV7Schema })).min(1).max(50),
});
type Desconsideracao = z.infer<typeof desconsideradasEventoSchema> & { tenant_id: string; rodeio_id: string; cancha_id: string; actor_id: string; device_id: string };

/**
 * Registra que a comissão decidiu não aproveitar armadas que o Hub recusou. Nenhum julgamento é criado ou alterado:
 * a decisão original fica inteira na auditoria e o identificador é reservado para que a armada não entre depois.
 */
export async function aplicarDesconsideracao(tx: Transacao, entrada: Desconsideracao): Promise<void> {
  const ids = entrada.armadas.map((armada) => armada.julgamento.client_mutation_id);
  if (new Set(ids).size !== ids.length) throw new ErroApuracao("A mesma armada foi informada mais de uma vez.");
  const recebidas = await tx.select({ id: mutation_receipts.client_mutation_id }).from(mutation_receipts).where(inArray(mutation_receipts.client_mutation_id, ids));
  if (recebidas.length) throw new ErroApuracao("O Hub já registrou uma destas armadas. Sincronize a fila antes de decidir.");
  const juizes = [...new Set(entrada.armadas.map((armada) => armada.juiz_id))];
  const contas = await tx.select({ id: usuarios.id }).from(usuarios).where(and(inArray(usuarios.id, juizes), eq(usuarios.tenant_id, entrada.tenant_id)));
  if (contas.length !== juizes.length) throw new ErroApuracao("O jurado responsável não pertence a esta entidade.");
  // A volta ou a inscrição podem não existir se o Hub voltou de uma cópia antiga; o que não pode é pertencerem a outro escopo.
  const voltas = await tx.select().from(voltas_baterias).where(inArray(voltas_baterias.id, [...new Set(entrada.armadas.map((armada) => armada.julgamento.volta_id))]));
  const equipes = await tx.select({ tenant: inscricoes.tenant_id, rodeio: inscricoes.rodeio_id }).from(inscricoes).where(inArray(inscricoes.id, [...new Set(entrada.armadas.map((armada) => armada.julgamento.inscricao_id))]));
  if (voltas.some((volta) => volta.tenant_id !== entrada.tenant_id || volta.cancha_id !== entrada.cancha_id) || equipes.some((equipe) => equipe.tenant !== entrada.tenant_id || equipe.rodeio !== entrada.rodeio_id)) throw new ErroApuracao("Há armada de outra cancha ou de outro rodeio.");
  for (const { audit_id, juiz_id, julgamento, cancelamento } of entrada.armadas) {
    await tx.insert(audit_logs).values({ id: audit_id, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, entidade_alvo: "julgamentos", registro_id: julgamento.client_mutation_id, acao: "DESCONSIDERAR_ARMADA_RECUSADA",
      usuario_id: entrada.actor_id, pin_verificado: 1, valor_anterior_json: JSON.stringify({ juiz_id, julgamento, cancelamento }), valor_novo_json: JSON.stringify({ aproveitada: false }), motivo: entrada.motivo, device_id: entrada.device_id, created_at: entrada.registrado_em });
    const hash = createHash("sha256").update(JSON.stringify(["armada-desconsiderada", julgamento.client_mutation_id])).digest("hex");
    await tx.insert(mutation_receipts).values({ client_mutation_id: julgamento.client_mutation_id, tenant_id: entrada.tenant_id, request_hash: hash, result_json: JSON.stringify({ desconsiderada: true }), created_at: entrada.registrado_em });
  }
}

export function registrarRecusadas(api: FastifyInstance, banco: Banco, segredo: string): void {
  api.post("/api/v1/canchas/:canchaId/armadas-recusadas/desconsiderar", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.strictObject({ canchaId: uuidV7Schema }).safeParse(request.params);
    const corpo = desconsiderarArmadasSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira o motivo e as armadas informadas." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const sessao = await exigirSessao(banco, request, PAPEIS_COMISSAO, cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const { pin, ...entrada } = corpo.data;
    const hash = createHash("sha256").update(JSON.stringify(["desconsiderar-armadas", cancha.id, sessao.actorId, entrada, resumoDoPin(segredo, pin)])).digest("hex");
    try {
      const pinValido = await conferirPin(banco, sessao, pin, PAPEIS_COMISSAO);
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, entrada.client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          return { status: 200, dados: z.strictObject({ desconsideradas: z.number().int().positive() }).parse(JSON.parse(recibo.result_json)) } as const;
        }
        if (!await pinValido(tx)) return { status: 403, erro: "PIN inválido ou perfil sem autorização." } as const;
        if (entrada.armadas.some((armada) => armada.julgamento.client_mutation_id === entrada.client_mutation_id)) throw new ErroApuracao("O identificador da decisão deve ser diferente do identificador da armada.");
        const evento = { registrado_em: new Date().toISOString(), motivo: entrada.motivo, armadas: entrada.armadas.map((armada) => ({ ...armada, audit_id: v7() })) };
        await aplicarDesconsideracao(tx, { ...evento, tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_id: sessao.actorId, device_id: entrada.device_id });
        const dados = { desconsideradas: evento.armadas.length };
        await tx.insert(local_event_store).values({ tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_user_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id, event_type: "ARMADA_RECUSADA_DESCONSIDERADA", payload_json: JSON.stringify(evento), occurred_at: evento.registrado_em });
        await tx.insert(mutation_receipts).values({ client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: evento.registrado_em });
        return { status: 200, dados } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
      return reply.header("cache-control", "no-store").send(resultado.dados);
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      throw erro;
    }
  });

  /** Situação das armadas de um aparelho: conclui conflitos já revistos e encontra confirmações que uma cópia antiga perdeu. */
  api.get("/api/v1/canchas/:canchaId/armadas/situacao", async (request, reply) => {
    const params = z.strictObject({ canchaId: uuidV7Schema }).safeParse(request.params);
    const consulta = z.strictObject({ ids: z.string().max(1600).transform((texto) => [...new Set(texto.split(","))]).pipe(z.array(uuidV7Schema).min(1).max(40)) }).safeParse(request.query);
    if (!params.success || !consulta.success) return reply.code(422).send({ erro: "Confira as armadas consultadas." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const sessao = await exigirSessao(banco, request, ["JUIZ", ...PAPEIS_COMISSAO], cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const { ids } = consulta.data;
    try {
      const armadas = await repetirTransacao(() => banco.transaction(async (tx) => {
        const recebidas = await tx.select().from(julgamentos).where(and(inArray(julgamentos.client_mutation_id, ids), eq(julgamentos.tenant_id, sessao.tenantId), eq(julgamentos.rodeio_id, cancha.rodeio_id), eq(julgamentos.cancha_id, cancha.id)));
        const ativos = recebidas.length ? await tx.select().from(julgamentos).where(and(inArray(julgamentos.volta_id, [...new Set(recebidas.map((item) => item.volta_id))]), inArray(julgamentos.inscricao_id, [...new Set(recebidas.map((item) => item.inscricao_id))]), eq(julgamentos.is_superseded, 0))) : [];
        const desconsideradas = await tx.select({ id: audit_logs.registro_id }).from(audit_logs).where(and(inArray(audit_logs.registro_id, ids), eq(audit_logs.acao, "DESCONSIDERAR_ARMADA_RECUSADA"), eq(audit_logs.tenant_id, sessao.tenantId), eq(audit_logs.rodeio_id, cancha.rodeio_id)));
        return ids.map((id) => {
          const recebida = recebidas.find((item) => item.client_mutation_id === id);
          if (!recebida) return { client_mutation_id: id, situacao: desconsideradas.some((item) => item.id === id) ? "DESCONSIDERADA" : "DESCONHECIDA", resultado_ativo: null };
          const ativo = ativos.find((item) => item.volta_id === recebida.volta_id && item.inscricao_id === recebida.inscricao_id && item.competidor_id === recebida.competidor_id && item.numero_tentativa === recebida.numero_tentativa);
          return { client_mutation_id: id, situacao: recebida.conflict_review_required === 1 ? "CONFLITO_PENDENTE" : "REGISTRADA", resultado_ativo: ativo?.resultado_binario ?? null };
        });
      }));
      return reply.header("cache-control", "no-store").send(situacaoArmadasSchema.parse({ armadas }));
    } catch (erro) {
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      throw erro;
    }
  });
}
