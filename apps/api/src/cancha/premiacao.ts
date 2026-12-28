import { createHash } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { AVISO_HOMOLOGACAO, centavosSchema, homologarPremiacaoSchema, motivoCadastroSchema, pinSchema, previaPremiacaoSchema, resultadoPremiacaoSchema, tiroDeLacoConfigSchema, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { PreviaPremiacao, TiroDeLacoConfig } from "@gestao-campeira/contracts";
import { calculatePremiacaoPercentual } from "@gestao-campeira/engines";
import { audit_logs, canchas, competidores, inscricao_membros, inscricoes, local_event_store, modalidades, mutation_receipts, openDatabase, ordem_chamada, premiacoes_homologadas, rodeios, transacoes_financeiras, voltas_baterias } from "@gestao-campeira/db";
import { conferirPin, resumoDoPin } from "../auth/pin.js";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { ErroApuracao } from "./apurar.js";
import { trocadasPorRecompra } from "./desfecho.js";
import { calcularPrevia } from "./previa.js";
import { codigoDoRecibo } from "./racha.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Escopo = { tenant_id: string; rodeio_id: string; cancha_id: string };

/** SPEC, princípio 4: recibo de prêmio só sai com PIN do diretor campeiro ou do juiz chefe. */
export const PAPEIS_PREMIACAO = ["DIRETOR_CAMPEIRO", "JUIZ_CHEFE"] as const;
const premiadaSchema = z.strictObject({ id: uuidV7Schema, inscricao_id: uuidV7Schema, colocacao: z.number().int().min(1).max(100), valor_centavos: centavosSchema });
export const premiacaoEventoSchema = z.strictObject({ volta_id: uuidV7Schema, premiacoes: z.array(premiadaSchema).min(1).max(100), audit_id: uuidV7Schema, motivo: motivoCadastroSchema, homologada_em: utcTimestampSchema });
type Assinatura = z.infer<typeof premiacaoEventoSchema> & Escopo & { actor_id: string; device_id: string };

/** A disputa encerrada e quem pode receber prêmio nela. O campeão vem da decisão assinada, nunca do que foi digitado na premiação. */
async function localizarDisputa(tx: Transacao, voltaId: string, escopo: Escopo) {
  const [linha] = await tx.select({ volta: voltas_baterias, modalidade: modalidades }).from(voltas_baterias)
    .innerJoin(modalidades, eq(modalidades.id, voltas_baterias.modalidade_id))
    .innerJoin(canchas, eq(canchas.id, voltas_baterias.cancha_id)).innerJoin(rodeios, eq(rodeios.id, canchas.rodeio_id))
    .where(and(eq(voltas_baterias.id, voltaId), eq(voltas_baterias.tenant_id, escopo.tenant_id), eq(voltas_baterias.cancha_id, escopo.cancha_id),
      eq(modalidades.rodeio_id, escopo.rodeio_id), eq(canchas.rodeio_id, escopo.rodeio_id), eq(rodeios.status, "EM_ANDAMENTO")));
  if (!linha) throw new ErroApuracao("A volta não está disponível para premiação nesta cancha.");
  const { volta, modalidade } = linha;
  let regras: TiroDeLacoConfig;
  try { regras = tiroDeLacoConfigSchema.parse(JSON.parse(modalidade.config_regras_json)); }
  catch { throw new ErroApuracao("Configuração esportiva inválida."); }
  const homologada_em = volta.status === "HOMOLOGADA" ? volta.homologada_por_pin_em : null;
  let campeao: string | null = null;
  if (homologada_em && volta.encerrado_por_acordo_racha === 0) {
    const previa = await calcularPrevia(tx, { voltaId: volta.id, canchaId: escopo.cancha_id, rodeioId: escopo.rodeio_id, tenantId: escopo.tenant_id });
    if ("erro" in previa) throw new ErroApuracao(previa.erro);
    campeao = previa.dados.resultado_homologado?.campeao_inscricao_id ?? null;
  }
  if (!homologada_em || (!campeao && volta.encerrado_por_acordo_racha === 0)) throw new ErroApuracao("Esta volta não encerrou a disputa. Homologue o campeão antes de premiar.");

  const pagas = await tx.select({ id: inscricoes.id, codigo: inscricoes.codigo_formacao, forca: inscricoes.forca_atribuida }).from(inscricoes)
    .where(and(eq(inscricoes.modalidade_id, modalidade.id), eq(inscricoes.tenant_id, escopo.tenant_id), eq(inscricoes.rodeio_id, escopo.rodeio_id), eq(inscricoes.status_pagamento, "PAGO"))).orderBy(asc(inscricoes.id));
  // Sem forças, disputou quem foi chamado em alguma volta e não deu lugar a uma recompra.
  const chamadas = new Set((await tx.select({ id: ordem_chamada.inscricao_id }).from(ordem_chamada).innerJoin(voltas_baterias, eq(voltas_baterias.id, ordem_chamada.volta_id)).where(eq(voltas_baterias.modalidade_id, modalidade.id))).map(({ id }) => id));
  const trocadas = await trocadasPorRecompra(tx, modalidade.id, escopo.tenant_id);
  const equipes = pagas.filter((item) => volta.forca === null ? chamadas.has(item.id) && !trocadas.has(item.id) : item.forca === volta.forca);
  if (campeao && !equipes.some(({ id }) => id === campeao)) throw new ErroApuracao("A inscrição campeã diverge da decisão homologada por PIN.");
  const premiadas = new Map((await tx.select().from(premiacoes_homologadas).where(and(eq(premiacoes_homologadas.modalidade_id, modalidade.id), eq(premiacoes_homologadas.tenant_id, escopo.tenant_id)))).map((item) => [item.inscricao_id, item]));
  return { volta, modalidade, regras, campeao, homologada_em, equipes, premiadas };
}

/** Assina os prêmios por colocação. A nuvem repete a mesma conferência com o evento do Hub. */
export async function aplicarPremiacao(tx: Transacao, entrada: Assinatura): Promise<z.infer<typeof resultadoPremiacaoSchema>> {
  const { volta, modalidade, campeao, equipes, premiadas } = await localizarDisputa(tx, entrada.volta_id, entrada);
  const participantes = new Set(equipes.map(({ id }) => id));
  if (new Set(entrada.premiacoes.map(({ inscricao_id }) => inscricao_id)).size !== entrada.premiacoes.length) throw new ErroApuracao("Informe cada equipe uma única vez.");
  for (const { inscricao_id, colocacao } of entrada.premiacoes) {
    if (!participantes.has(inscricao_id)) throw new ErroApuracao("Uma das equipes não participou desta disputa.");
    if (premiadas.has(inscricao_id)) throw new ErroApuracao("Uma das equipes já tem prêmio assinado, e a assinatura não pode ser refeita.");
    if (colocacao === 1 && inscricao_id !== campeao) throw new ErroApuracao(campeao ? "O primeiro lugar é da equipe homologada como campeã." : "O primeiro lugar já foi dividido no acordo de racha.");
    if (colocacao !== 1 && inscricao_id === campeao) throw new ErroApuracao("A equipe campeã precisa constar em primeiro lugar.");
  }
  // As demais colocações podem ser assinadas depois, mas nunca antes da campeã.
  if (campeao && !premiadas.has(campeao) && !entrada.premiacoes.some(({ inscricao_id }) => inscricao_id === campeao)) throw new ErroApuracao("Inclua a equipe campeã na premiação.");

  const quando = entrada.homologada_em;
  await tx.insert(audit_logs).values({ id: entrada.audit_id, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, entidade_alvo: "voltas_baterias", registro_id: volta.id, acao: "HOMOLOGAR_PREMIACAO", usuario_id: entrada.actor_id, pin_verificado: 1,
    valor_novo_json: JSON.stringify({ forca: volta.forca, campeao_inscricao_id: campeao, premiacoes: entrada.premiacoes }), motivo: entrada.motivo, device_id: entrada.device_id, created_at: quando });
  const premiacoes = entrada.premiacoes.map((item) => ({ ...item, recibo_codigo: codigoDoRecibo(item.id) }));
  await tx.insert(premiacoes_homologadas).values(premiacoes.map(({ id, inscricao_id, colocacao, valor_centavos, recibo_codigo }) => ({ id, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, modalidade_id: modalidade.id, forca: volta.forca, inscricao_id,
    colocacao, por_acordo_racha: 0, valor_premio_centavos: valor_centavos, homologado_por: entrada.actor_id, homologado_por_pin_em: quando, recibo_codigo, created_at: quando })));
  return { volta_id: volta.id, forca: volta.forca, homologada_em: quando, premiacoes };
}

/** O que o cadastro da modalidade sugere pagar. Serve de lembrete para quem assina e nunca vira prêmio sozinho. */
async function referenciaDoCadastro(tx: Transacao, modalidade: typeof modalidades.$inferSelect, regras: TiroDeLacoConfig): Promise<PreviaPremiacao["referencia"]> {
  const { tipo, valores_fixos_centavos, percentual_pote, distribuicao_percentual } = regras.premiacao;
  const porColocacao = (valores: Record<string, number>) => new Map(Object.entries(valores).flatMap(([colocacao, valor]) => /^[1-9]\d?$/.test(colocacao) ? [[Number(colocacao), valor] as const] : []));
  const base = { tipo, quantidade_forcas: regras.forcas.length };
  if (tipo === "VALOR_FIXO") return { ...base, arrecadado_liquido_centavos: null, pote_centavos: null, colocacoes: [...porColocacao(valores_fixos_centavos ?? {})].sort(([a], [b]) => a - b).map(([colocacao, valor_centavos]) => ({ colocacao, valor_centavos })) };
  const recebidos = await tx.select({ valor: transacoes_financeiras.valor_liquido_ctg_centavos, devolvido: transacoes_financeiras.estornado_entidade_centavos }).from(transacoes_financeiras).innerJoin(inscricoes, eq(inscricoes.id, transacoes_financeiras.inscricao_id))
    .where(and(eq(inscricoes.modalidade_id, modalidade.id), eq(inscricoes.status_pagamento, "PAGO"), eq(transacoes_financeiras.tenant_id, modalidade.tenant_id), inArray(transacoes_financeiras.tipo, ["INSCRICAO", "RECOMPRA"]), eq(transacoes_financeiras.status, "PAGO")));
  const arrecadado = Number(recebidos.reduce((soma, { valor, devolvido }) => soma + BigInt(valor - devolvido), 0n));
  const distribuicao = porColocacao(distribuicao_percentual ?? {});
  if (percentual_pote === undefined || distribuicao.size !== Object.keys(distribuicao_percentual ?? {}).length) return null;
  const { poteCentavos, colocacoes } = calculatePremiacaoPercentual(arrecadado, percentual_pote, distribuicao);
  return { ...base, arrecadado_liquido_centavos: arrecadado, pote_centavos: poteCentavos, colocacoes: colocacoes.map(({ colocacao, valorCentavos }) => ({ colocacao, valor_centavos: valorCentavos })) };
}

export function registrarPremiacao(api: FastifyInstance, banco: Banco, segredo: string): void {
  const caminho = "/api/v1/canchas/:canchaId/voltas/:voltaId/premiacao";
  const paramsSchema = z.strictObject({ canchaId: uuidV7Schema, voltaId: uuidV7Schema });
  const naoEncontrada = "Cancha não encontrada.";

  api.get(caminho, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Confira os dados da volta." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: naoEncontrada });
    const sessao = await exigirSessao(banco, request, PAPEIS_PREMIACAO, cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: naoEncontrada });
    try {
      const dados = await banco.transaction(async (tx) => {
        const { volta, modalidade, regras, campeao, homologada_em, equipes, premiadas } = await localizarDisputa(tx, params.data.voltaId, { tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id });
        const pessoas = await tx.select({ inscricao_id: inscricao_membros.inscricao_id, nome: competidores.nome }).from(inscricao_membros).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id))
          .where(inArray(inscricao_membros.inscricao_id, equipes.map(({ id }) => id))).orderBy(asc(inscricao_membros.ordem_na_equipe));
        return previaPremiacaoSchema.parse({ volta_id: volta.id, modalidade_nome: modalidade.nome, forca: volta.forca, aviso: AVISO_HOMOLOGACAO, homologada_em, campeao_inscricao_id: campeao, referencia: await referenciaDoCadastro(tx, modalidade, regras),
          equipes: equipes.map(({ id, codigo }) => {
            const premio = premiadas.get(id);
            return { inscricao_id: id, codigo_formacao: codigo, integrantes: pessoas.filter((item) => item.inscricao_id === id).map(({ nome }) => nome),
              premiacao: premio ? { colocacao: premio.colocacao, valor_centavos: premio.valor_premio_centavos, acordo_racha: premio.por_acordo_racha === 1 } : null };
          }) });
      });
      return reply.header("cache-control", "no-store").send(dados);
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      throw erro;
    }
  });

  api.post(caminho, { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    const corpo = homologarPremiacaoSchema.safeParse(request.body);
    if (!params.success) return reply.code(422).send({ erro: "Confira os dados da premiação." });
    if (!corpo.success) {
      if (!z.object({ pin: pinSchema }).safeParse(request.body).success) return reply.code(403).send({ erro: "Informe um PIN válido para assinar a premiação." });
      return reply.code(422).send({ erro: "Confira o motivo, as colocações e os valores." });
    }
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: naoEncontrada });
    const sessao = await exigirSessao(banco, request, PAPEIS_PREMIACAO, cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: naoEncontrada });
    const { pin, ...entrada } = corpo.data;
    const escopo = { tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id };
    const hash = createHash("sha256").update(JSON.stringify(["homologar-premiacao", cancha.id, params.data.voltaId, sessao.actorId, entrada, resumoDoPin(segredo, pin)])).digest("hex");
    try {
      const pinValido = await conferirPin(banco, sessao, pin, PAPEIS_PREMIACAO);
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, entrada.client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          return { status: 200, dados: resultadoPremiacaoSchema.parse(JSON.parse(recibo.result_json)) } as const;
        }
        if (!await pinValido(tx)) return { status: 403, erro: "PIN inválido ou perfil sem autorização." } as const;
        const evento = premiacaoEventoSchema.parse({ volta_id: params.data.voltaId, premiacoes: entrada.colocacoes.map((item) => ({ id: v7(), ...item })), audit_id: v7(), motivo: entrada.motivo, homologada_em: new Date().toISOString() });
        const dados = await aplicarPremiacao(tx, { ...evento, ...escopo, actor_id: sessao.actorId, device_id: entrada.device_id });
        await tx.insert(local_event_store).values({ ...escopo, actor_user_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id, event_type: "PREMIACAO_HOMOLOGADA_PIN", payload_json: JSON.stringify(evento), occurred_at: evento.homologada_em });
        await tx.insert(mutation_receipts).values({ client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: evento.homologada_em });
        return { status: 200, dados } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
      return reply.header("cache-control", "no-store").send(resultado.dados);
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: erro.message });
      throw erro;
    }
  });
}
