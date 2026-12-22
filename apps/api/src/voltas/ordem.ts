import { createHash, randomInt } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { generateRestSafeOrder } from "@gestao-campeira/engines";
import { audit_logs, canchas, local_event_store, modalidades, mutation_receipts, openDatabase, ordem_chamada, rodeios, voltas_baterias } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { repetirTransacao } from "../db/transacao.js";
import { listarPendentes } from "../inscricoes/online.js";
import { ErroOrdem, obterEntradas } from "./candidatas.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
const entradaSchema = z.strictObject({ client_mutation_id: uuidV7Schema, cancha_id: uuidV7Schema, volta_id: uuidV7Schema.optional(), device_id: z.string().trim().min(1).max(200) });
const respostaSchema = z.strictObject({ volta_id: uuidV7Schema, quantidade: z.number().int().positive() });

/** Quem sorteou, quando e com quantas equipes. O Hub e a nuvem gravam o mesmo registro. */
export async function auditarSorteio(tx: Transacao, { equipes, cancha, volta_id, ...registro }: { id: string; tenant_id: string; rodeio_id: string; usuario_id: string; device_id: string; created_at: string; volta_id: string; equipes: number; cancha: string }): Promise<void> {
  await tx.insert(audit_logs).values({ ...registro, entidade_alvo: "voltas_baterias", registro_id: volta_id, acao: "SORTEAR_ORDEM", motivo: "Sorteio eletrônico da ordem de chamada", valor_novo_json: JSON.stringify({ equipes, cancha }) });
}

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
    const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
      const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, entrada.client_mutation_id));
      if (recibo) {
        if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
        return { status: 201, dados: respostaSchema.parse(JSON.parse(recibo.result_json)), replay: true } as const;
      }
      const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, modalidade.rodeio_id), eq(rodeios.tenant_id, sessao.tenantId)));
      const [cancha] = await tx.select().from(canchas).where(and(eq(canchas.id, entrada.cancha_id), eq(canchas.tenant_id, sessao.tenantId), eq(canchas.rodeio_id, modalidade.rodeio_id)));
      const [existente] = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, modalidade.id), eq(voltas_baterias.tenant_id, sessao.tenantId)));
      const [ativa] = await tx.select({ id: voltas_baterias.id }).from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, modalidade.id), eq(voltas_baterias.tenant_id, sessao.tenantId), inArray(voltas_baterias.status, ["EM_ANDAMENTO", "PAUSADA"])));
      const [proxima] = entrada.volta_id ? await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.id, entrada.volta_id), eq(voltas_baterias.modalidade_id, modalidade.id), eq(voltas_baterias.tenant_id, sessao.tenantId), eq(voltas_baterias.cancha_id, entrada.cancha_id))) : [];
      if (!rodeio || rodeio.status !== "EM_ANDAMENTO" || !cancha || cancha.ativa !== 1 || cancha.volta_ativa_id || ativa || (entrada.volta_id ? !proxima : !!existente))
        return { status: 409, erro: "Rodeio, cancha ou volta indisponível para o sorteio." } as const;
      // Depois do sorteio, quem pagou só entra por encaixe e quem teve estorno não sai mais. Por isso a decisão vem antes, e só no Hub.
      const pendentes = proxima ? [] : await listarPendentes(tx, { tenant_id: sessao.tenantId, rodeio_id: modalidade.rodeio_id }, { modalidade_id: modalidade.id });
      if (pendentes.length) return { status: 409, erro: `Decida antes os pagamentos online pendentes desta modalidade: ${pendentes.map(({ inscricao }) => inscricao.codigo_formacao).join(", ")}.` } as const;
      const entradas = await obterEntradas(tx, modalidade, proxima);
      const seed = randomInt(0, 2147483647);
      let sorteio: typeof entradas;
      try { sorteio = generateRestSafeOrder(entradas, modalidade.intervalo_minimo_descanso, seed); }
      catch (erro) { if (erro instanceof RangeError) return { status: 409, erro: erro.message } as const; throw erro; }
      const agora = new Date().toISOString();
      const voltaId = proxima?.id ?? v7();
      const ordem = sorteio.map((item, indice) => ({ id: v7(), inscricao_id: item.id, posicao: indice + 1, competidor_atual_id: item.membros[0]?.competidor_id ?? null }));
      const auditId = v7(), payload = { volta_id: voltaId, modalidade_id: modalidade.id, cancha_id: cancha.id, audit_id: auditId, seed, ordem };
      if (Buffer.byteLength(JSON.stringify(payload)) > 90_000) return { status: 409, erro: "A ordem excede o tamanho suportado para sincronização." } as const;
      if (proxima) await tx.update(voltas_baterias).set({ status: "EM_ANDAMENTO", seed_sorteio: seed, iniciada_em: agora }).where(and(eq(voltas_baterias.id, proxima.id), eq(voltas_baterias.status, "PENDENTE")));
      else await tx.insert(voltas_baterias).values({ id: voltaId, tenant_id: sessao.tenantId, modalidade_id: modalidade.id, cancha_id: cancha.id, numero_volta: 1, status: "EM_ANDAMENTO", seed_sorteio: seed, iniciada_em: agora, created_at: agora });
      await tx.insert(ordem_chamada).values(ordem.map((item) => ({ ...item, volta_id: voltaId })));
      await tx.update(canchas).set({ volta_ativa_id: voltaId }).where(eq(canchas.id, cancha.id));
      await auditarSorteio(tx, { id: auditId, tenant_id: sessao.tenantId, rodeio_id: modalidade.rodeio_id, usuario_id: sessao.actorId, device_id: entrada.device_id, created_at: agora, volta_id: voltaId, equipes: ordem.length, cancha: cancha.nome });
      const dados = { volta_id: voltaId, quantidade: ordem.length };
      await tx.insert(local_event_store).values({ tenant_id: sessao.tenantId, rodeio_id: modalidade.rodeio_id, cancha_id: cancha.id, actor_user_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id, event_type: "ORDEM_VOLTA_GERADA", payload_json: JSON.stringify(payload), occurred_at: agora });
      await tx.insert(mutation_receipts).values({ client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: agora });
      return { status: 201, dados, replay: false } as const;
    })).catch((erro: unknown) => { if (erro instanceof ErroOrdem) return { status: 409, erro: erro.message } as const; throw erro; });
    if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
    if (!resultado.replay) { api.salas.to(`cancha:${entrada.cancha_id}`).emit("ordem:gerada", resultado.dados); api.midia.avisar(entrada.cancha_id); }
    return reply.header("cache-control", "no-store").code(resultado.status).send(resultado.dados);
  });
}
