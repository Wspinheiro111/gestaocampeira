import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { acordoRachaSchema, AVISO_HOMOLOGACAO, motivoCadastroSchema, pinSchema, previaRachaSchema, resultadoRachaSchema, tiroDeLacoConfigSchema, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { TiroDeLacoConfig } from "@gestao-campeira/contracts";
import { calculateRachaDistribution } from "@gestao-campeira/engines";
import { audit_logs, canchas, competidores, homologacao_pin, inscricao_membros, inscricoes, julgamentos, local_event_store, modalidades, mutation_receipts, openDatabase, premiacoes_homologadas, rodeios, voltas_baterias } from "@gestao-campeira/db";
import { conferirPin, resumoDoPin } from "../auth/pin.js";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { origemDaRodada } from "../voltas/decisao.js";
import { ErroApuracao } from "./apurar.js";
import { calcularPrevia } from "./previa.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Escopo = { tenant_id: string; rodeio_id: string; cancha_id: string };

export const PAPEIS_RACHA = ["DIRETOR_CAMPEIRO", "PATRAO"] as const;
const parcelaSchema = z.strictObject({ id: uuidV7Schema, inscricao_id: uuidV7Schema, valor_centavos: z.number().int().positive().safe() });
export const rachaEventoSchema = z.strictObject({
  volta_id: uuidV7Schema, valor_pote_centavos: z.number().int().positive().safe(), premiacoes: z.array(parcelaSchema).min(2),
  audit_id: uuidV7Schema, pin_evidencia_id: uuidV7Schema, versao_previa: z.string().regex(/^[0-9a-f]{64}$/), motivo: motivoCadastroSchema, homologada_em: utcTimestampSchema,
});
type Acordo = z.infer<typeof rachaEventoSchema> & Escopo & { actor_id: string; device_id: string; client_mutation_id: string };

/** Código impresso no recibo. Sai do identificador, para ser igual no Hub e na nuvem e não se repetir entre rodeios. */
export const codigoDoRecibo = (premiacaoId: string) => `PR-${premiacaoId.replaceAll("-", "").slice(-10).toUpperCase()}`;

/**
 * Quem ainda está na disputa segundo a última decisão assinada. O acordo só é possível entre rodadas: antes da primeira armada valem os
 * finalistas homologados; com a rodada completa, valem os que continuariam. No meio da rodada não há como saber quem é finalista.
 */
async function localizarFinalistas(tx: Transacao, voltaId: string, escopo: Escopo) {
  const [linha] = await tx.select({ volta: voltas_baterias, modalidade: modalidades }).from(voltas_baterias)
    .innerJoin(modalidades, eq(modalidades.id, voltas_baterias.modalidade_id))
    .innerJoin(canchas, eq(canchas.id, voltas_baterias.cancha_id)).innerJoin(rodeios, eq(rodeios.id, canchas.rodeio_id))
    .where(and(eq(voltas_baterias.id, voltaId), eq(voltas_baterias.tenant_id, escopo.tenant_id), eq(voltas_baterias.cancha_id, escopo.cancha_id),
      eq(modalidades.rodeio_id, escopo.rodeio_id), eq(canchas.rodeio_id, escopo.rodeio_id), eq(canchas.ativa, 1), eq(rodeios.status, "EM_ANDAMENTO")));
  if (!linha) throw new ErroApuracao("A volta não está disponível para acordo nesta cancha.");
  const { volta, modalidade } = linha;
  if (volta.status === "HOMOLOGADA") throw new ErroApuracao("Esta volta já foi homologada.");
  if (volta.fase !== "FORCA_FINAL" && volta.fase !== "MATA_MATA") throw new ErroApuracao("O acordo de racha é feito entre finalistas. Homologue antes a fase classificatória.");
  let regras: TiroDeLacoConfig;
  try { regras = tiroDeLacoConfigSchema.parse(JSON.parse(modalidade.config_regras_json)); }
  catch { throw new ErroApuracao("Configuração esportiva inválida."); }
  if (!regras.permite_acordo_racha) throw new ErroApuracao("O regulamento desta modalidade não permite acordo de racha.");

  const origem = await origemDaRodada(tx, volta, regras, escopo.rodeio_id);
  if (!origem) throw new ErroApuracao("A rodada anterior não possui homologação por PIN válida.");
  const equipes = await tx.select().from(inscricoes).where(and(inArray(inscricoes.id, origem.assinadas), eq(inscricoes.modalidade_id, modalidade.id), eq(inscricoes.tenant_id, escopo.tenant_id), eq(inscricoes.rodeio_id, escopo.rodeio_id)));
  if (equipes.length !== origem.assinadas.length || equipes.some((equipe) => equipe.status_pagamento !== "PAGO" || equipe.eliminado !== 0 || equipe.forca_atribuida !== volta.forca))
    throw new ErroApuracao("As inscrições finalistas divergem da decisão homologada por PIN.");

  const previa = await calcularPrevia(tx, { voltaId: volta.id, canchaId: escopo.cancha_id, rodeioId: escopo.rodeio_id, tenantId: escopo.tenant_id });
  if ("erro" in previa) throw new ErroApuracao(previa.erro);
  const [armada] = await tx.select({ id: julgamentos.id }).from(julgamentos).where(eq(julgamentos.volta_id, volta.id)).limit(1);
  let finalistas = origem.assinadas;
  if (armada) {
    const apuracao = previa.dados.apuracao_final_sugerida;
    if (!previa.dados.pronta_para_conferencia || !apuracao) throw new ErroApuracao("A rodada está pela metade. Conclua as armadas e resolva os conflitos antes de registrar o acordo.");
    if (apuracao.status === "CAMPEAO_DEFINIDO") throw new ErroApuracao("Esta rodada já definiu o vencedor. Homologue o resultado.");
    finalistas = apuracao.finalistas;
  }
  if (finalistas.length < 2) throw new ErroApuracao("O acordo de racha exige pelo menos dois finalistas.");
  const versao = createHash("sha256").update(JSON.stringify(["gestao-campeira-racha-v1", previa.dados.versao, finalistas])).digest("hex");
  return { volta, modalidade, regras, versao, finalistas, fora: origem.assinadas.filter((id) => !finalistas.includes(id)) };
}

function dividir(pote: number, finalistas: readonly string[]) {
  if (pote < finalistas.length) throw new ErroApuracao("O valor do pote não alcança um centavo por finalista.");
  return calculateRachaDistribution(pote, finalistas).map(({ inscricaoId, valorCentavos }) => ({ inscricao_id: inscricaoId, valor_centavos: valorCentavos }));
}

/** Encerra a final por acordo. A nuvem refaz a mesma conta com o evento do Hub e recusa se os finalistas ou os valores divergirem. */
export async function aplicarAcordoRacha(tx: Transacao, entrada: Acordo): Promise<z.infer<typeof resultadoRachaSchema>> {
  const { volta, modalidade, versao, finalistas, fora } = await localizarFinalistas(tx, entrada.volta_id, entrada);
  if (versao !== entrada.versao_previa) throw new ErroApuracao("A prévia mudou; confira novamente antes de assinar.");
  const divisao = dividir(entrada.valor_pote_centavos, finalistas);
  if (!isDeepStrictEqual(entrada.premiacoes.map(({ inscricao_id, valor_centavos }) => ({ inscricao_id, valor_centavos })), divisao)) throw new ErroApuracao("A divisão do prêmio não corresponde aos finalistas homologados.");

  const quando = entrada.homologada_em;
  if (fora.length) await tx.update(inscricoes).set({ eliminado: 1, updated_at: quando }).where(and(inArray(inscricoes.id, fora), eq(inscricoes.tenant_id, entrada.tenant_id), eq(inscricoes.modalidade_id, modalidade.id)));
  await tx.insert(audit_logs).values({ id: entrada.audit_id, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, entidade_alvo: "voltas_baterias", registro_id: volta.id, acao: "ACORDO_RACHA", usuario_id: entrada.actor_id, pin_verificado: 1,
    valor_anterior_json: JSON.stringify({ status: volta.status, versao_previa: entrada.versao_previa, em_disputa: [...finalistas, ...fora] }),
    valor_novo_json: JSON.stringify({ status: "HOMOLOGADA", forca: volta.forca, valor_pote_centavos: entrada.valor_pote_centavos, premiacoes: entrada.premiacoes }), motivo: entrada.motivo, device_id: entrada.device_id, created_at: quando });
  await tx.insert(homologacao_pin).values({ id: entrada.pin_evidencia_id, client_mutation_id: entrada.client_mutation_id, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, volta_id: volta.id, usuario_id: entrada.actor_id, audit_log_id: entrada.audit_id, acao: "ACORDO_RACHA", verificado_em: quando });
  // Quem fecha acordo divide o primeiro lugar.
  const premiacoes = entrada.premiacoes.map((parcela) => ({ ...parcela, recibo_codigo: codigoDoRecibo(parcela.id) }));
  await tx.insert(premiacoes_homologadas).values(premiacoes.map(({ id, inscricao_id, valor_centavos, recibo_codigo }) => ({ id, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, modalidade_id: modalidade.id, forca: volta.forca, inscricao_id,
    colocacao: 1, por_acordo_racha: 1, valor_premio_centavos: valor_centavos, homologado_por: entrada.actor_id, homologado_por_pin_em: quando, recibo_codigo, created_at: quando })));
  await tx.update(voltas_baterias).set({ status: "HOMOLOGADA", encerrado_por_acordo_racha: 1, encerrada_em: volta.encerrada_em ?? quando, homologada_por: entrada.actor_id, homologada_por_pin_em: quando }).where(eq(voltas_baterias.id, volta.id));
  await tx.update(canchas).set({ volta_ativa_id: null }).where(and(eq(canchas.id, entrada.cancha_id), eq(canchas.volta_ativa_id, volta.id)));
  return { volta_id: volta.id, forca: volta.forca, valor_pote_centavos: entrada.valor_pote_centavos, homologada_em: quando, premiacoes };
}

export function registrarAcordoRacha(api: FastifyInstance, banco: Banco, segredo: string): void {
  const caminho = "/api/v1/canchas/:canchaId/voltas/:voltaId/acordo-racha";
  const paramsSchema = z.strictObject({ canchaId: uuidV7Schema, voltaId: uuidV7Schema });
  const naoEncontrada = "Cancha não encontrada.";

  /** Prévia para o modal: quem divide, quanto cabe a cada um e o aviso obrigatório. Não grava nada. */
  api.get(caminho, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    const consulta = z.strictObject({ valor_pote_centavos: z.string().regex(/^[1-9]\d{0,14}$/).transform(Number).optional() }).safeParse(request.query);
    if (!params.success || !consulta.success) return reply.code(422).send({ erro: "Confira a volta e o valor do pote." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: naoEncontrada });
    const sessao = await exigirSessao(banco, request, PAPEIS_RACHA, cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: naoEncontrada });
    const pote = consulta.data.valor_pote_centavos;
    try {
      const dados = await banco.transaction(async (tx) => {
        const { volta, modalidade, regras, versao, finalistas } = await localizarFinalistas(tx, params.data.voltaId, { tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id });
        const pessoas = await tx.select({ inscricao_id: inscricoes.id, codigo: inscricoes.codigo_formacao, nome: competidores.nome }).from(inscricao_membros)
          .innerJoin(inscricoes, eq(inscricoes.id, inscricao_membros.inscricao_id)).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id))
          .where(inArray(inscricao_membros.inscricao_id, finalistas)).orderBy(asc(inscricao_membros.ordem_na_equipe));
        const fixos = regras.premiacao.tipo === "VALOR_FIXO" ? regras.premiacao.valores_fixos_centavos ?? {} : {};
        const referencia = finalistas.reduce((soma, _id, indice) => soma + (fixos[String(indice + 1)] ?? 0), 0);
        return previaRachaSchema.parse({ volta_id: volta.id, modalidade_nome: modalidade.nome, forca: volta.forca, fase: volta.fase, numero_volta: volta.numero_volta, aviso: AVISO_HOMOLOGACAO, versao,
          finalistas: finalistas.map((id) => { const equipe = pessoas.filter((item) => item.inscricao_id === id); return { inscricao_id: id, codigo_formacao: equipe[0]?.codigo, integrantes: equipe.map(({ nome }) => nome) }; }),
          referencia_cadastro_centavos: referencia || null, divisao: pote === undefined ? null : dividir(pote, finalistas) });
      });
      return reply.header("cache-control", "no-store").send(dados);
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      throw erro;
    }
  });

  api.post(caminho, { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    const corpo = acordoRachaSchema.safeParse(request.body);
    if (!params.success) return reply.code(422).send({ erro: "Confira os dados do acordo." });
    if (!corpo.success) {
      if (!z.object({ pin: pinSchema }).safeParse(request.body).success) return reply.code(403).send({ erro: "Informe um PIN válido para registrar o acordo." });
      return reply.code(422).send({ erro: "Confira o motivo e o valor do pote." });
    }
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: naoEncontrada });
    const sessao = await exigirSessao(banco, request, PAPEIS_RACHA, cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: naoEncontrada });
    const { pin, ...entrada } = corpo.data;
    const escopo = { tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id };
    const hash = createHash("sha256").update(JSON.stringify(["acordo-racha", cancha.id, params.data.voltaId, sessao.actorId, entrada, resumoDoPin(segredo, pin)])).digest("hex");
    try {
      const pinValido = await conferirPin(banco, sessao, pin, PAPEIS_RACHA);
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, entrada.client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          return { status: 200, dados: resultadoRachaSchema.parse(JSON.parse(recibo.result_json)), replay: true } as const;
        }
        if (!await pinValido(tx)) return { status: 403, erro: "PIN inválido ou perfil sem autorização." } as const;
        const { finalistas } = await localizarFinalistas(tx, params.data.voltaId, escopo);
        const evento = rachaEventoSchema.parse({ volta_id: params.data.voltaId, valor_pote_centavos: entrada.valor_pote_centavos, premiacoes: dividir(entrada.valor_pote_centavos, finalistas).map((parcela) => ({ id: v7(), ...parcela })),
          audit_id: v7(), pin_evidencia_id: v7(), versao_previa: entrada.versao_previa, motivo: entrada.motivo, homologada_em: new Date().toISOString() });
        const dados = await aplicarAcordoRacha(tx, { ...evento, ...escopo, actor_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id });
        await tx.insert(local_event_store).values({ ...escopo, actor_user_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id, event_type: "FORCA_ENCERRADA_RACHA_PIN", payload_json: JSON.stringify(evento), occurred_at: evento.homologada_em });
        await tx.insert(mutation_receipts).values({ client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: evento.homologada_em });
        return { status: 200, dados, replay: false } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
      // A sala da cancha também atende telas do público: o aviso diz que a final acabou, sem valores nem nomes.
      if (!resultado.replay) { api.salas.to(`cancha:${cancha.id}`).emit("cancha:volta_homologada", { volta_id: resultado.dados.volta_id, acordo_racha: true, homologada_em: resultado.dados.homologada_em }); api.midia.avisar(cancha.id); }
      return reply.header("cache-control", "no-store").send(resultado.dados);
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: erro.message });
      throw erro;
    }
  });
}
