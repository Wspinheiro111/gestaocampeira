import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { decisaoOnlineSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { inscricoes, local_event_store, mutation_receipts, openDatabase } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { repetirTransacao } from "../db/transacao.js";
import { jsonCanonico } from "../prefila/rotas.js";
import { avisarBrete } from "../realtime/brete.js";
import { ErroInscricao } from "./equipe.js";
import { aplicarDecisaoOnline, detalharPendentes, listarPendentes, REGRAS_ONLINE } from "./online.js";
import type { ComandoOnline } from "./online.js";
import { responderErro } from "./rotas-balcao.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const rodeioSchema = z.strictObject({ id: uuidV7Schema });
const inscricaoSchema = rodeioSchema.extend({ inscId: uuidV7Schema });
const resultadoSchema = z.strictObject({ inscricao_id: uuidV7Schema, codigo_formacao: z.string(), status_pagamento: z.string(), posicao: z.number().int().positive().nullable() });

/** Pagamentos e estornos online que chegaram com a prova correndo. Só o Hub decide, porque só ele conhece a fila da cancha. */
export function registrarDecisoesOnline(api: FastifyInstance, banco: Banco): void {
  api.get("/api/v1/rodeios/:id/inscricoes/online-pendentes", async (request, reply) => {
    const params = rodeioSchema.safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    const sessao = await exigirSessao(banco, request, ["SECRETARIA", "DIRETOR_CAMPEIRO", "PATRAO", "TESOUREIRO"], params.data.id);
    const pendentes = await banco.transaction((tx) => detalharPendentes(tx, { tenant_id: sessao.tenantId, rodeio_id: params.data.id }));
    return reply.header("cache-control", "no-store").send({ pendentes });
  });

  api.post("/api/v1/rodeios/:id/inscricoes/:inscId/decisao-online", async (request, reply) => {
    const params = inscricaoSchema.safeParse(request.params);
    const corpo = decisaoOnlineSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira a decisão e o motivo, com pelo menos 10 caracteres." });
    const { id: rodeio_id, inscId } = params.data;
    const decisao = corpo.data;
    const sessao = await exigirSessao(banco, request, REGRAS_ONLINE[decisao.acao].papeis, rodeio_id);
    const escopo = { tenant_id: sessao.tenantId, rodeio_id }, { client_mutation_id, device_id } = decisao;
    const hash = createHash("sha256").update(jsonCanonico(["decisao-online", rodeio_id, inscId, sessao.actorId, decisao])).digest("hex");
    try {
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) throw new ErroInscricao(409, "Identificador da solicitação já utilizado.");
          return { dados: resultadoSchema.parse(JSON.parse(recibo.result_json)), canchaId: null };
        }
        const [inscricao] = await tx.select({ codigo: inscricoes.codigo_formacao, tenant_id: inscricoes.tenant_id, rodeio_id: inscricoes.rodeio_id }).from(inscricoes).where(eq(inscricoes.id, inscId));
        if (!inscricao || inscricao.tenant_id !== sessao.tenantId || inscricao.rodeio_id !== rodeio_id) throw new ErroInscricao(404, "Inscrição não encontrada.");
        const pendente = (await listarPendentes(tx, escopo, { inscricao_id: inscId })).find(({ transacao }) => transacao.id === decisao.transacao_id);
        if (!pendente) throw new ErroInscricao(409, "Esta inscrição não tem pagamento ou estorno aguardando decisão.");
        const falta = pendente.pagamento.faltaCentavos;
        // Conferido só aqui: a nuvem repete a decisão e pode já saber de um pagamento que o Hub ainda não recebeu.
        if (decisao.acao === "INCLUIR" && falta > 0) throw new ErroInscricao(409, "Falta receber parte desta inscrição. Receba a diferença no caixa ou marque para devolver.");
        if (decisao.acao === "COMPLETAR" && falta !== decisao.valor_previsto_centavos) throw new ErroInscricao(409, "O valor que falta mudou. Atualize a tela e confira antes de receber.");
        if (decisao.acao === "COMPLETAR" && falta === 0) throw new ErroInscricao(409, "Esta inscrição já está inteira. Inclua a equipe na prova sem cobrar nada.");
        const comEncaixe = decisao.acao === "INCLUIR" || decisao.acao === "COMPLETAR";
        const agora = new Date().toISOString();
        const comando: ComandoOnline = {
          acao: decisao.acao, inscricao_id: inscId, transacao_id: decisao.transacao_id, motivo: decisao.acao === "INCLUIR" ? "Pagamento online recebido com o rodeio em andamento e incluído pela secretaria" : decisao.acao === "COMPLETAR" ? "Pagamento online em partes completado no caixa pela secretaria" : decisao.motivo,
          completar: decisao.acao === "COMPLETAR" ? { sessao_caixa_id: decisao.sessao_caixa_id, metodo: decisao.metodo, transacao_id: v7(), transacao_mutation_id: v7(), valor_centavos: falta } : null,
          estornadas: decisao.acao === "MANTER" ? pendente.partes.map(({ id }) => id) : [],
          audit_id: v7(), ordem_id: v7(), descanso_reduzido_audit_id: comEncaixe && decisao.aceitar_descanso_reduzido ? v7() : null, registrado_em: agora };
        const derivados = await aplicarDecisaoOnline(tx, { ...escopo, actor_id: sessao.actorId, device_id }, comando);
        const canchaId = derivados.encaixe?.cancha_id ?? null;
        const dados = { inscricao_id: inscId, codigo_formacao: inscricao.codigo, status_pagamento: derivados.status_pagamento, posicao: derivados.encaixe?.posicao ?? null };
        await tx.insert(local_event_store).values({ ...escopo, cancha_id: canchaId, actor_user_id: sessao.actorId, device_id, client_mutation_id, event_type: "INSCRICAO_ONLINE_DECIDIDA", payload_json: JSON.stringify({ comando, derivados }), occurred_at: agora });
        await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: agora });
        return { dados, canchaId };
      }));
      if (resultado.canchaId) await avisarBrete(api, banco, resultado.canchaId);
      return reply.header("cache-control", "no-store").code(201).send(resultado.dados);
    } catch (erro) { return responderErro(reply, erro); }
  });
}
