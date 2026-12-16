import { createHash } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { canchas, inscricoes, local_event_store, mutation_receipts, openDatabase, ordem_chamada, rodeios, voltas_baterias } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const corpoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, device_id: z.string().trim().min(1).max(200) });
const resultadoSchema = z.strictObject({ volta_id: uuidV7Schema, inscricao_id: uuidV7Schema, ordem_id: uuidV7Schema, chamado_em: z.iso.datetime() });

export function registrarChamada(api: FastifyInstance, banco: Banco): void {
  api.post("/api/v1/canchas/:canchaId/chamar-proximo", async (request, reply) => {
    const params = z.strictObject({ canchaId: uuidV7Schema }).safeParse(request.params);
    const corpo = corpoSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira os dados da chamada." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const sessao = await exigirSessao(banco, request, ["NARRADOR", "JUIZ", "DIRETOR_CAMPEIRO"], cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const entrada = corpo.data;
    const hash = createHash("sha256").update(JSON.stringify(["chamar-proximo", cancha.id, sessao.actorId, entrada])).digest("hex");
    const resultado = await banco.transaction(async (tx) => {
      const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, entrada.client_mutation_id));
      if (recibo) {
        if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
        return { status: 200, dados: resultadoSchema.parse(JSON.parse(recibo.result_json)), replay: true } as const;
      }
      const [atual] = await tx.select().from(canchas).where(and(eq(canchas.id, cancha.id), eq(canchas.tenant_id, sessao.tenantId), eq(canchas.rodeio_id, cancha.rodeio_id), eq(canchas.ativa, 1)));
      const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, cancha.rodeio_id), eq(rodeios.tenant_id, sessao.tenantId), eq(rodeios.status, "EM_ANDAMENTO")));
      const [volta] = atual?.volta_ativa_id ? await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.id, atual.volta_ativa_id), eq(voltas_baterias.cancha_id, cancha.id), eq(voltas_baterias.tenant_id, sessao.tenantId), eq(voltas_baterias.status, "EM_ANDAMENTO"))) : [];
      if (!rodeio || !volta) return { status: 409, erro: "Não há volta em andamento nesta cancha." } as const;
      const [brete] = await tx.select().from(ordem_chamada).where(and(eq(ordem_chamada.volta_id, volta.id), eq(ordem_chamada.status, "NA_BRETE")));
      if (brete) return { status: 409, erro: "Já há uma inscrição na brete." } as const;
      const [proxima] = await tx.select().from(ordem_chamada).where(and(eq(ordem_chamada.volta_id, volta.id), eq(ordem_chamada.status, "AGUARDANDO"))).orderBy(asc(ordem_chamada.posicao)).limit(1);
      if (!proxima || !proxima.competidor_atual_id) return { status: 409, erro: "Não há inscrição disponível para chamar." } as const;
      const agora = new Date().toISOString();
      await tx.update(ordem_chamada).set({ status: "NA_BRETE", chamado_em: agora }).where(and(eq(ordem_chamada.id, proxima.id), eq(ordem_chamada.status, "AGUARDANDO")));
      await tx.update(inscricoes).set({ check_in_cancha_em: agora }).where(and(eq(inscricoes.id, proxima.inscricao_id), eq(inscricoes.tenant_id, sessao.tenantId), eq(inscricoes.rodeio_id, cancha.rodeio_id), isNull(inscricoes.check_in_cancha_em)));
      const dados = { volta_id: volta.id, inscricao_id: proxima.inscricao_id, ordem_id: proxima.id, chamado_em: agora };
      await tx.insert(local_event_store).values({ tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_user_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id, event_type: "BRETE_PONTEIRO_ATUALIZADO", payload_json: JSON.stringify(dados), occurred_at: agora });
      await tx.insert(mutation_receipts).values({ client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: agora });
      return { status: 200, dados, replay: false } as const;
    });
    if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
    if (!resultado.replay) api.salas.to(`cancha:${cancha.id}`).emit("brete:atualizado", resultado.dados);
    return reply.header("cache-control", "no-store").code(resultado.status).send(resultado.dados);
  });
}
