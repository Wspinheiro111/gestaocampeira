import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { cancelamentoLocalSchema, configMidiaSchema, julgamentoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { canchas, local_event_store, mutation_receipts, openDatabase, rodeios } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { emitirInterno } from "../realtime/salas.js";
import { aplicarJulgamento, ErroApuracao } from "./apurar.js";
import { aplicarDesfazer } from "./desfazer.js";
import { confirmacaoConsultaSchema, montarConfirmacao, recusarHistoricoDivergente } from "./estado-jurado.js";
import { resumoDoJulgamento } from "./julgamentos.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const entradaSchema = z.strictObject({ julgamento: julgamentoSchema, cancelamento: cancelamentoLocalSchema });
export const resumoDoDesfazer = (canchaId: string, juizId: string, entrada: z.infer<typeof entradaSchema>) =>
  createHash("sha256").update(JSON.stringify(["desfazer-offline", canchaId, juizId, entrada])).digest("hex");
const respostaSchema = z.strictObject({ julgamento_id: uuidV7Schema, julgamento_ativo_id: uuidV7Schema, conflito: z.boolean(), proxima_inscricao_id: uuidV7Schema.nullable(), desfeito: z.boolean() });
/** A equipe continua a mesma na vez: a armada foi desfeita junto. */
export const respostaDoDesfazer = (decisao: Awaited<ReturnType<typeof aplicarJulgamento>>, desfeito: boolean) => respostaSchema.parse({ ...decisao, proxima_inscricao_id: null, desfeito });

/** Registra um julgamento e seu desfazer local juntos, sem publicar o resultado na mídia. */
export function registrarDesfazerOffline(api: FastifyInstance, banco: Banco): void {
  api.post("/api/v1/canchas/:canchaId/julgamentos-desfeitos-offline", async (request, reply) => {
    const params = z.strictObject({ canchaId: uuidV7Schema }).safeParse(request.params);
    const corpo = entradaSchema.safeParse(request.body);
    const consulta = confirmacaoConsultaSchema.safeParse(request.query);
    if (!params.success || !corpo.success || !consulta.success) return reply.code(422).send({ erro: "Confira os dados da armada desfeita." });
    const { julgamento, cancelamento } = corpo.data;
    const intervalo = Date.parse(cancelamento.ocorrido_no_dispositivo_em) - Date.parse(julgamento.occurred_at);
    if (julgamento.client_mutation_id === cancelamento.client_mutation_id || intervalo < 0 || intervalo > 5000) return reply.code(422).send({ erro: "O desfazer deve ocorrer em até cinco segundos no dispositivo." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const sessao = await exigirSessao(banco, request, ["JUIZ", "JUIZ_CHEFE"], cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const hashJulgamento = resumoDoJulgamento(cancha.id, sessao.actorId, julgamento);
    const hashCancelamento = resumoDoDesfazer(cancha.id, sessao.actorId, corpo.data);
    try {
      const resultado = await repetirTransacao(() => banco.transaction(async tx => {
        const [original] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, julgamento.client_mutation_id));
        const [cancelado] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, cancelamento.client_mutation_id));
        if (original || cancelado) {
          if (!original || !cancelado || original.tenant_id !== sessao.tenantId || cancelado.tenant_id !== sessao.tenantId || original.request_hash !== hashJulgamento || cancelado.request_hash !== hashCancelamento) return { status: 409, erro: "A armada ou o desfazer já foram recebidos por outra solicitação." } as const;
          return { status: 201, dados: respostaSchema.parse(JSON.parse(cancelado.result_json)), replay: true } as const;
        }
        const divergencia = await recusarHistoricoDivergente(tx, sessao.tenantId, cancha.rodeio_id, consulta.data.ancora);
        if (divergencia) return divergencia;
        const [rodeio] = await tx.select({ config: rodeios.config_midia_json }).from(rodeios).where(eq(rodeios.id, cancha.rodeio_id));
        let midia: z.infer<typeof configMidiaSchema>;
        try { midia = configMidiaSchema.parse(JSON.parse(rodeio?.config ?? "")); }
        catch { throw new ErroApuracao("Configuração de mídia inválida."); }
        if (midia.broadcastDelayMs > 2147483647) throw new ErroApuracao("Atraso da mídia excede o limite suportado.");
        const agora = new Date().toISOString();
        const evento = { ...julgamento, id: v7(), created_at: agora, media_exibir_em: new Date(Date.parse(agora) + midia.broadcastDelayMs).toISOString() };
        const decisao = await aplicarJulgamento(tx, { ...evento, tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, juiz_id: sessao.actorId }, { efetivarCheckin: false });
        await tx.insert(mutation_receipts).values({ client_mutation_id: julgamento.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hashJulgamento, result_json: JSON.stringify(decisao), created_at: agora });
        const desfazer = { julgamento_id: evento.id, audit_id: v7(), desfeito_em: agora, ocorrido_no_dispositivo_em: cancelamento.ocorrido_no_dispositivo_em };
        if (!decisao.conflito) await aplicarDesfazer(tx, { ...desfazer, tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_id: sessao.actorId, device_id: julgamento.device_id });
        const par = { julgamento: evento, desfazer: { ...desfazer, client_mutation_id: cancelamento.client_mutation_id }, decisao, desfeito: !decisao.conflito };
        await tx.insert(local_event_store).values({ tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_user_id: sessao.actorId, device_id: julgamento.device_id, client_mutation_id: julgamento.client_mutation_id, event_type: "JULGAMENTO_OFFLINE_DESFEITO", payload_json: JSON.stringify(par), occurred_at: agora });
        const dados = respostaDoDesfazer(decisao, !decisao.conflito);
        await tx.insert(mutation_receipts).values({ client_mutation_id: cancelamento.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hashCancelamento, result_json: JSON.stringify(dados), created_at: agora });
        return { status: 201, dados, replay: false } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro, ...("codigo" in resultado ? { codigo: resultado.codigo } : {}) });
      if (!resultado.replay && resultado.dados.conflito) await emitirInterno(api, banco, cancha.id, "cancha:conflito_julgamento", { ...resultado.dados, volta_id: julgamento.volta_id, inscricao_id: julgamento.inscricao_id, competidor_id: julgamento.competidor_id, numero_tentativa: julgamento.numero_tentativa, resultado_binario: julgamento.resultado_binario });
      const confirmacao = consulta.data.confirmacao ? { confirmacao: await montarConfirmacao(api, banco, sessao, cancha, julgamento.client_mutation_id, consulta.data) } : {};
      return reply.header("cache-control", "no-store").code(resultado.status).send({ ...resultado.dados, ...confirmacao });
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      throw erro;
    }
  });
}
