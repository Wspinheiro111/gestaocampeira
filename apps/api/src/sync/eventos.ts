import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { createSelectSchema } from "drizzle-zod";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { canchaEventEnvelopeSchema, centavosSchema, cpfSchema, porteiraEventoSchema, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { generateRestSafeOrder } from "@gestao-campeira/engines";
import {
  canchas, competidores, hub_authorities, hub_sync_receipts, inscricao_membros, inscricoes, mutation_receipts,
  modalidades, openDatabase, ordem_chamada, pre_inscricoes_fila, rodeios, sessoes_caixa, transacoes_financeiras, usuarios, voltas_baterias,
} from "@gestao-campeira/db";
import { jsonCanonico } from "../prefila/rotas.js";
import { conferirToken } from "./snapshot.js";
import { aplicarJulgamento, ErroApuracao } from "../cancha/apurar.js";
import { julgamentoEventoSchema } from "../cancha/julgamentos.js";
import { aplicarDesfazer, desfazerEventoSchema } from "../cancha/desfazer.js";
import { aplicarRevisao, revisaoEventoSchema } from "../cancha/revisar.js";
import { aplicarHomologacao, homologacaoEventoSchema } from "../cancha/homologar.js";
import { aplicarChamada, aplicarPulo, aplicarRechamada, chamadaEventoSchema, PAPEIS_FILA, puloEventoSchema, rechamadaEventoSchema } from "../cancha/fila.js";
import { aplicarDesconsideracao, desconsideradasEventoSchema } from "../cancha/recusadas.js";
import { ErroOrdem, obterEntradas } from "../voltas/candidatas.js";
import { PAPEIS_CADASTRO } from "../rodeios/cadastro.js";
import { aplicarPorteira } from "../rodeios/porteira.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const eventoSchema = canchaEventEnvelopeSchema.extend({ seq: z.number().int().positive().safe() });
const loteSchema = z.array(eventoSchema).min(1).max(100);
const papeisFila: readonly string[] = PAPEIS_FILA;
const papeisCadastro: readonly string[] = PAPEIS_CADASTRO;
const ordemSchema = z.strictObject({ volta_id: uuidV7Schema, modalidade_id: uuidV7Schema, cancha_id: uuidV7Schema,
  seed: z.number().int().nonnegative().max(2147483646), ordem: z.array(z.strictObject({ id: uuidV7Schema,
    inscricao_id: uuidV7Schema, posicao: z.number().int().positive(), competidor_atual_id: uuidV7Schema })).min(1) });
const caixaSchema = z.discriminatedUnion("acao", [
  z.strictObject({ acao: z.literal("ABRIR_TURNO"), sessao_id: uuidV7Schema, saldo_inicial_centavos: centavosSchema }),
  z.strictObject({ acao: z.literal("FECHAR_TURNO"), sessao_id: uuidV7Schema, saldo_declarado_centavos: centavosSchema }),
]);
const resgateSchema = z.strictObject({
  prefila_id: uuidV7Schema,
  inscricao: createSelectSchema(inscricoes).strict(),
  integrantes: z.array(createSelectSchema(inscricao_membros).strict()).min(1).max(10),
  competidores: z.array(createSelectSchema(competidores).strict()).min(1).max(10),
  transacao: createSelectSchema(transacoes_financeiras).strict(),
  ordem: z.array(createSelectSchema(ordem_chamada).strict()),
});
class ErroSync extends Error { constructor(readonly status: 409 | 422, texto: string) { super(texto); } }

export function registrarEventos(api: FastifyInstance, banco: Banco, credenciais: readonly { tenantId: string; token: string }[]): void {
  api.post("/api/v1/sync/events", async (request, reply) => {
    if (!credenciais.length) return reply.code(503).send({ erro: "Sincronização do Hub não configurada." });
    const credencial = credenciais.find((item) => conferirToken(request.headers.authorization, item.token));
    if (!credencial) return reply.code(401).send({ erro: "Credencial de sincronização inválida." });
    const hub = uuidV7Schema.safeParse(request.headers["x-hub-device-id"]);
    const lote = loteSchema.safeParse(request.body);
    if (!hub.success || !lote.success) return reply.code(422).send({ erro: "Lote de sincronização inválido." });

    try {
      const recebidos = await banco.transaction(async (tx) => {
        const [ultimo] = await tx.select({ seq: sql<number>`coalesce(max(${hub_sync_receipts.hub_seq}), 0)` })
          .from(hub_sync_receipts).innerJoin(hub_authorities, and(
            eq(hub_authorities.rodeio_id, hub_sync_receipts.rodeio_id), eq(hub_authorities.tenant_id, hub_sync_receipts.tenant_id),
          )).where(and(eq(hub_authorities.tenant_id, credencial.tenantId), eq(hub_authorities.device_id, hub.data)));
        let sequencia = Number(ultimo?.seq ?? 0);
        const respostas: { client_mutation_id: string; seq: number }[] = [];
        for (const evento of lote.data) {
          if (evento.tenant_id !== credencial.tenantId) throw new ErroSync(409, "Evento fora da entidade autorizada.");
          const [autoridade] = await tx.select().from(hub_authorities).where(and(
            eq(hub_authorities.rodeio_id, evento.rodeio_id), eq(hub_authorities.tenant_id, evento.tenant_id),
            eq(hub_authorities.device_id, hub.data),
          ));
          if (!autoridade) throw new ErroSync(409, "Hub sem autoridade para o rodeio.");
          const hash = createHash("sha256").update(jsonCanonico(["sync-event", hub.data, evento])).digest("hex");
          const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, evento.client_mutation_id));
          if (recibo) {
            if (recibo.tenant_id !== evento.tenant_id || recibo.request_hash !== hash) throw new ErroSync(409, "Identificador de evento já utilizado.");
            const ack = z.object({ client_mutation_id: uuidV7Schema, seq: z.number().int().positive() }).parse(JSON.parse(recibo.result_json));
            respostas.push(ack);
            continue;
          }
          if (evento.seq !== sequencia + 1) throw new ErroSync(409, "Os eventos devem chegar na sequência do Hub.");
          const [ator] = await tx.select({ role: usuarios.role }).from(usuarios)
            .where(and(eq(usuarios.id, evento.actor_user_id), eq(usuarios.tenant_id, evento.tenant_id)));
          if (!ator) throw new ErroSync(409, "Ator do evento fora da entidade.");

          if (evento.event_type === "VOLTA_HOMOLOGADA_PIN") {
            const resultado = homologacaoEventoSchema.safeParse(evento.payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de homologação inválido.");
            if (!["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"].includes(ator.role) || resultado.data.homologada_em !== evento.occurred_at) throw new ErroSync(409, "Homologação fora do escopo do evento.");
            await aplicarHomologacao(tx, { ...resultado.data, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, actor_id: evento.actor_user_id, device_id: evento.device_id, client_mutation_id: evento.client_mutation_id });
          } else if (evento.event_type === "JULGAMENTO_REVISADO") {
            const resultado = revisaoEventoSchema.safeParse(evento.payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de revisão inválido.");
            if (!["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"].includes(ator.role) || resultado.data.revisado_em !== evento.occurred_at) throw new ErroSync(409, "Revisão fora do escopo do evento.");
            await aplicarRevisao(tx, { ...resultado.data, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, actor_id: evento.actor_user_id, device_id: evento.device_id, client_mutation_id: evento.client_mutation_id });
          } else if (evento.event_type === "ARMADA_RECUSADA_DESCONSIDERADA") {
            const resultado = desconsideradasEventoSchema.safeParse(evento.payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de armada desconsiderada inválido.");
            if (!["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"].includes(ator.role) || resultado.data.registrado_em !== evento.occurred_at) throw new ErroSync(409, "Decisão fora do escopo do evento.");
            await aplicarDesconsideracao(tx, { ...resultado.data, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, actor_id: evento.actor_user_id, device_id: evento.device_id });
          } else if (evento.event_type === "JULGAMENTO_DESFEITO") {
            const resultado = desfazerEventoSchema.safeParse(evento.payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de correção inválido.");
            if (!["JUIZ", "JUIZ_CHEFE"].includes(ator.role) || resultado.data.desfeito_em !== evento.occurred_at) throw new ErroSync(409, "Correção fora do escopo do evento.");
            await aplicarDesfazer(tx, { ...resultado.data, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, actor_id: evento.actor_user_id, device_id: evento.device_id });
          } else if (evento.event_type === "JULGAMENTO_OFFLINE_DESFEITO") {
            const parSchema = z.strictObject({ julgamento: julgamentoEventoSchema, desfazer: desfazerEventoSchema.extend({ client_mutation_id: uuidV7Schema, ocorrido_no_dispositivo_em: utcTimestampSchema }), decisao: z.strictObject({ julgamento_id: uuidV7Schema, julgamento_ativo_id: uuidV7Schema, conflito: z.boolean(), proxima_inscricao_id: uuidV7Schema.nullable() }), desfeito: z.boolean() });
            const resultado = parSchema.safeParse(evento.payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de desfazer offline inválido.");
            const { julgamento: p, desfazer, decisao: esperada, desfeito } = resultado.data;
            if (!["JUIZ", "JUIZ_CHEFE"].includes(ator.role) || p.client_mutation_id !== evento.client_mutation_id || p.device_id !== evento.device_id || p.created_at !== evento.occurred_at || desfazer.desfeito_em !== evento.occurred_at || desfazer.julgamento_id !== p.id || desfazer.client_mutation_id === evento.client_mutation_id) throw new ErroSync(409, "Desfazer offline fora do escopo do evento.");
            const intervaloDispositivo = Date.parse(desfazer.ocorrido_no_dispositivo_em) - Date.parse(p.occurred_at);
            if (intervaloDispositivo < 0 || intervaloDispositivo > 5000) throw new ErroSync(422, "Desfazer fora da janela no dispositivo.");
            if (!p.media_exibir_em || p.media_exibir_em < p.created_at || Date.parse(p.media_exibir_em) - Date.parse(p.created_at) > 2147483647) throw new ErroSync(422, "Prazo de mídia inválido no julgamento.");
            const [reciboDesfazer] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, desfazer.client_mutation_id));
            if (reciboDesfazer) throw new ErroSync(409, "Identificador do desfazer já utilizado.");
            const decisao = await aplicarJulgamento(tx, { ...p, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, juiz_id: evento.actor_user_id }, { efetivarCheckin: false });
            if (!isDeepStrictEqual(decisao, esperada) || desfeito === decisao.conflito) throw new ErroSync(409, "O resultado do desfazer offline diverge do Hub.");
            const { client_mutation_id: idDesfazer, ...dadosDesfazer } = desfazer;
            if (desfeito) await aplicarDesfazer(tx, { ...dadosDesfazer, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, actor_id: evento.actor_user_id, device_id: evento.device_id });
            const hashDesfazer = createHash("sha256").update(jsonCanonico(["sync-desfazer-offline", hub.data, evento])).digest("hex");
            await tx.insert(mutation_receipts).values({ client_mutation_id: idDesfazer, tenant_id: evento.tenant_id, request_hash: hashDesfazer, result_json: JSON.stringify({ client_mutation_id: idDesfazer, seq: evento.seq }), created_at: new Date().toISOString() });
          } else if (evento.event_type === "JULGAMENTO_REGISTRADO") {
            const resultado = julgamentoEventoSchema.safeParse(evento.payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de julgamento inválido.");
            const p = resultado.data;
            if (!["JUIZ", "JUIZ_CHEFE"].includes(ator.role) || p.client_mutation_id !== evento.client_mutation_id || p.device_id !== evento.device_id || p.created_at !== evento.occurred_at) throw new ErroSync(409, "Julgamento fora do escopo do evento.");
            if (p.media_exibir_em && (p.media_exibir_em < p.created_at || Date.parse(p.media_exibir_em) - Date.parse(p.created_at) > 2147483647)) throw new ErroSync(422, "Prazo de mídia inválido no julgamento.");
            await aplicarJulgamento(tx, { ...p, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, juiz_id: evento.actor_user_id });
          } else if (evento.event_type === "BRETE_PONTEIRO_ATUALIZADO") {
            const resultado = chamadaEventoSchema.safeParse(evento.payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de chamada inválido.");
            const p = resultado.data;
            if (!papeisFila.includes(ator.role) || p.chamado_em !== evento.occurred_at) throw new ErroSync(409, "Ator ou horário da chamada inválido.");
            const chamada = await aplicarChamada(tx, { tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, chamado_em: p.chamado_em, esperada: { volta_id: p.volta_id, inscricao_id: p.inscricao_id } });
            if (!isDeepStrictEqual(chamada, p)) throw new ErroSync(409, "Chamada diverge da fila espelhada.");
          } else if (evento.event_type === "INSCRICAO_PULADA_FILA") {
            const resultado = puloEventoSchema.safeParse(evento.payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de equipe pulada inválido.");
            const p = resultado.data;
            if (!papeisFila.includes(ator.role) || p.pulado_em !== evento.occurred_at) throw new ErroSync(409, "Ator ou horário do pulo inválido.");
            const pulo = await aplicarPulo(tx, { tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, actor_id: evento.actor_user_id, device_id: evento.device_id,
              volta_id: p.volta_id, inscricao_id: p.inscricao_id, audit_id: p.audit_id, motivo: p.motivo, pulado_em: p.pulado_em });
            if (!isDeepStrictEqual(pulo, p)) throw new ErroSync(409, "A equipe pulada diverge da fila espelhada.");
          } else if (evento.event_type === "INSCRICAO_RECHAMADA_FILA") {
            const resultado = rechamadaEventoSchema.safeParse(evento.payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de rechamada inválido.");
            const p = resultado.data;
            if (!papeisFila.includes(ator.role) || p.rechamada_em !== evento.occurred_at) throw new ErroSync(409, "Ator ou horário da rechamada inválido.");
            const rechamada = await aplicarRechamada(tx, { tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, actor_id: evento.actor_user_id, device_id: evento.device_id,
              volta_id: p.volta_id, inscricao_id: p.inscricao_id, audit_id: p.audit_id, motivo: p.motivo, rechamada_em: p.rechamada_em });
            if (!isDeepStrictEqual(rechamada, p)) throw new ErroSync(409, "A rechamada diverge da fila espelhada.");
          } else if (evento.event_type === "ORDEM_VOLTA_GERADA") {
            const resultado = ordemSchema.safeParse(evento.payload);
            if (!resultado.success) throw new ErroSync(422, "Evento de ordem inválido.");
            const p = resultado.data;
            if (ator.role !== "DIRETOR_CAMPEIRO" || evento.cancha_id !== p.cancha_id) throw new ErroSync(409, "Ator ou cancha fora do escopo.");
            const [modalidade] = await tx.select().from(modalidades).where(and(eq(modalidades.id, p.modalidade_id), eq(modalidades.tenant_id, evento.tenant_id), eq(modalidades.rodeio_id, evento.rodeio_id)));
            const [cancha] = await tx.select().from(canchas).where(and(eq(canchas.id, p.cancha_id), eq(canchas.tenant_id, evento.tenant_id), eq(canchas.rodeio_id, evento.rodeio_id)));
            const [existente] = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, p.modalidade_id), eq(voltas_baterias.tenant_id, evento.tenant_id)));
            const [ativa] = await tx.select({ id: voltas_baterias.id }).from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, p.modalidade_id), eq(voltas_baterias.tenant_id, evento.tenant_id), inArray(voltas_baterias.status, ["EM_ANDAMENTO", "PAUSADA"])));
            const [proxima] = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.id, p.volta_id), eq(voltas_baterias.modalidade_id, p.modalidade_id), eq(voltas_baterias.tenant_id, evento.tenant_id), eq(voltas_baterias.cancha_id, p.cancha_id)));
            const [idUtilizado] = await tx.select({ id: voltas_baterias.id }).from(voltas_baterias).where(eq(voltas_baterias.id, p.volta_id));
            if (!modalidade || !cancha || cancha.ativa !== 1 || cancha.volta_ativa_id || ativa || (!proxima && (existente || idUtilizado))) throw new ErroSync(409, "Modalidade ou cancha indisponível para o sorteio.");
            const entradas = await obterEntradas(tx, modalidade, proxima);
            let sorteio: typeof entradas;
            try { sorteio = generateRestSafeOrder(entradas, modalidade.intervalo_minimo_descanso, p.seed); }
            catch { throw new ErroSync(409, "Sorteio não respeita o descanso configurado."); }
            if (p.ordem.length !== sorteio.length || p.ordem.some((linha, i) => linha.posicao !== i + 1 || linha.inscricao_id !== sorteio[i]?.id || linha.competidor_atual_id !== sorteio[i]?.membros[0]?.competidor_id)) throw new ErroSync(409, "Ordem recebida diverge do sorteio.");
            if (proxima) await tx.update(voltas_baterias).set({ status: "EM_ANDAMENTO", seed_sorteio: p.seed, iniciada_em: evento.occurred_at }).where(and(eq(voltas_baterias.id, proxima.id), eq(voltas_baterias.status, "PENDENTE")));
            else await tx.insert(voltas_baterias).values({ id: p.volta_id, tenant_id: evento.tenant_id, modalidade_id: modalidade.id, cancha_id: cancha.id, numero_volta: 1, status: "EM_ANDAMENTO", seed_sorteio: p.seed, iniciada_em: evento.occurred_at, created_at: evento.occurred_at });
            await tx.insert(ordem_chamada).values(p.ordem.map((linha) => ({ ...linha, volta_id: p.volta_id })));
            await tx.update(canchas).set({ volta_ativa_id: p.volta_id }).where(eq(canchas.id, cancha.id));
          } else if (evento.event_type === "PORTEIRA_MODALIDADE_ATUALIZADA") {
            const resultado = porteiraEventoSchema.safeParse(evento.payload);
            if (!resultado.success) throw new ErroSync(422, "Evento de porteira inválido.");
            const { porteira_fechada_em: _derivada, ...p } = resultado.data;
            if (!papeisCadastro.includes(ator.role) || p.registrado_em !== evento.occurred_at) throw new ErroSync(409, "Ator ou horário da porteira inválido.");
            const porteira = await aplicarPorteira(tx, { ...p, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, actor_id: evento.actor_user_id, device_id: evento.device_id, situacoes: ["EM_ANDAMENTO"] });
            if (!isDeepStrictEqual(porteira, resultado.data)) throw new ErroSync(409, "A porteira diverge do cadastro espelhado.");
          } else if (evento.event_type === "CAIXA_MOVIMENTO_REGISTRADO") {
            const payload = caixaSchema.safeParse(evento.payload);
            if (!payload.success) throw new ErroSync(422, "Evento de caixa inválido.");
            if (!["SECRETARIA", "TESOUREIRO"].includes(ator.role)) throw new ErroSync(409, "Ator sem atribuição para o caixa.");
            if (payload.data.acao === "ABRIR_TURNO") {
              await tx.insert(sessoes_caixa).values({
                id: payload.data.sessao_id, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id,
                operador_id: evento.actor_user_id, saldo_inicial_centavos: payload.data.saldo_inicial_centavos, aberto_em: evento.occurred_at,
              });
            } else {
              const [turno] = await tx.select().from(sessoes_caixa).where(and(eq(sessoes_caixa.id, payload.data.sessao_id),
                eq(sessoes_caixa.tenant_id, evento.tenant_id), eq(sessoes_caixa.rodeio_id, evento.rodeio_id), isNull(sessoes_caixa.fechado_em)));
              if (!turno || (turno.operador_id !== evento.actor_user_id && ator.role !== "TESOUREIRO")) throw new ErroSync(409, "Turno de caixa não está aberto para este operador.");
              await tx.update(sessoes_caixa).set({ saldo_declarado_fechamento_centavos: payload.data.saldo_declarado_centavos, fechado_em: evento.occurred_at })
                .where(and(eq(sessoes_caixa.id, turno.id), isNull(sessoes_caixa.fechado_em)));
            }
          } else if (evento.event_type === "PRE_FILA_RESGATADA") {
            const resultado = resgateSchema.safeParse(evento.payload);
            if (!resultado.success) throw new ErroSync(422, "Evento de resgate inválido.");
            const p = resultado.data;
            if (ator.role !== "SECRETARIA" || p.inscricao.client_mutation_id !== evento.client_mutation_id
              || p.inscricao.tenant_id !== evento.tenant_id || p.inscricao.rodeio_id !== evento.rodeio_id
              || !p.inscricao.codigo_formacao.startsWith("SEC-") || p.inscricao.modo_turbo !== 1
              || p.transacao.tenant_id !== evento.tenant_id || p.transacao.rodeio_id !== evento.rodeio_id
              || p.transacao.inscricao_id !== p.inscricao.id || p.transacao.operador_id !== evento.actor_user_id
              || p.transacao.origem !== "SECRETARIA" || p.transacao.tipo !== "INSCRICAO"
              || p.transacao.status !== "PAGO" || p.inscricao.status_pagamento !== "PAGO"
              || p.inscricao.valor_pago_centavos !== p.inscricao.valor_devido_centavos
              || p.transacao.valor_bruto_centavos !== p.inscricao.valor_pago_centavos) throw new ErroSync(409, "Inscrição ou pagamento fora do escopo do evento.");
            const [prefila] = await tx.select().from(pre_inscricoes_fila).where(and(eq(pre_inscricoes_fila.id, p.prefila_id),
              eq(pre_inscricoes_fila.tenant_id, evento.tenant_id), eq(pre_inscricoes_fila.rodeio_id, evento.rodeio_id)));
            if (!prefila || prefila.status !== "AGUARDANDO_BALCAO" || prefila.modalidade_id !== p.inscricao.modalidade_id
              || prefila.categoria_id !== p.inscricao.categoria_id) throw new ErroSync(409, "Pré-fila indisponível ou fora do escopo.");
            const [caixa] = p.transacao.sessao_caixa_id ? await tx.select().from(sessoes_caixa).where(and(
              eq(sessoes_caixa.id, p.transacao.sessao_caixa_id), eq(sessoes_caixa.tenant_id, evento.tenant_id),
              eq(sessoes_caixa.rodeio_id, evento.rodeio_id), eq(sessoes_caixa.operador_id, evento.actor_user_id), isNull(sessoes_caixa.fechado_em),
            )) : [];
            if (!caixa) throw new ErroSync(409, "Caixa indisponível para a inscrição.");
            if (new Set(p.competidores.map(({ id }) => id)).size !== p.competidores.length
              || new Set(p.integrantes.map(({ competidor_id }) => competidor_id)).size !== p.integrantes.length
              || p.integrantes.length !== p.competidores.length
              || p.integrantes.some((m) => m.inscricao_id !== p.inscricao.id || !p.competidores.some((c) => c.id === m.competidor_id))) {
              throw new ErroSync(409, "Integrantes da inscrição inconsistentes.");
            }
            for (const pessoa of p.competidores) {
              if (!cpfSchema.safeParse(pessoa.cpf).success) throw new ErroSync(422, "CPF do integrante inválido.");
              const [existente] = await tx.select().from(competidores).where(eq(competidores.id, pessoa.id));
              if (existente && !isDeepStrictEqual(existente, pessoa)) throw new ErroSync(409, "Cadastro compartilhado divergente.");
              if (!existente) await tx.insert(competidores).values(pessoa);
            }
            await tx.insert(inscricoes).values(p.inscricao);
            await tx.insert(inscricao_membros).values(p.integrantes);
            await tx.insert(transacoes_financeiras).values(p.transacao);
            await tx.update(pre_inscricoes_fila).set({ status: "RESGATADA", inscricao_gerada_id: p.inscricao.id })
              .where(and(eq(pre_inscricoes_fila.id, prefila.id), eq(pre_inscricoes_fila.status, "AGUARDANDO_BALCAO")));
            if (p.ordem.length) {
              const primeira = p.ordem[0];
              if (!primeira || p.ordem.some((item) => item.volta_id !== primeira.volta_id)) throw new ErroSync(409, "Ordem de chamada inconsistente.");
              const [volta] = await tx.select({ id: voltas_baterias.id }).from(voltas_baterias).innerJoin(canchas, eq(canchas.id, voltas_baterias.cancha_id))
                .where(and(eq(voltas_baterias.id, primeira.volta_id), eq(voltas_baterias.tenant_id, evento.tenant_id),
                  eq(canchas.rodeio_id, evento.rodeio_id), eq(voltas_baterias.modalidade_id, p.inscricao.modalidade_id)));
              if (!volta) throw new ErroSync(409, "Volta anterior ao encaixe ainda não foi sincronizada.");
              const anterior = await tx.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, volta.id));
              const nova = p.ordem.filter((item) => item.inscricao_id === p.inscricao.id);
              if (nova.length !== 1 || p.ordem.length !== anterior.length + 1) throw new ErroSync(409, "Fila recebida não corresponde à fila espelhada.");
              for (const item of anterior.sort((a, b) => b.posicao - a.posicao)) {
                const correspondente = p.ordem.find((linha) => linha.id === item.id);
                if (!correspondente || !isDeepStrictEqual({ ...item, posicao: correspondente.posicao }, correspondente)
                  || correspondente.posicao < item.posicao || correspondente.posicao > item.posicao + 1) {
                  throw new ErroSync(409, "A ordem de chamada divergiu do Hub.");
                }
                if (correspondente.posicao !== item.posicao) await tx.update(ordem_chamada).set({ posicao: correspondente.posicao }).where(eq(ordem_chamada.id, item.id));
              }
              const [novo] = nova;
              if (!novo) throw new ErroSync(409, "Inscrição ausente da fila.");
              await tx.insert(ordem_chamada).values(novo);
            }
          } else {
            throw new ErroSync(422, "Tipo de evento ainda não habilitado para sincronização.");
          }
          const ack = { client_mutation_id: evento.client_mutation_id, seq: evento.seq };
          const agora = new Date().toISOString();
          await tx.insert(hub_sync_receipts).values({
            client_mutation_id: evento.client_mutation_id, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id,
            hub_seq: evento.seq, event_type: evento.event_type, received_at: agora,
          });
          await tx.insert(mutation_receipts).values({
            client_mutation_id: evento.client_mutation_id, tenant_id: evento.tenant_id,
            request_hash: hash, result_json: JSON.stringify(ack), created_at: agora,
          });
          sequencia = evento.seq;
          respostas.push(ack);
        }
        return respostas;
      });
      return reply.header("cache-control", "no-store").send({ recebidos });
    } catch (erro) {
      if (erro instanceof ErroSync) return reply.code(erro.status).send({ erro: erro.message });
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof ErroOrdem) return reply.code(409).send({ erro: erro.message });
      throw erro;
    }
  });
}
