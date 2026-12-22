import { createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { centavosSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { local_event_store, mutation_receipts, openDatabase, rodeios, sessoes_caixa, transacoes_financeiras } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { SITUACOES_CAIXA } from "../financeiro/premios.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const parametros = z.object({ id: uuidV7Schema });
const abertura = z.strictObject({
  client_mutation_id: uuidV7Schema,
  rodeio_id: uuidV7Schema,
  device_id: z.string().trim().min(1).max(200),
  saldo_inicial_centavos: centavosSchema,
});
const fechamento = z.strictObject({
  client_mutation_id: uuidV7Schema,
  device_id: z.string().trim().min(1).max(200),
  saldo_declarado_centavos: centavosSchema,
});

export function registrarCaixa(api: FastifyInstance, banco: Banco): void {
  api.get("/api/v1/financeiro/caixa/:id", async (request, reply) => {
    const params = parametros.safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Turno de caixa inválido." });
    try { await request.jwtVerify(); }
    catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [turno] = await banco.select().from(sessoes_caixa).where(eq(sessoes_caixa.id, params.data.id));
    if (!turno) return reply.code(404).send({ erro: "Turno de caixa não encontrado." });
    const sessao = await exigirSessao(banco, request, ["SECRETARIA", "TESOUREIRO"], turno.rodeio_id);
    if (sessao.tenantId !== turno.tenant_id) return reply.code(404).send({ erro: "Turno de caixa não encontrado." });
    if (sessao.papel === "SECRETARIA" && sessao.actorId !== turno.operador_id) return reply.code(403).send({ erro: "Este turno pertence a outro operador." });

    const transacoes = await banco.select().from(transacoes_financeiras).where(and(
      eq(transacoes_financeiras.tenant_id, sessao.tenantId), eq(transacoes_financeiras.rodeio_id, turno.rodeio_id),
      eq(transacoes_financeiras.sessao_caixa_id, turno.id), eq(transacoes_financeiras.status, "PAGO"),
    ));
    const totais = { DINHEIRO: 0n, PIX: 0n, CARTAO_CREDITO: 0n, CARTAO_DEBITO: 0n, CREDITO: 0n };
    for (const transacao of transacoes) {
      const metodo = z.enum(["DINHEIRO", "PIX", "CARTAO_CREDITO", "CARTAO_DEBITO", "CREDITO"]).parse(transacao.metodo);
      const saida = ["PREMIO_PAGO", "ESTORNO", "CREDITO_CHUVA"].includes(transacao.tipo);
      totais[metodo] += BigInt(transacao.valor_bruto_centavos) * (saida ? -1n : 1n);
    }
    const inteiroSeguro = (valor: bigint) => {
      const numero = Number(valor);
      if (!Number.isSafeInteger(numero)) throw new RangeError("Total do caixa excede o limite suportado.");
      return numero;
    };
    const esperado = BigInt(turno.saldo_inicial_centavos) + totais.DINHEIRO;
    reply.header("cache-control", "no-store");
    return {
      sessao_id: turno.id, operador_id: turno.operador_id, aberto_em: turno.aberto_em, fechado_em: turno.fechado_em,
      saldo_inicial_centavos: turno.saldo_inicial_centavos,
      totais_centavos: Object.fromEntries(Object.entries(totais).map(([metodo, valor]) => [metodo, inteiroSeguro(valor)])),
      esperado_centavos: inteiroSeguro(esperado), declarado_centavos: turno.saldo_declarado_fechamento_centavos,
      diferenca_centavos: turno.saldo_declarado_fechamento_centavos === null ? null
        : inteiroSeguro(BigInt(turno.saldo_declarado_fechamento_centavos) - esperado),
    };
  });

  api.post("/api/v1/financeiro/caixa/abrir", async (request, reply) => {
    const corpo = abertura.safeParse(request.body);
    if (!corpo.success) return reply.code(422).send({ erro: "Confira os dados de abertura do caixa." });
    const entrada = corpo.data;
    const sessao = await exigirSessao(banco, request, ["SECRETARIA", "TESOUREIRO"], entrada.rodeio_id);
    const hash = createHash("sha256").update(JSON.stringify(["abrir-caixa", sessao.actorId, entrada])).digest("hex");
    const resultado = await banco.transaction(async (tx) => {
      const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, entrada.client_mutation_id));
      if (recibo) {
        if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
        return { status: 201, dados: z.object({ sessao_id: uuidV7Schema }).parse(JSON.parse(recibo.result_json)) } as const;
      }
      const [rodeio] = await tx.select({ status: rodeios.status }).from(rodeios)
        .where(and(eq(rodeios.id, entrada.rodeio_id), eq(rodeios.tenant_id, sessao.tenantId)));
      if (!rodeio || !SITUACOES_CAIXA.some((situacao) => situacao === rodeio.status)) return { status: 409, erro: "O caixa só abre depois do início do rodeio." } as const;
      const [existente] = await tx.select({ id: sessoes_caixa.id }).from(sessoes_caixa)
        .where(and(eq(sessoes_caixa.tenant_id, sessao.tenantId), eq(sessoes_caixa.rodeio_id, entrada.rodeio_id),
          eq(sessoes_caixa.operador_id, sessao.actorId), isNull(sessoes_caixa.fechado_em)));
      if (existente) return { status: 409, erro: "Já existe um turno de caixa aberto para este operador." } as const;
      const agora = new Date().toISOString();
      const dados = { sessao_id: v7() };
      await tx.insert(sessoes_caixa).values({
        id: dados.sessao_id, tenant_id: sessao.tenantId, rodeio_id: entrada.rodeio_id, operador_id: sessao.actorId,
        saldo_inicial_centavos: entrada.saldo_inicial_centavos, aberto_em: agora,
      });
      await tx.insert(local_event_store).values({
        tenant_id: sessao.tenantId, rodeio_id: entrada.rodeio_id, actor_user_id: sessao.actorId, device_id: entrada.device_id,
        client_mutation_id: entrada.client_mutation_id, event_type: "CAIXA_MOVIMENTO_REGISTRADO",
        payload_json: JSON.stringify({ acao: "ABRIR_TURNO", sessao_id: dados.sessao_id, saldo_inicial_centavos: entrada.saldo_inicial_centavos }),
        occurred_at: agora,
      });
      await tx.insert(mutation_receipts).values({
        client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash,
        result_json: JSON.stringify(dados), created_at: agora,
      });
      return { status: 201, dados } as const;
    });
    if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
    return reply.header("cache-control", "no-store").code(resultado.status).send(resultado.dados);
  });

  api.post("/api/v1/financeiro/caixa/:id/fechar", async (request, reply) => {
    const params = parametros.safeParse(request.params);
    const corpo = fechamento.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira os dados de fechamento do caixa." });
    try {
      await request.jwtVerify();
    } catch {
      return reply.code(401).send({ erro: "Sessão inválida ou expirada." });
    }
    const entrada = corpo.data;
    const [caixa] = await banco.select({ rodeio: sessoes_caixa.rodeio_id, tenant: sessoes_caixa.tenant_id })
      .from(sessoes_caixa).where(eq(sessoes_caixa.id, params.data.id));
    if (!caixa) return reply.code(404).send({ erro: "Turno de caixa não encontrado." });
    const sessao = await exigirSessao(banco, request, ["SECRETARIA", "TESOUREIRO"], caixa.rodeio);
    if (sessao.tenantId !== caixa.tenant) return reply.code(404).send({ erro: "Turno de caixa não encontrado." });
    const hash = createHash("sha256").update(JSON.stringify(["fechar-caixa", params.data.id, sessao.actorId, entrada])).digest("hex");
    const resultado = await banco.transaction(async (tx) => {
      const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, entrada.client_mutation_id));
      if (recibo) {
        if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
        return { status: 200, dados: z.object({ sessao_id: uuidV7Schema, fechado_em: z.iso.datetime() }).parse(JSON.parse(recibo.result_json)) } as const;
      }
      const [turno] = await tx.select().from(sessoes_caixa).where(and(eq(sessoes_caixa.id, params.data.id),
        eq(sessoes_caixa.tenant_id, sessao.tenantId), eq(sessoes_caixa.rodeio_id, caixa.rodeio)));
      if (!turno) return { status: 404, erro: "Turno de caixa não encontrado." } as const;
      if (turno.operador_id !== sessao.actorId && sessao.papel !== "TESOUREIRO") return { status: 403, erro: "Este turno pertence a outro operador." } as const;
      if (turno.fechado_em) return { status: 409, erro: "Turno de caixa já encerrado." } as const;
      const agora = new Date().toISOString();
      await tx.update(sessoes_caixa).set({ saldo_declarado_fechamento_centavos: entrada.saldo_declarado_centavos, fechado_em: agora })
        .where(and(eq(sessoes_caixa.id, turno.id), isNull(sessoes_caixa.fechado_em)));
      const dados = { sessao_id: turno.id, fechado_em: agora };
      await tx.insert(local_event_store).values({
        tenant_id: sessao.tenantId, rodeio_id: caixa.rodeio, actor_user_id: sessao.actorId, device_id: entrada.device_id,
        client_mutation_id: entrada.client_mutation_id, event_type: "CAIXA_MOVIMENTO_REGISTRADO",
        payload_json: JSON.stringify({ acao: "FECHAR_TURNO", sessao_id: turno.id, saldo_declarado_centavos: entrada.saldo_declarado_centavos }),
        occurred_at: agora,
      });
      await tx.insert(mutation_receipts).values({
        client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash,
        result_json: JSON.stringify(dados), created_at: agora,
      });
      return { status: 200, dados } as const;
    });
    if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
    return reply.header("cache-control", "no-store").code(resultado.status).send(resultado.dados);
  });
}
