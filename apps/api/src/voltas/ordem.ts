import { createHash, randomInt } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { generateRestSafeOrder } from "@gestao-campeira/engines";
import { canchas, inscricao_membros, inscricoes, local_event_store, modalidades, mutation_receipts, openDatabase, ordem_chamada, rodeios, voltas_baterias } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const entradaSchema = z.strictObject({ client_mutation_id: uuidV7Schema, cancha_id: uuidV7Schema, device_id: z.string().trim().min(1).max(200) });
const respostaSchema = z.strictObject({ volta_id: uuidV7Schema, quantidade: z.number().int().positive() });

export function registrarOrdem(api: FastifyInstance, banco: Banco): void {
  api.post("/api/v1/modalidades/:id/voltas/gerar-ordem", async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params);
    const corpo = entradaSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira os dados da ordem de chamada." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [modalidade] = await banco.select().from(modalidades).where(eq(modalidades.id, params.data.id));
    if (!modalidade) return reply.code(404).send({ erro: "Modalidade não encontrada." });
    const sessao = await exigirSessao(banco, request, ["DIRETOR_CAMPEIRO"], modalidade.rodeio_id);
    if (modalidade.tenant_id !== sessao.tenantId) return reply.code(404).send({ erro: "Modalidade não encontrada." });
    const entrada = corpo.data;
    const hash = createHash("sha256").update(JSON.stringify(["gerar-ordem", modalidade.id, sessao.actorId, entrada])).digest("hex");
    const resultado = await banco.transaction(async (tx) => {
      const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, entrada.client_mutation_id));
      if (recibo) {
        if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
        return { status: 201, dados: respostaSchema.parse(JSON.parse(recibo.result_json)), replay: true } as const;
      }
      const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, modalidade.rodeio_id), eq(rodeios.tenant_id, sessao.tenantId)));
      const [cancha] = await tx.select().from(canchas).where(and(eq(canchas.id, entrada.cancha_id), eq(canchas.tenant_id, sessao.tenantId), eq(canchas.rodeio_id, modalidade.rodeio_id)));
      const [existente] = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, modalidade.id), eq(voltas_baterias.tenant_id, sessao.tenantId)));
      if (!rodeio || rodeio.status !== "EM_ANDAMENTO" || !cancha || cancha.ativa !== 1 || cancha.volta_ativa_id || existente)
        return { status: 409, erro: "Rodeio, cancha ou modalidade indisponível para a primeira volta." } as const;
      const candidatas = await tx.select().from(inscricoes).where(and(eq(inscricoes.modalidade_id, modalidade.id), eq(inscricoes.tenant_id, sessao.tenantId), eq(inscricoes.rodeio_id, modalidade.rodeio_id), eq(inscricoes.status_pagamento, "PAGO"), eq(inscricoes.eliminado, 0))).orderBy(asc(inscricoes.id));
      if (!candidatas.length) return { status: 409, erro: "Não há inscrições pagas para sortear." } as const;
      const entradas = [];
      for (const inscricao of candidatas) {
        const membros = await tx.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricao.id)).orderBy(asc(inscricao_membros.ordem_na_equipe));
        if (membros.length !== modalidade.tamanho_equipe || membros.some((m, i) => m.ordem_na_equipe !== i + 1)) return { status: 409, erro: "Confira a formação e a ordem dos integrantes antes do sorteio." } as const;
        entradas.push({ id: inscricao.id, membros });
      }
      const seed = randomInt(0, 2147483647);
      let sorteio: typeof entradas;
      try { sorteio = generateRestSafeOrder(entradas, modalidade.intervalo_minimo_descanso, seed); }
      catch (erro) { if (erro instanceof RangeError) return { status: 409, erro: erro.message } as const; throw erro; }
      const agora = new Date().toISOString();
      const voltaId = v7();
      const ordem = sorteio.map((item, indice) => ({ id: v7(), inscricao_id: item.id, posicao: indice + 1, competidor_atual_id: item.membros[0]?.competidor_id ?? null }));
      const payload = { volta_id: voltaId, modalidade_id: modalidade.id, cancha_id: cancha.id, seed, ordem };
      if (Buffer.byteLength(JSON.stringify(payload)) > 90_000) return { status: 409, erro: "A ordem excede o tamanho suportado para sincronização." } as const;
      await tx.insert(voltas_baterias).values({ id: voltaId, tenant_id: sessao.tenantId, modalidade_id: modalidade.id, cancha_id: cancha.id, numero_volta: 1, status: "EM_ANDAMENTO", seed_sorteio: seed, iniciada_em: agora, created_at: agora });
      await tx.insert(ordem_chamada).values(ordem.map((item) => ({ ...item, volta_id: voltaId })));
      await tx.update(canchas).set({ volta_ativa_id: voltaId }).where(eq(canchas.id, cancha.id));
      const dados = { volta_id: voltaId, quantidade: ordem.length };
      await tx.insert(local_event_store).values({ tenant_id: sessao.tenantId, rodeio_id: modalidade.rodeio_id, cancha_id: cancha.id, actor_user_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id, event_type: "ORDEM_VOLTA_GERADA", payload_json: JSON.stringify(payload), occurred_at: agora });
      await tx.insert(mutation_receipts).values({ client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: agora });
      return { status: 201, dados, replay: false } as const;
    });
    if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
    if (!resultado.replay) api.salas.to(`cancha:${entrada.cancha_id}`).emit("ordem:gerada", resultado.dados);
    return reply.header("cache-control", "no-store").code(resultado.status).send(resultado.dados);
  });
}
