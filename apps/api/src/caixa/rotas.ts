import { createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { centavosSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { local_event_store, mutation_receipts, openDatabase, rodeios, sessoes_caixa, tenants, transacoes_financeiras, usuarios } from "@gestao-campeira/db";
import { imprimirCaixa } from "@gestao-campeira/thermal";
import type { PerfilBobina } from "@gestao-campeira/thermal";
import { ErroDeSessao, exigirSessao } from "../auth/sessao.js";
import { repetirTransacao } from "../db/transacao.js";
import { SITUACOES_CAIXA } from "../financeiro/premios.js";
import { conferirTurno } from "./turno.js";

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

export function registrarCaixa(api: FastifyInstance, banco: Banco, perfil: PerfilBobina): void {
  /** O turno do próprio operador; o tesoureiro vê o de todos. */
  async function lerTurno(request: FastifyRequest, id: string) {
    try { await request.jwtVerify(); }
    catch { throw new ErroDeSessao(401, "Sessão inválida ou expirada."); }
    const [linha] = await banco.select({ turno: sessoes_caixa, operador: usuarios.nome, evento: rodeios.nome, entidade: tenants.nome_entidade }).from(sessoes_caixa)
      .innerJoin(usuarios, eq(usuarios.id, sessoes_caixa.operador_id)).innerJoin(rodeios, eq(rodeios.id, sessoes_caixa.rodeio_id)).innerJoin(tenants, eq(tenants.id, sessoes_caixa.tenant_id))
      .where(eq(sessoes_caixa.id, id));
    if (!linha) throw new ErroDeSessao(404, "Turno de caixa não encontrado.");
    const { turno, ...identificacao } = linha;
    const sessao = await exigirSessao(banco, request, ["SECRETARIA", "TESOUREIRO"], turno.rodeio_id);
    if (sessao.tenantId !== turno.tenant_id) throw new ErroDeSessao(404, "Turno de caixa não encontrado.");
    if (sessao.papel === "SECRETARIA" && sessao.actorId !== turno.operador_id) throw new ErroDeSessao(403, "Este turno pertence a outro operador.");
    const transacoes = await banco.select().from(transacoes_financeiras).where(and(
      eq(transacoes_financeiras.tenant_id, sessao.tenantId), eq(transacoes_financeiras.rodeio_id, turno.rodeio_id),
      eq(transacoes_financeiras.sessao_caixa_id, turno.id), eq(transacoes_financeiras.status, "PAGO"),
    ));
    return { turno, identificacao, conferencia: conferirTurno(turno, transacoes) };
  }

  api.get("/api/v1/financeiro/caixa/:id", async (request, reply) => {
    const params = parametros.safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Turno de caixa inválido." });
    const { turno, conferencia } = await lerTurno(request, params.data.id);
    reply.header("cache-control", "no-store");
    return {
      sessao_id: turno.id, operador_id: turno.operador_id, aberto_em: turno.aberto_em, fechado_em: turno.fechado_em,
      saldo_inicial_centavos: turno.saldo_inicial_centavos, ...conferencia,
    };
  });

  /** Comprovante da SPEC 8.3. Só depois de fechado, quando os números não mudam mais; pode ser reimpresso. */
  api.get("/api/v1/financeiro/caixa/:id/comprovante", async (request, reply) => {
    const params = parametros.safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Turno de caixa inválido." });
    const { turno, identificacao, conferencia: { totais_centavos: totais, esperado_centavos, declarado_centavos } } = await lerTurno(request, params.data.id);
    if (!turno.fechado_em || declarado_centavos === null) return reply.code(409).send({ erro: "Feche o turno antes de imprimir o comprovante." });
    const comprovante = imprimirCaixa(perfil, {
      ...identificacao, abertoEm: turno.aberto_em, fechadoEm: turno.fechado_em, saldoInicialCentavos: turno.saldo_inicial_centavos,
      totaisCentavos: { DINHEIRO: totais.DINHEIRO, PIX: totais.PIX, CARTAO: totais.CARTAO_CREDITO + totais.CARTAO_DEBITO }, creditoCentavos: totais.CREDITO,
      esperadoCentavos: esperado_centavos, declaradoCentavos: declarado_centavos,
    });
    return reply.header("cache-control", "no-store").send({ comprovante_base64: Buffer.from(comprovante).toString("base64") });
  });

  api.post("/api/v1/financeiro/caixa/abrir", async (request, reply) => {
    const corpo = abertura.safeParse(request.body);
    if (!corpo.success) return reply.code(422).send({ erro: "Confira os dados de abertura do caixa." });
    const entrada = corpo.data;
    const sessao = await exigirSessao(banco, request, ["SECRETARIA", "TESOUREIRO"], entrada.rodeio_id);
    const hash = createHash("sha256").update(JSON.stringify(["abrir-caixa", sessao.actorId, entrada])).digest("hex");
    const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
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
    }));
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
    const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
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
    }));
    if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
    return reply.header("cache-control", "no-store").code(resultado.status).send(resultado.dados);
  });
}
