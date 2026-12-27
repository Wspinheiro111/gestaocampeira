import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { configMidiaSchema, julgamentoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { canchas, local_event_store, mutation_receipts, openDatabase, rodeios } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { aplicarJulgamento, ErroApuracao } from "./apurar.js";
import { confirmacaoConsultaSchema, montarConfirmacao, recusarHistoricoDivergente } from "./estado-jurado.js";
import type { Placar } from "../realtime/placar.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { avisarBrete } from "../realtime/brete.js";
import { emitirInterno } from "../realtime/salas.js";
export { julgamentoEventoSchema } from "../realtime/validar-julgamento.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const respostaSchema = z.strictObject({ julgamento_id: uuidV7Schema, conflito: z.boolean(), julgamento_ativo_id: uuidV7Schema, proxima_inscricao_id: uuidV7Schema.nullable() });

/** Identifica o pedido do tablet. O computador que substitui outro usa a mesma conta, para reconhecer uma armada reenviada. */
export const resumoDoJulgamento = (canchaId: string, juizId: string, julgamento: z.infer<typeof julgamentoSchema>) =>
  createHash("sha256").update(JSON.stringify(["julgar", canchaId, juizId, julgamento])).digest("hex");

export function registrarJulgamentos(api: FastifyInstance, banco: Banco, placar: Placar): void {
  api.post("/api/v1/canchas/:canchaId/julgamentos", async (request, reply) => {
    const params = z.strictObject({ canchaId: uuidV7Schema }).safeParse(request.params);
    const corpo = julgamentoSchema.safeParse(request.body);
    const consulta = confirmacaoConsultaSchema.safeParse(request.query);
    if (!params.success || !corpo.success || !consulta.success) return reply.code(422).send({ erro: "Confira os dados do julgamento." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const sessao = await exigirSessao(banco, request, ["JUIZ", "JUIZ_CHEFE"], cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const entrada = corpo.data;
    const hash = resumoDoJulgamento(cancha.id, sessao.actorId, entrada);
    try {
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, entrada.client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          return { status: 201, dados: respostaSchema.parse(JSON.parse(recibo.result_json)), replay: true, exibir_em: "", seq: 0 } as const;
        }
        const divergencia = await recusarHistoricoDivergente(tx, sessao.tenantId, cancha.rodeio_id, consulta.data.ancora);
        if (divergencia) return divergencia;
        const [rodeio] = await tx.select({ config: rodeios.config_midia_json }).from(rodeios).where(eq(rodeios.id, cancha.rodeio_id));
        let midia: z.infer<typeof configMidiaSchema>;
        try { midia = configMidiaSchema.parse(JSON.parse(rodeio?.config ?? "")); }
        catch { throw new ErroApuracao("Configuração de mídia inválida."); }
        if (midia.broadcastDelayMs > 2147483647) throw new ErroApuracao("Atraso da mídia excede o limite suportado.");
        const agora = new Date().toISOString();
        const evento = { ...entrada, id: v7(), created_at: agora, media_exibir_em: new Date(Date.parse(agora) + midia.broadcastDelayMs).toISOString() };
        const dados = await aplicarJulgamento(tx, { ...evento, tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, juiz_id: sessao.actorId });
        const [registro] = await tx.insert(local_event_store).values({ tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_user_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id, event_type: "JULGAMENTO_REGISTRADO", payload_json: JSON.stringify(evento), occurred_at: agora }).returning({ seq: local_event_store.seq });
        if (!registro) throw new Error("Evento de julgamento não registrado.");
        await tx.insert(mutation_receipts).values({ client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: agora });
        return { status: 201, dados, replay: false, exibir_em: evento.media_exibir_em, seq: registro.seq } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro, ...("codigo" in resultado ? { codigo: resultado.codigo } : {}) });
      if (!resultado.replay && !resultado.dados.conflito) placar.agendar(cancha.id, { seq: resultado.seq, julgamento_id: resultado.dados.julgamento_id, volta_id: entrada.volta_id, inscricao_id: entrada.inscricao_id, resultado_binario: entrada.resultado_binario }, resultado.exibir_em);
      if (!resultado.replay) await emitirInterno(api, banco, cancha.id, resultado.dados.conflito ? "cancha:conflito_julgamento" : "cancha:julgamento_interno", { ...resultado.dados, volta_id: entrada.volta_id, inscricao_id: entrada.inscricao_id, competidor_id: entrada.competidor_id, numero_tentativa: entrada.numero_tentativa, resultado_binario: entrada.resultado_binario });
      if (!resultado.replay && !resultado.dados.conflito) await avisarBrete(api, banco, cancha.id);
      const confirmacao = consulta.data.confirmacao ? { confirmacao: await montarConfirmacao(api, banco, sessao, cancha, entrada.client_mutation_id, consulta.data) } : {};
      return reply.header("cache-control", "no-store").code(resultado.status).send({ ...resultado.dados, ...confirmacao });
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      throw erro;
    }
  });
}
