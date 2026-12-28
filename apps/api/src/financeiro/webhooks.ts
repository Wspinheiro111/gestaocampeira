import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { webhooks_gateway } from "@gestao-campeira/db";
import type { AvisoConta } from "../adapters/contas.js";
import { acharProvedor } from "../adapters/index.js";
import type { Pagamentos } from "../adapters/index.js";
import { AssinaturaInvalida, AvisoIlegivel, FalhaProvedor } from "../adapters/pagamento.js";
import { BancoOcupado } from "../db/transacao.js";
import type { Banco } from "../rodeios/mutacao.js";
import { registrarAviso, umaVez } from "./avisos.js";
import type { Desfecho } from "./avisos.js";
import { receberNotificacao } from "./mercado-pago.js";
import { aplicarAvisoConta } from "./recebimento.js";

type Resposta = { situacao: Desfecho; tipo: string };

export function registrarWebhooks(api: FastifyInstance, banco: Banco, pagamentos: Pagamentos | undefined): void {
  void api.register(async (rotas) => {
    // A assinatura cobre os bytes recebidos; interpretar antes de conferir mudaria o conteúdo assinado.
    rotas.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, corpo, pronto) => { pronto(null, corpo); });
    const opcoes = { config: { rateLimit: { max: 600, timeWindow: "1 minute" } } };

    async function responder(request: FastifyRequest, reply: FastifyReply, receber: (corpo: Buffer) => Promise<Resposta>) {
      if (!Buffer.isBuffer(request.body)) return reply.code(422).send({ erro: "Aviso de pagamento ilegível." });
      try {
        const { situacao, tipo } = await receber(request.body);
        if (situacao === "CONFERIR" || situacao === "DESCONHECIDO") request.log.warn({ id: request.id, situacao, tipo }, "Aviso de pagamento exige conferência");
        return reply.header("cache-control", "no-store").send({ recebido: true, situacao });
      } catch (erro) {
        if (erro instanceof AssinaturaInvalida) return reply.code(401).send({ erro: "Aviso de pagamento sem assinatura válida." });
        if (erro instanceof AvisoIlegivel) { request.log.warn({ id: request.id }, "Aviso de pagamento ilegível"); return reply.code(422).send({ erro: "Aviso de pagamento ilegível." }); }
        // Não deu para ler a situação no provedor: pedir o aviso de novo é melhor do que perdê-lo.
        if (erro instanceof FalhaProvedor) { request.log.warn({ id: request.id, motivo: erro.message }, "Aviso de pagamento adiado: o provedor não respondeu à consulta"); return reply.header("retry-after", "60").code(503).send({ erro: "Consulta ao provedor falhou; reenvie o aviso." }); }
        if (erro instanceof BancoOcupado) return reply.header("retry-after", "2").code(503).send({ erro: "Banco ocupado; reenvie o aviso." });
        throw erro;
      }
    }

    rotas.post("/api/v1/financeiro/webhooks/:provider", opcoes, async (request, reply) => {
      const params = z.object({ provider: z.enum(["sandbox", "asaas"]) }).safeParse(request.params);
      const adapter = params.success ? acharProvedor(pagamentos, params.data.provider.toUpperCase())?.adapter : undefined;
      if (!adapter?.lerAviso) return reply.code(404).send({ erro: "Provedor de pagamento não configurado." });
      return responder(request, reply, async (corpo) => {
        const aviso = adapter.lerAviso?.(request.headers, corpo);
        if (!aviso) throw new AvisoIlegivel();
        return { situacao: await registrarAviso(banco, adapter.provider, aviso), tipo: aviso.tipo };
      });
    });

    // O aviso do Mercado Pago só diz que algo mudou; a situação é lida lá, com a autorização da conta que recebeu.
    rotas.post("/api/v1/financeiro/webhooks/mercado-pago", opcoes, async (request, reply) => {
      const mercadoPago = acharProvedor(pagamentos, "MERCADO_PAGO")?.mercadoPago;
      if (!mercadoPago) return reply.code(404).send({ erro: "Provedor de pagamento não configurado." });
      return responder(request, reply, (corpo) => receberNotificacao(banco, mercadoPago, request.headers, request.query, corpo));
    });

    // Cada conta de CTG avisa no próprio endereço, com o próprio token. Aqui não passa cobrança.
    rotas.post("/api/v1/financeiro/webhooks/asaas/contas/:contaId", opcoes, async (request, reply) => {
      const params = z.strictObject({ contaId: uuidV7Schema }).safeParse(request.params);
      const contas = acharProvedor(pagamentos, "ASAAS")?.contas;
      if (!params.success || !contas) return reply.code(404).send({ erro: "Conta de recebimento não encontrada." });
      const { contaId } = params.data;
      return responder(request, reply, async (corpo) => {
        const aviso: AvisoConta = contas.lerAviso(contaId, request.headers, corpo);
        const situacao = await umaVez(banco, "ASAAS", aviso.evento_id, async (tx, recebido_em) => {
          const conclusao = await aplicarAvisoConta(tx, contaId, aviso, recebido_em);
          await tx.insert(webhooks_gateway).values({ id: v7(), provider: "ASAAS", evento_id: aviso.evento_id, tipo: aviso.tipo, conta_id: conclusao.situacao === "DESCONHECIDO" ? null : contaId, ...conclusao, recebido_em });
          return conclusao.situacao;
        });
        return { situacao, tipo: aviso.tipo };
      });
    });
  });
}
