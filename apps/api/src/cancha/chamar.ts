import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import type { CanchaEventType, roleSchema } from "@gestao-campeira/contracts";
import { canchas, local_event_store, mutation_receipts, openDatabase } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { avisarBrete } from "../realtime/brete.js";
import { ErroApuracao } from "./apurar.js";
import { aplicarChamada, aplicarPulo, aplicarRechamada, chamadaEventoSchema, motivoFilaSchema, PAPEIS_FILA, PAPEIS_RECHAMADA, puloEventoSchema, rechamadaEventoSchema } from "./fila.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Contexto = { tenant_id: string; rodeio_id: string; cancha_id: string; actor_id: string; device_id: string; agora: string };
type Pedido = { client_mutation_id: string; device_id: string };
const baseSchema = z.strictObject({ client_mutation_id: uuidV7Schema, device_id: z.string().trim().min(1).max(200) });
const alvoSchema = z.strictObject({ volta_id: uuidV7Schema, inscricao_id: uuidV7Schema });
const chamadaSchema = baseSchema.extend({ esperada: alvoSchema.optional() });
const decisaoSchema = baseSchema.extend({ ...alvoSchema.shape, motivo: motivoFilaSchema });

type Rota<E extends Pedido, R> = {
  caminho: string; acao: string; papeis: readonly z.infer<typeof roleSchema>[]; evento: CanchaEventType; corpo: z.ZodType<E>; resultado: z.ZodType<R>;
  aplicar: (tx: Transacao, contexto: Contexto, entrada: E) => Promise<R>;
};

export function registrarChamada(api: FastifyInstance, banco: Banco): void {
  registrarRotaFila(api, banco, { caminho: "chamar-proximo", acao: "chamar-proximo", papeis: PAPEIS_FILA, evento: "BRETE_PONTEIRO_ATUALIZADO", corpo: chamadaSchema, resultado: chamadaEventoSchema,
    aplicar: (tx, { agora, ...escopo }, { esperada }) => aplicarChamada(tx, { ...escopo, chamado_em: agora, esperada }) });
  registrarRotaFila(api, banco, { caminho: "pular", acao: "pular", papeis: PAPEIS_FILA, evento: "INSCRICAO_PULADA_FILA", corpo: decisaoSchema, resultado: puloEventoSchema,
    aplicar: (tx, { agora, ...escopo }, { volta_id, inscricao_id, motivo }) => aplicarPulo(tx, { ...escopo, volta_id, inscricao_id, motivo, audit_id: v7(), pulado_em: agora }) });
  registrarRotaFila(api, banco, { caminho: "rechamar", acao: "rechamar", papeis: PAPEIS_RECHAMADA, evento: "INSCRICAO_RECHAMADA_FILA", corpo: decisaoSchema, resultado: rechamadaEventoSchema,
    aplicar: (tx, { agora, ...escopo }, { volta_id, inscricao_id, motivo }) => aplicarRechamada(tx, { ...escopo, volta_id, inscricao_id, motivo, audit_id: v7(), rechamada_em: agora }) });
}

// Chamar, pular e rechamar movem a mesma fila: autorização, recibo, evento e aviso seguem um só caminho.
function registrarRotaFila<E extends Pedido, R>(api: FastifyInstance, banco: Banco, rota: Rota<E, R>): void {
  api.post(`/api/v1/canchas/:canchaId/${rota.caminho}`, async (request, reply) => {
    const params = z.strictObject({ canchaId: uuidV7Schema }).safeParse(request.params);
    const corpo = rota.corpo.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira os dados da chamada." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const sessao = await exigirSessao(banco, request, rota.papeis, cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const entrada = corpo.data;
    const hash = createHash("sha256").update(JSON.stringify([rota.acao, cancha.id, sessao.actorId, entrada])).digest("hex");
    try {
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, entrada.client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) throw new ErroApuracao("Identificador da solicitação já utilizado.");
          return { dados: rota.resultado.parse(JSON.parse(recibo.result_json)), replay: true };
        }
        const agora = new Date().toISOString();
        const dados = await rota.aplicar(tx, { tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_id: sessao.actorId, device_id: entrada.device_id, agora }, entrada);
        await tx.insert(local_event_store).values({ tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_user_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id, event_type: rota.evento, payload_json: JSON.stringify(dados), occurred_at: agora });
        await tx.insert(mutation_receipts).values({ client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: agora });
        return { dados, replay: false };
      }));
      if (!resultado.replay) await avisarBrete(api, banco, cancha.id);
      return reply.header("cache-control", "no-store").code(200).send(resultado.dados);
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      throw erro;
    }
  });
}
