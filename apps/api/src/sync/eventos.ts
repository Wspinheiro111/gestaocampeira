import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { canchaEventEnvelopeSchema, centavosSchema, porteiraEventoSchema, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { generateRestSafeOrder } from "@gestao-campeira/engines";
import {
  canchas, hub_authorities, hub_sync_receipts, mutation_receipts,
  modalidades, openDatabase, ordem_chamada, rodeios, sessoes_caixa, usuarios, voltas_baterias,
} from "@gestao-campeira/db";
import { jsonCanonico } from "../prefila/rotas.js";
import { conferirToken, ultimaSequencia } from "./snapshot.js";
import { aplicarJulgamento, ErroApuracao } from "../cancha/apurar.js";
import { julgamentoEventoSchema } from "../cancha/julgamentos.js";
import { aplicarDesfazer, desfazerEventoSchema } from "../cancha/desfazer.js";
import { aplicarRevisao, revisaoEventoSchema } from "../cancha/revisar.js";
import { aplicarHomologacao, homologacaoEventoSchema } from "../cancha/homologar.js";
import { aplicarAcordoRacha, PAPEIS_RACHA, rachaEventoSchema } from "../cancha/racha.js";
import { aplicarPremiacao, PAPEIS_PREMIACAO, premiacaoEventoSchema } from "../cancha/premiacao.js";
import { aplicarConversao, conversaoEventoSchema, ErroCredito, PAPEIS_CREDITO } from "../financeiro/creditos.js";
import { aplicarPagamentoPremio, ErroPremio, PAPEIS_CAIXA, pagamentoPremioEventoSchema } from "../financeiro/premios.js";
import { aplicarChamada, aplicarPulo, aplicarRechamada, chamadaEventoSchema, PAPEIS_FILA, PAPEIS_RECHAMADA, puloEventoSchema, rechamadaEventoSchema } from "../cancha/fila.js";
import { aplicarDesconsideracao, desconsideradasEventoSchema } from "../cancha/recusadas.js";
import { aplicarWo, PAPEIS_WO, woEventoSchema } from "../cancha/wo.js";
import { ErroOrdem, obterEntradas } from "../voltas/candidatas.js";
import { auditarSorteio } from "../voltas/ordem.js";
import { PAPEIS_CADASTRO } from "../rodeios/mutacao.js";
import { aplicarEncerramento, encerramentoEventoSchema, ErroEncerramento, PAPEIS_ENCERRAMENTO } from "../rodeios/encerrar.js";
import { aplicarPorteira } from "../rodeios/porteira.js";
import { aplicarInscricaoBalcao, eventoBalcaoSchema, tipoEventoBalcao } from "../inscricoes/balcao.js";
import { ErroInscricao } from "../inscricoes/equipe.js";
import { aplicarDecisaoOnline, eventoOnlineSchema, REGRAS_ONLINE } from "../inscricoes/online.js";
import { avisarLote } from "../midia/sincronia.js";
import { comCadastrosDoHub, ErroCadastro, traduzirCompetidores } from "./cadastros.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const eventoSchema = canchaEventEnvelopeSchema.extend({ seq: z.number().int().positive().safe() });
const loteSchema = z.array(eventoSchema).min(1).max(100);
const papeisFila: readonly string[] = PAPEIS_FILA;
const papeisRechamada: readonly string[] = PAPEIS_RECHAMADA;
const papeisWo: readonly string[] = PAPEIS_WO;
const papeisCadastro: readonly string[] = PAPEIS_CADASTRO;
const papeisRacha: readonly string[] = PAPEIS_RACHA;
const papeisPremiacao: readonly string[] = PAPEIS_PREMIACAO;
const papeisCaixa: readonly string[] = PAPEIS_CAIXA;
const papeisCredito: readonly string[] = PAPEIS_CREDITO;
const papeisEncerramento: readonly string[] = PAPEIS_ENCERRAMENTO;
const ordemSchema = z.strictObject({ volta_id: uuidV7Schema, modalidade_id: uuidV7Schema, cancha_id: uuidV7Schema, audit_id: uuidV7Schema,
  seed: z.number().int().nonnegative().max(2147483646), ordem: z.array(z.strictObject({ id: uuidV7Schema,
    inscricao_id: uuidV7Schema, posicao: z.number().int().positive(), competidor_atual_id: uuidV7Schema })).min(1) });
const caixaSchema = z.discriminatedUnion("acao", [
  z.strictObject({ acao: z.literal("ABRIR_TURNO"), sessao_id: uuidV7Schema, saldo_inicial_centavos: centavosSchema }),
  z.strictObject({ acao: z.literal("FECHAR_TURNO"), sessao_id: uuidV7Schema, saldo_declarado_centavos: centavosSchema }),
  pagamentoPremioEventoSchema,
]);
class ErroSync extends Error { constructor(readonly status: 409 | 422, texto: string) { super(texto); } }

export function registrarEventos(api: FastifyInstance, banco: Banco, credenciais: readonly { tenantId: string; token: string }[]): void {
  api.post("/api/v1/sync/events", async (request, reply) => {
    if (!credenciais.length) return reply.code(503).send({ erro: "Sincronização do Hub não configurada." });
    const credencial = credenciais.find((item) => conferirToken(request.headers.authorization, item.token));
    if (!credencial) return reply.code(401).send({ erro: "Credencial de sincronização inválida." });
    const hub = uuidV7Schema.safeParse(request.headers["x-hub-device-id"]);
    const lote = loteSchema.safeParse(request.body);
    if (!hub.success || !lote.success) return reply.code(422).send({ erro: "Lote de sincronização inválido." });

    const aplicados: z.infer<typeof eventoSchema>[] = [];
    try {
      const recebidos = await banco.transaction(async (tx) => {
        let sequencia = await ultimaSequencia(tx, credencial.tenantId, hub.data);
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

          // A cadeia abaixo lê o payload já com os cadastros da nuvem. O recibo continua sobre o evento original.
          const payload = await traduzirCompetidores(tx, evento.tenant_id, evento.payload);
          if (evento.event_type === "VOLTA_HOMOLOGADA_PIN") {
            const resultado = homologacaoEventoSchema.safeParse(payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de homologação inválido.");
            if (!["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"].includes(ator.role) || resultado.data.homologada_em !== evento.occurred_at) throw new ErroSync(409, "Homologação fora do escopo do evento.");
            await aplicarHomologacao(tx, { ...resultado.data, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, actor_id: evento.actor_user_id, device_id: evento.device_id, client_mutation_id: evento.client_mutation_id });
          } else if (evento.event_type === "FORCA_ENCERRADA_RACHA_PIN") {
            const resultado = rachaEventoSchema.safeParse(payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de acordo de racha inválido.");
            if (!papeisRacha.includes(ator.role) || resultado.data.homologada_em !== evento.occurred_at) throw new ErroSync(409, "Acordo de racha fora do escopo do evento.");
            await aplicarAcordoRacha(tx, { ...resultado.data, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, actor_id: evento.actor_user_id, device_id: evento.device_id, client_mutation_id: evento.client_mutation_id });
          } else if (evento.event_type === "PREMIACAO_HOMOLOGADA_PIN") {
            const resultado = premiacaoEventoSchema.safeParse(payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de premiação inválido.");
            if (!papeisPremiacao.includes(ator.role) || resultado.data.homologada_em !== evento.occurred_at) throw new ErroSync(409, "Premiação fora do escopo do evento.");
            await aplicarPremiacao(tx, { ...resultado.data, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, actor_id: evento.actor_user_id, device_id: evento.device_id });
          } else if (evento.event_type === "JULGAMENTO_REVISADO") {
            const resultado = revisaoEventoSchema.safeParse(payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de revisão inválido.");
            if (!["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"].includes(ator.role) || resultado.data.revisado_em !== evento.occurred_at) throw new ErroSync(409, "Revisão fora do escopo do evento.");
            await aplicarRevisao(tx, { ...resultado.data, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, actor_id: evento.actor_user_id, device_id: evento.device_id, client_mutation_id: evento.client_mutation_id });
          } else if (evento.event_type === "ARMADA_RECUSADA_DESCONSIDERADA") {
            const resultado = desconsideradasEventoSchema.safeParse(payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de armada desconsiderada inválido.");
            if (!["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"].includes(ator.role) || resultado.data.registrado_em !== evento.occurred_at) throw new ErroSync(409, "Decisão fora do escopo do evento.");
            await aplicarDesconsideracao(tx, { ...resultado.data, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, actor_id: evento.actor_user_id, device_id: evento.device_id });
          } else if (evento.event_type === "JULGAMENTO_DESFEITO") {
            const resultado = desfazerEventoSchema.safeParse(payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de correção inválido.");
            if (!["JUIZ", "JUIZ_CHEFE"].includes(ator.role) || resultado.data.desfeito_em !== evento.occurred_at) throw new ErroSync(409, "Correção fora do escopo do evento.");
            await aplicarDesfazer(tx, { ...resultado.data, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, actor_id: evento.actor_user_id, device_id: evento.device_id });
          } else if (evento.event_type === "JULGAMENTO_OFFLINE_DESFEITO") {
            const parSchema = z.strictObject({ julgamento: julgamentoEventoSchema, desfazer: desfazerEventoSchema.extend({ client_mutation_id: uuidV7Schema, ocorrido_no_dispositivo_em: utcTimestampSchema }), decisao: z.strictObject({ julgamento_id: uuidV7Schema, julgamento_ativo_id: uuidV7Schema, conflito: z.boolean(), proxima_inscricao_id: uuidV7Schema.nullable() }), desfeito: z.boolean() });
            const resultado = parSchema.safeParse(payload);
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
            const resultado = julgamentoEventoSchema.safeParse(payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de julgamento inválido.");
            const p = resultado.data;
            if (!["JUIZ", "JUIZ_CHEFE"].includes(ator.role) || p.client_mutation_id !== evento.client_mutation_id || p.device_id !== evento.device_id || p.created_at !== evento.occurred_at) throw new ErroSync(409, "Julgamento fora do escopo do evento.");
            if (p.media_exibir_em && (p.media_exibir_em < p.created_at || Date.parse(p.media_exibir_em) - Date.parse(p.created_at) > 2147483647)) throw new ErroSync(422, "Prazo de mídia inválido no julgamento.");
            await aplicarJulgamento(tx, { ...p, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, juiz_id: evento.actor_user_id });
          } else if (evento.event_type === "BRETE_PONTEIRO_ATUALIZADO") {
            const resultado = chamadaEventoSchema.safeParse(payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de chamada inválido.");
            const p = resultado.data;
            if (!papeisFila.includes(ator.role) || p.chamado_em !== evento.occurred_at) throw new ErroSync(409, "Ator ou horário da chamada inválido.");
            const chamada = await aplicarChamada(tx, { tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, chamado_em: p.chamado_em, esperada: { volta_id: p.volta_id, inscricao_id: p.inscricao_id } });
            if (!isDeepStrictEqual(chamada, p)) throw new ErroSync(409, "Chamada diverge da fila espelhada.");
          } else if (evento.event_type === "INSCRICAO_PULADA_FILA") {
            const resultado = puloEventoSchema.safeParse(payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de equipe pulada inválido.");
            const p = resultado.data;
            if (!papeisFila.includes(ator.role) || p.pulado_em !== evento.occurred_at) throw new ErroSync(409, "Ator ou horário do pulo inválido.");
            const pulo = await aplicarPulo(tx, { tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, actor_id: evento.actor_user_id, device_id: evento.device_id,
              volta_id: p.volta_id, inscricao_id: p.inscricao_id, audit_id: p.audit_id, motivo: p.motivo, pulado_em: p.pulado_em });
            if (!isDeepStrictEqual(pulo, p)) throw new ErroSync(409, "A equipe pulada diverge da fila espelhada.");
          } else if (evento.event_type === "INSCRICAO_RECHAMADA_FILA") {
            const resultado = rechamadaEventoSchema.safeParse(payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de rechamada inválido.");
            const p = resultado.data;
            if (!papeisRechamada.includes(ator.role) || p.rechamada_em !== evento.occurred_at) throw new ErroSync(409, "Ator ou horário da rechamada inválido.");
            const rechamada = await aplicarRechamada(tx, { tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, actor_id: evento.actor_user_id, device_id: evento.device_id,
              volta_id: p.volta_id, inscricao_id: p.inscricao_id, audit_id: p.audit_id, motivo: p.motivo, rechamada_em: p.rechamada_em });
            if (!isDeepStrictEqual(rechamada, p)) throw new ErroSync(409, "A rechamada diverge da fila espelhada.");
          } else if (evento.event_type === "INSCRICAO_WO_PIN") {
            const resultado = woEventoSchema.safeParse(payload);
            if (!resultado.success || !evento.cancha_id) throw new ErroSync(422, "Evento de W.O. inválido.");
            const { armadas, ordem_id: _derivada, ...p } = resultado.data;
            if (!papeisWo.includes(ator.role) || p.declarado_em !== evento.occurred_at) throw new ErroSync(409, "Ator ou horário do W.O. inválido.");
            const wo = await aplicarWo(tx, { ...p, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, cancha_id: evento.cancha_id, actor_id: evento.actor_user_id, device_id: evento.device_id,
              identificar: (indice) => { const armada = armadas[indice]; return armada && { id: armada.id, client_mutation_id: armada.client_mutation_id }; } });
            if (!isDeepStrictEqual(wo, resultado.data)) throw new ErroSync(409, "O W.O. diverge da fila espelhada.");
          } else if (evento.event_type === "ORDEM_VOLTA_GERADA") {
            const resultado = ordemSchema.safeParse(payload);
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
            await auditarSorteio(tx, { id: p.audit_id, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, usuario_id: evento.actor_user_id, device_id: evento.device_id, created_at: evento.occurred_at, volta_id: p.volta_id, equipes: p.ordem.length, cancha: cancha.nome });
          } else if (evento.event_type === "PORTEIRA_MODALIDADE_ATUALIZADA") {
            const resultado = porteiraEventoSchema.safeParse(payload);
            if (!resultado.success) throw new ErroSync(422, "Evento de porteira inválido.");
            const { porteira_fechada_em: _derivada, ...p } = resultado.data;
            if (!papeisCadastro.includes(ator.role) || p.registrado_em !== evento.occurred_at) throw new ErroSync(409, "Ator ou horário da porteira inválido.");
            const porteira = await aplicarPorteira(tx, { ...p, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, actor_id: evento.actor_user_id, device_id: evento.device_id, situacoes: ["EM_ANDAMENTO"] });
            if (!isDeepStrictEqual(porteira, resultado.data)) throw new ErroSync(409, "A porteira diverge do cadastro espelhado.");
          } else if (evento.event_type === "CAIXA_MOVIMENTO_REGISTRADO") {
            const caixa = caixaSchema.safeParse(payload);
            if (!caixa.success) throw new ErroSync(422, "Evento de caixa inválido.");
            if (!papeisCaixa.includes(ator.role)) throw new ErroSync(409, "Ator sem atribuição para o caixa.");
            if (caixa.data.acao === "ABRIR_TURNO") {
              await tx.insert(sessoes_caixa).values({
                id: caixa.data.sessao_id, tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id,
                operador_id: evento.actor_user_id, saldo_inicial_centavos: caixa.data.saldo_inicial_centavos, aberto_em: evento.occurred_at,
              });
            } else if (caixa.data.acao === "PAGAR_PREMIO") {
              const pagamento = await aplicarPagamentoPremio(tx, { tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, actor_id: evento.actor_user_id, client_mutation_id: evento.client_mutation_id, pago_em: evento.occurred_at }, caixa.data);
              if (pagamento.valor_centavos !== caixa.data.valor_centavos) throw new ErroSync(409, "O valor pago diverge do prêmio assinado.");
            } else {
              const [turno] = await tx.select().from(sessoes_caixa).where(and(eq(sessoes_caixa.id, caixa.data.sessao_id),
                eq(sessoes_caixa.tenant_id, evento.tenant_id), eq(sessoes_caixa.rodeio_id, evento.rodeio_id), isNull(sessoes_caixa.fechado_em)));
              if (!turno || (turno.operador_id !== evento.actor_user_id && ator.role !== "TESOUREIRO")) throw new ErroSync(409, "Turno de caixa não está aberto para este operador.");
              await tx.update(sessoes_caixa).set({ saldo_declarado_fechamento_centavos: caixa.data.saldo_declarado_centavos, fechado_em: evento.occurred_at })
                .where(and(eq(sessoes_caixa.id, turno.id), isNull(sessoes_caixa.fechado_em)));
            }
          } else if (evento.event_type === "INSCRICAO_PRESENCIAL_CRIADA" || evento.event_type === "PRE_FILA_RESGATADA" || evento.event_type === "RECOMPRA_CRIADA") {
            const resultado = eventoBalcaoSchema.safeParse(evento.payload);
            if (!resultado.success) throw new ErroSync(422, "Evento de inscrição no balcão inválido.");
            const { comando, derivados, cadastros } = resultado.data;
            if (ator.role !== "SECRETARIA" || comando.registrado_em !== evento.occurred_at || tipoEventoBalcao(comando) !== evento.event_type || (evento.cancha_id ?? null) !== (derivados.encaixe?.cancha_id ?? null)
              || comando.integrantes.length !== cadastros.length || comando.integrantes.some(({ competidor_id }, i) => competidor_id !== cadastros[i]?.competidor.id)) throw new ErroSync(409, "Inscrição no balcão fora do escopo do evento.");
            const escopo = { tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, actor_id: evento.actor_user_id, device_id: evento.device_id };
            const inscricao = await comCadastrosDoHub(tx, { ...escopo, quando: evento.occurred_at }, cadastros, (ids) => aplicarInscricaoBalcao(tx, { ...escopo, client_mutation_id: evento.client_mutation_id },
              { ...comando, integrantes: comando.integrantes.map((integrante, i) => ({ ...integrante, competidor_id: ids[i] ?? integrante.competidor_id })) }, cadastros));
            if (!isDeepStrictEqual(inscricao.derivados, derivados)) throw new ErroSync(409, "A inscrição diverge da fila ou dos valores espelhados.");
          } else if (evento.event_type === "INSCRICAO_ONLINE_DECIDIDA") {
            const resultado = eventoOnlineSchema.safeParse(payload);
            if (!resultado.success) throw new ErroSync(422, "Evento de decisão sobre pagamento online inválido.");
            const { comando, derivados } = resultado.data;
            if (!REGRAS_ONLINE[comando.acao].papeis.some((papel) => papel === ator.role) || comando.registrado_em !== evento.occurred_at || (evento.cancha_id ?? null) !== (derivados.encaixe?.cancha_id ?? null)) throw new ErroSync(409, "Decisão sobre pagamento online fora do escopo do evento.");
            const decisao = await aplicarDecisaoOnline(tx, { tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, actor_id: evento.actor_user_id, device_id: evento.device_id }, comando);
            if (!isDeepStrictEqual(decisao, derivados)) throw new ErroSync(409, "A decisão sobre o pagamento online diverge da fila espelhada.");
          } else if (evento.event_type === "CREDITOS_CHUVA_CONVERTIDOS_PIN") {
            const resultado = conversaoEventoSchema.safeParse(payload);
            if (!resultado.success) throw new ErroSync(422, "Evento de conversão em créditos inválido.");
            if (!papeisCredito.includes(ator.role) || resultado.data.convertido_em !== evento.occurred_at) throw new ErroSync(409, "Conversão em créditos fora do escopo do evento.");
            await aplicarConversao(tx, { tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, actor_id: evento.actor_user_id, device_id: evento.device_id, client_mutation_id: evento.client_mutation_id }, resultado.data, ["EM_ANDAMENTO"]);
          } else if (evento.event_type === "OPERACAO_ENCERRADA") {
            const resultado = encerramentoEventoSchema.safeParse(payload);
            if (!resultado.success) throw new ErroSync(422, "Evento de encerramento inválido.");
            if (!papeisEncerramento.includes(ator.role) || resultado.data.encerrado_em !== evento.occurred_at) throw new ErroSync(409, "Encerramento fora do escopo do evento.");
            await aplicarEncerramento(tx, { tenant_id: evento.tenant_id, rodeio_id: evento.rodeio_id, actor_id: evento.actor_user_id, device_id: evento.device_id }, resultado.data);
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
          aplicados.push(evento);
        }
        return respostas;
      });
      await avisarLote(api, banco, aplicados);
      return reply.header("cache-control", "no-store").send({ recebidos });
    } catch (erro) {
      if (erro instanceof ErroSync) return reply.code(erro.status).send({ erro: erro.message });
      if (erro instanceof ErroApuracao || erro instanceof ErroPremio || erro instanceof ErroCredito || erro instanceof ErroEncerramento) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof ErroOrdem || erro instanceof ErroCadastro) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof ErroInscricao) return reply.code(erro.status === 422 ? 422 : 409).send({ erro: erro.message });
      throw erro;
    }
  });
}
