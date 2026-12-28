import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, gt, inArray, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { AVISO_CREDITOS, converterCreditosSchema, creditoListadoSchema, motivoCadastroSchema, pinSchema, previaCreditosSchema, resultadoCreditosSchema, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { PreviaCreditos } from "@gestao-campeira/contracts";
import { dividirEmPartesIguais, valorQueRestou } from "@gestao-campeira/engines";
import { audit_logs, competidores, creditos_competidores, homologacao_pin, hub_authorities, inscricao_membros, inscricoes, local_event_store, modalidades, mutation_receipts, openDatabase, premiacoes_homologadas, rodeios, sessoes_caixa, transacoes_financeiras, voltas_baterias } from "@gestao-campeira/db";
import { conferirPin, resumoDoPin } from "../auth/pin.js";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { listarPendentes } from "../inscricoes/online.js";
import { obterHomologacao } from "../voltas/evidencia.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Escopo = { tenant_id: string; rodeio_id: string };
type Servico = "NUVEM" | "HUB";
type Situacao = PreviaCreditos["modalidades"][number]["situacao"];

export const PAPEIS_CREDITO = ["PATRAO", "TESOUREIRO"] as const;
export class ErroCredito extends Error {}
const LOTE = 200;
const emLotes = <T>(itens: readonly T[]): T[][] => Array.from({ length: Math.ceil(itens.length / LOTE) }, (_, i) => itens.slice(i * LOTE, (i + 1) * LOTE));

/*
 * O evento leva a decisão e uma conferência, não a lista de créditos: um rodeio grande passaria do limite de tamanho da sincronização.
 * A nuvem refaz a conta com as próprias inscrições e só aceita se chegar ao mesmo resultado.
 */
export const conversaoEventoSchema = z.strictObject({
  modalidades: z.array(uuidV7Schema).min(1).max(200),
  /** Inscrições que ficaram de fora porque o dinheiro já voltou ao pagador. */
  excluidas: z.array(uuidV7Schema),
  /** Inscrições com parte do dinheiro devolvida: o crédito é o que restou pago. Ausente quando não há nenhuma, como nos eventos de um Hub anterior. */
  parciais: z.array(z.strictObject({ inscricao_id: uuidV7Schema, valor_centavos: z.number().int().positive().safe() })).optional(),
  audit_id: uuidV7Schema, pin_evidencia_id: uuidV7Schema, motivo: motivoCadastroSchema, conferencia: z.string().regex(/^[0-9a-f]{64}$/),
  totais: z.strictObject({ inscricoes: z.number().int().positive(), creditos: z.number().int().positive(), valor_centavos: z.number().int().positive().safe() }),
  convertido_em: utcTimestampSchema,
});
type Conversao = z.infer<typeof conversaoEventoSchema>;
type Assinatura = Escopo & { actor_id: string; device_id: string; client_mutation_id: string };
type Item = { inscricao_id: string; valor_centavos: number; titulares: { competidor_id: string; ordem: number }[] };

const resumir = (rotulo: string, dados: unknown) => createHash("sha256").update(JSON.stringify([rotulo, dados])).digest("hex");
const conferirItens = (itens: readonly Item[]) => resumir("creditos-chuva-itens-v1", itens.map(({ inscricao_id, valor_centavos, titulares }) => [inscricao_id, valor_centavos, titulares.length]));
const partesDe = ({ valor_centavos, titulares }: Item) => dividirEmPartesIguais(valor_centavos, titulares.length).flatMap((valor, indice) => {
  const titular = titulares[indice];
  return titular && valor > 0 ? [{ ...titular, valor_centavos: valor }] : [];
});

/** Identificador igual no Hub e na nuvem sem viajar no evento: sai da própria solicitação, da inscrição e do lugar na equipe. */
function idDerivado(quando: string, ...partes: string[]): string {
  const digest = createHash("sha256").update(JSON.stringify(partes)).digest();
  return v7({ msecs: Date.parse(quando), random: digest.subarray(0, 16), seq: digest.readUInt32BE(16) });
}

/** Só a decisão assinada diz que há campeão; o status da volta sozinho não basta. */
export async function temCampeao(tx: Transacao, volta: typeof voltas_baterias.$inferSelect, rodeioId: string): Promise<boolean> {
  if (volta.status !== "HOMOLOGADA") return false;
  if (volta.encerrado_por_acordo_racha === 1) return true;
  const evidencia = await obterHomologacao(tx, volta, rodeioId);
  if (!evidencia?.valor_novo_json) return false;
  try { return z.object({ campeao_inscricao_id: uuidV7Schema }).safeParse(JSON.parse(evidencia.valor_novo_json)).success; } catch { return false; }
}

/** Inscrições pagas de cada modalidade e o que cada integrante receberia. `doHub` traz o que o Hub apurou das devoluções quando a nuvem repete a conta: ela pode já saber de uma devolução mais nova. */
async function planejar(tx: Transacao, escopo: Escopo, doHub?: Pick<Conversao, "excluidas" | "parciais">) {
  const daEntidade = (tabela: typeof modalidades | typeof inscricoes | typeof premiacoes_homologadas) => and(eq(tabela.tenant_id, escopo.tenant_id), eq(tabela.rodeio_id, escopo.rodeio_id));
  const provas = await tx.select({ id: modalidades.id, nome: modalidades.nome }).from(modalidades).where(daEntidade(modalidades)).orderBy(asc(modalidades.nome), asc(modalidades.id));
  const pagas = await tx.select({ id: inscricoes.id, modalidade_id: inscricoes.modalidade_id, valor: inscricoes.valor_pago_centavos, devido: inscricoes.valor_devido_centavos }).from(inscricoes)
    .where(and(daEntidade(inscricoes), eq(inscricoes.status_pagamento, "PAGO"), gt(inscricoes.valor_pago_centavos, 0))).orderBy(asc(inscricoes.id));
  // O crédito é o que a entidade ainda tem da equipe: o que já voltou ao pagador não vira crédito, e devolver só o excedente não tira nada.
  const lancamentos = new Map<string, (typeof transacoes_financeiras.$inferSelect)[]>();
  for (const linha of await tx.select().from(transacoes_financeiras).where(and(eq(transacoes_financeiras.tenant_id, escopo.tenant_id), eq(transacoes_financeiras.rodeio_id, escopo.rodeio_id), inArray(transacoes_financeiras.tipo, ["INSCRICAO", "RECOMPRA"]))))
    if (linha.inscricao_id) lancamentos.set(linha.inscricao_id, [...lancamentos.get(linha.inscricao_id) ?? [], linha]);
  const devolvidas = new Set([...lancamentos].flatMap(([id, linhas]) => linhas.some(({ status, estornado_centavos }) => status === "ESTORNADO" || estornado_centavos > 0) ? [id] : []));
  const valores = new Map(pagas.map(({ id, valor }) => [id, valor]));
  if (doHub) {
    for (const id of doHub.excluidas) {
      if (!devolvidas.has(id)) throw new ErroCredito("O Hub excluiu da conversão uma inscrição sem estorno registrado.");
      valores.set(id, 0);
    }
    for (const { inscricao_id, valor_centavos } of doHub.parciais ?? []) {
      if (!devolvidas.has(inscricao_id) || valor_centavos >= (valores.get(inscricao_id) ?? 0)) throw new ErroCredito("O Hub reduziu o crédito de uma inscrição sem devolução correspondente.");
      valores.set(inscricao_id, valor_centavos);
    }
  } else for (const { id, valor, devido } of pagas) if (devolvidas.has(id)) valores.set(id, Math.min(valor, valorQueRestou(devido, lancamentos.get(id) ?? [])));
  const membros = await tx.select({ inscricao_id: inscricao_membros.inscricao_id, competidor_id: inscricao_membros.competidor_id, ordem: inscricao_membros.ordem_na_equipe }).from(inscricao_membros)
    .innerJoin(inscricoes, eq(inscricoes.id, inscricao_membros.inscricao_id)).where(daEntidade(inscricoes)).orderBy(asc(inscricao_membros.ordem_na_equipe));
  const equipes = new Map<string, Item["titulares"]>();
  for (const { inscricao_id, ...titular } of membros) equipes.set(inscricao_id, [...equipes.get(inscricao_id) ?? [], titular]);
  const premiadas = new Set((await tx.select({ id: premiacoes_homologadas.modalidade_id }).from(premiacoes_homologadas).where(daEntidade(premiacoes_homologadas))).map(({ id }) => id));
  const voltas = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.tenant_id, escopo.tenant_id), inArray(voltas_baterias.modalidade_id, provas.map(({ id }) => id))));

  const planos = [];
  for (const prova of provas) {
    const itens: Item[] = [];
    for (const { id, modalidade_id } of pagas) {
      const valor = valores.get(id) ?? 0;
      if (modalidade_id !== prova.id || valor === 0) continue;
      const titulares = equipes.get(id);
      if (!titulares?.length) throw new ErroCredito("Há inscrição paga sem integrantes. Corrija o cadastro antes de converter.");
      itens.push({ inscricao_id: id, valor_centavos: valor, titulares });
    }
    if (!itens.length) continue;
    const daProva = voltas.filter((volta) => volta.modalidade_id === prova.id);
    let concluida = premiadas.has(prova.id);
    for (const volta of daProva) concluida ||= await temCampeao(tx, volta, escopo.rodeio_id);
    const situacao: Situacao = concluida ? "CONCLUIDA" : daProva.some(({ status }) => status !== "PENDENTE") ? "EM_DISPUTA" : "NAO_INICIADA";
    planos.push({ ...prova, situacao, itens, impedimento: concluida ? "Já há campeão, acordo ou prêmio assinado nesta modalidade." : null });
  }
  const parciais = pagas.flatMap(({ id, valor }) => { const restou = valores.get(id) ?? 0; return restou > 0 && restou < valor ? [{ inscricao_id: id, valor_centavos: restou }] : []; });
  return { modalidades: planos, excluidas: pagas.flatMap(({ id }) => valores.get(id) === 0 ? [id] : []), parciais,
    versao: resumir("creditos-chuva-previa-v1", planos.map(({ id, situacao, itens }) => [id, situacao, conferirItens(itens)])) };
}

function totalizar(itens: readonly Item[]) {
  return { inscricoes: itens.length, creditos: itens.reduce((soma, item) => soma + partesDe(item).length, 0), valor_centavos: itens.reduce((soma, { valor_centavos }) => soma + valor_centavos, 0) };
}

/** Cancela o rodeio e transforma em crédito o que as equipes pagaram. O lançamento original fica como está; o crédito entra como um novo lançamento. */
export async function aplicarConversao(tx: Transacao, assinatura: Assinatura, conversao: Conversao, situacoes: readonly string[]): Promise<z.infer<typeof resultadoCreditosSchema>> {
  const { tenant_id, rodeio_id, actor_id, device_id, client_mutation_id } = assinatura, quando = conversao.convertido_em;
  const doRodeio = and(eq(rodeios.id, rodeio_id), eq(rodeios.tenant_id, tenant_id));
  const [rodeio] = await tx.select({ status: rodeios.status }).from(rodeios).where(doRodeio);
  if (!rodeio || !situacoes.includes(rodeio.status)) throw new ErroCredito("Este rodeio não está aberto para conversão em créditos.");
  const plano = await planejar(tx, assinatura, conversao);
  const escolhidas = plano.modalidades.filter(({ id }) => conversao.modalidades.includes(id));
  if (new Set(conversao.modalidades).size !== conversao.modalidades.length || escolhidas.length !== conversao.modalidades.length) throw new ErroCredito("Uma das modalidades escolhidas não tem inscrição paga para converter.");
  const impedida = escolhidas.find(({ impedimento }) => impedimento);
  if (impedida) throw new ErroCredito(`${impedida.nome}: ${impedida.impedimento}`);
  const itens = escolhidas.flatMap((modalidade) => modalidade.itens);
  if (conferirItens(itens) !== conversao.conferencia || !isDeepStrictEqual(totalizar(itens), conversao.totais)) throw new ErroCredito("As inscrições pagas divergem da conversão assinada.");

  // A autorização vem primeiro: o banco só aceita crédito de inscrição já convertida e com esta auditoria.
  await tx.insert(audit_logs).values({ id: conversao.audit_id, tenant_id, rodeio_id, entidade_alvo: "rodeios", registro_id: rodeio_id, acao: "CONVERTER_CREDITOS", usuario_id: actor_id, pin_verificado: 1, valor_anterior_json: JSON.stringify({ status: rodeio.status }),
    valor_novo_json: JSON.stringify({ status: "CANCELADO_CHUVA", modalidades: conversao.modalidades, excluidas: conversao.excluidas, ...conversao.parciais ? { parciais: conversao.parciais } : {}, conferencia: conversao.conferencia, ...conversao.totais }), motivo: conversao.motivo, device_id, created_at: quando });
  await tx.insert(homologacao_pin).values({ id: conversao.pin_evidencia_id, client_mutation_id, tenant_id, rodeio_id, usuario_id: actor_id, audit_log_id: conversao.audit_id, acao: "CONVERTER_CREDITOS", verificado_em: quando });
  for (const lote of emLotes(itens)) {
    await tx.update(inscricoes).set({ status_pagamento: "CONVERTIDO_CREDITO", updated_at: quando }).where(and(inArray(inscricoes.id, lote.map(({ inscricao_id }) => inscricao_id)), eq(inscricoes.tenant_id, tenant_id), eq(inscricoes.rodeio_id, rodeio_id)));
    await tx.insert(transacoes_financeiras).values(lote.map(({ inscricao_id, valor_centavos }) => ({ id: idDerivado(quando, client_mutation_id, inscricao_id, "transacao"), client_mutation_id: idDerivado(quando, client_mutation_id, inscricao_id, "mutacao"), tenant_id, rodeio_id, inscricao_id,
      tipo: "CREDITO_CHUVA", origem: "SECRETARIA", metodo: "CREDITO", valor_bruto_centavos: valor_centavos, valor_liquido_ctg_centavos: valor_centavos, status: "PAGO", operador_id: actor_id, created_at: quando })));
  }
  const creditos = itens.flatMap((item) => partesDe(item).map(({ competidor_id, ordem, valor_centavos }) => ({ id: idDerivado(quando, client_mutation_id, item.inscricao_id, `credito-${ordem}`), tenant_id, competidor_id, rodeio_origem_id: rodeio_id, valor_centavos, inscricao_origem_id: item.inscricao_id, created_at: quando })));
  for (const lote of emLotes(creditos)) await tx.insert(creditos_competidores).values(lote);
  await tx.update(rodeios).set({ status: "CANCELADO_CHUVA", updated_at: quando }).where(doRodeio);
  await liberarReservas(tx, assinatura);
  return resultadoCreditosSchema.parse({ rodeio_id, status: "CANCELADO_CHUVA", ...conversao.totais, convertido_em: quando });
}

/** Rodeio que não vai mais receber inscrição devolve à entidade os créditos que estavam reservados para ele. */
export async function liberarReservas(tx: Transacao, { tenant_id, rodeio_id }: Escopo): Promise<void> {
  await tx.update(creditos_competidores).set({ reservado_rodeio_id: null }).where(and(eq(creditos_competidores.tenant_id, tenant_id), eq(creditos_competidores.reservado_rodeio_id, rodeio_id), eq(creditos_competidores.utilizado, 0)));
}

export const plural = (quantidade: number, um: string, varios: string) => `${quantidade} ${quantidade === 1 ? um : varios}`;
/** Coisas que a conversão não resolve sozinha e que ficam mais difíceis depois dela. */
async function alertasDaConversao(tx: Transacao, escopo: Escopo, { excluidas, parciais }: { excluidas: readonly unknown[]; parciais: readonly unknown[] }): Promise<string[]> {
  const correndo = await tx.select({ id: voltas_baterias.id }).from(voltas_baterias).innerJoin(modalidades, eq(modalidades.id, voltas_baterias.modalidade_id))
    .where(and(eq(voltas_baterias.tenant_id, escopo.tenant_id), eq(modalidades.rodeio_id, escopo.rodeio_id), inArray(voltas_baterias.status, ["EM_ANDAMENTO", "PAUSADA"])));
  const turnos = await tx.select({ id: sessoes_caixa.id }).from(sessoes_caixa).where(and(eq(sessoes_caixa.tenant_id, escopo.tenant_id), eq(sessoes_caixa.rodeio_id, escopo.rodeio_id), isNull(sessoes_caixa.fechado_em)));
  const pendentes = (await listarPendentes(tx, escopo)).filter(({ inscricao }) => inscricao.status_pagamento !== "PAGO");
  return [
    ...correndo.length ? [`${plural(correndo.length, "volta em andamento", "voltas em andamento")}: armadas que ainda estão nos tablets não serão mais aceitas. Espere os aparelhos enviarem antes de converter.`] : [],
    ...pendentes.length ? [`${plural(pendentes.length, "pagamento online sem decisão", "pagamentos online sem decisão")}: essas equipes não recebem crédito. Inclua na prova ou marque para devolução antes de converter.`] : [],
    ...excluidas.length ? [`${plural(excluidas.length, "inscrição ficou", "inscrições ficaram")} de fora porque o pagamento já foi estornado.`] : [],
    ...parciais.length ? [`${plural(parciais.length, "inscrição recebe", "inscrições recebem")} crédito menor porque parte do pagamento já foi devolvida. O que restou é dividido por igual entre a equipe.`] : [],
    ...turnos.length ? [`${plural(turnos.length, "turno de caixa aberto", "turnos de caixa abertos")}: o fechamento continua disponível depois da conversão.`] : [],
  ];
}

export function registrarCreditos(api: FastifyInstance, banco: Banco, segredo: string, servico: Servico): void {
  const caminho = "/api/v1/rodeios/:id/converter-creditos-chuva";
  const paramsSchema = z.strictObject({ id: uuidV7Schema });
  const situacoes = servico === "HUB" ? ["EM_ANDAMENTO"] : ["INSCRICOES_ABERTAS", "EM_ANDAMENTO"];
  /** Com o rodeio no Hub, a nuvem pode estar atrasada em relação às inscrições do balcão. */
  async function exigirAutoridade(tx: Transacao, escopo: Escopo): Promise<void> {
    const [rodeio] = await tx.select({ status: rodeios.status, hub: hub_authorities.device_id }).from(rodeios).leftJoin(hub_authorities, eq(hub_authorities.rodeio_id, rodeios.id)).where(and(eq(rodeios.id, escopo.rodeio_id), eq(rodeios.tenant_id, escopo.tenant_id)));
    if (servico === "NUVEM" && rodeio?.hub) throw new ErroCredito("Este rodeio está sob controle do Hub da cancha. Faça a conversão por lá.");
    if (!rodeio || !situacoes.includes(rodeio.status)) throw new ErroCredito("Este rodeio não está aberto para conversão em créditos.");
  }

  api.get(caminho, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    const sessao = await exigirSessao(banco, request, PAPEIS_CREDITO, params.data.id);
    const escopo = { tenant_id: sessao.tenantId, rodeio_id: params.data.id };
    try {
      const previa = await banco.transaction(async (tx) => {
        await exigirAutoridade(tx, escopo);
        const { modalidades: planos, versao, ...devolucoes } = await planejar(tx, escopo);
        return previaCreditosSchema.parse({ rodeio_id: escopo.rodeio_id, versao, aviso: AVISO_CREDITOS, alertas: await alertasDaConversao(tx, escopo, devolucoes),
          modalidades: planos.map(({ id, nome, situacao, impedimento, itens }) => ({ modalidade_id: id, nome, situacao, impedimento, ...totalizar(itens) })) });
      });
      return reply.header("cache-control", "no-store").send(previa);
    } catch (erro) {
      if (erro instanceof ErroCredito) return reply.code(409).send({ erro: erro.message });
      throw erro;
    }
  });

  api.post(caminho, { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    const corpo = converterCreditosSchema.safeParse(request.body);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    if (!corpo.success) {
      if (!z.object({ pin: pinSchema }).safeParse(request.body).success) return reply.code(403).send({ erro: "Informe um PIN válido para converter as inscrições." });
      return reply.code(422).send({ erro: "Confira o motivo e a decisão de cada modalidade." });
    }
    const sessao = await exigirSessao(banco, request, PAPEIS_CREDITO, params.data.id);
    const { pin, ...entrada } = corpo.data;
    const escopo = { tenant_id: sessao.tenantId, rodeio_id: params.data.id };
    const hash = createHash("sha256").update(JSON.stringify(["converter-creditos-chuva", params.data.id, sessao.actorId, entrada, resumoDoPin(segredo, pin)])).digest("hex");
    try {
      const pinValido = await conferirPin(banco, sessao, pin, PAPEIS_CREDITO);
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, entrada.client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          return { status: 200, dados: resultadoCreditosSchema.parse(JSON.parse(recibo.result_json)), replay: true } as const;
        }
        if (!await pinValido(tx)) return { status: 403, erro: "PIN inválido ou perfil sem autorização." } as const;
        await exigirAutoridade(tx, escopo);
        const plano = await planejar(tx, escopo);
        if (plano.versao !== entrada.versao_previa) return { status: 409, erro: "A prévia mudou; confira novamente antes de assinar." } as const;
        const decisoes = new Map(entrada.modalidades.map(({ modalidade_id, converter }) => [modalidade_id, converter]));
        if (decisoes.size !== plano.modalidades.length || plano.modalidades.some(({ id }) => !decisoes.has(id))) return { status: 409, erro: "Informe a decisão de todas as modalidades com inscrição paga, e só delas." } as const;
        const escolhidas = plano.modalidades.filter(({ id }) => decisoes.get(id));
        const itens = escolhidas.flatMap((modalidade) => modalidade.itens);
        if (!itens.length) return { status: 409, erro: "Escolha pelo menos uma modalidade para converter." } as const;
        const evento = conversaoEventoSchema.parse({ modalidades: escolhidas.map(({ id }) => id), excluidas: plano.excluidas, ...plano.parciais.length ? { parciais: plano.parciais } : {}, audit_id: v7(), pin_evidencia_id: v7(), motivo: entrada.motivo, conferencia: conferirItens(itens), totais: totalizar(itens), convertido_em: new Date().toISOString() });
        const dados = await aplicarConversao(tx, { ...escopo, actor_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id }, evento, situacoes);
        if (servico === "HUB") await tx.insert(local_event_store).values({ ...escopo, cancha_id: null, actor_user_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id, event_type: "CREDITOS_CHUVA_CONVERTIDOS_PIN", payload_json: JSON.stringify(evento), occurred_at: evento.convertido_em });
        await tx.insert(mutation_receipts).values({ client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: evento.convertido_em });
        return { status: 200, dados, replay: false } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
      if (!resultado.replay) { api.salas.to(`rodeio:${params.data.id}`).emit("rodeio:situacao", { rodeio_id: params.data.id, status: resultado.dados.status }); await api.midia.avisarRodeio(params.data.id); }
      return reply.header("cache-control", "no-store").send(resultado.dados);
    } catch (erro) {
      if (erro instanceof ErroCredito) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: erro.message });
      throw erro;
    }
  });

  /** Créditos que nasceram deste rodeio, para a entidade avisar cada competidor. */
  api.get("/api/v1/rodeios/:id/creditos", async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    const sessao = await exigirSessao(banco, request, PAPEIS_CREDITO, params.data.id);
    const linhas = await banco.select({ credito: creditos_competidores, competidor: competidores.nome, codigo: inscricoes.codigo_formacao }).from(creditos_competidores)
      .innerJoin(competidores, eq(competidores.id, creditos_competidores.competidor_id)).leftJoin(inscricoes, eq(inscricoes.id, creditos_competidores.inscricao_origem_id))
      .where(and(eq(creditos_competidores.tenant_id, sessao.tenantId), eq(creditos_competidores.rodeio_origem_id, params.data.id))).orderBy(asc(competidores.nome), asc(creditos_competidores.created_at), asc(creditos_competidores.id));
    return reply.header("cache-control", "no-store").send({ creditos: linhas.map(({ credito, competidor, codigo }) => creditoListadoSchema.parse({
      id: credito.id, competidor, codigo_formacao: codigo, valor_centavos: credito.valor_centavos, situacao: credito.utilizado === 1 ? "UTILIZADO" : credito.reservado_rodeio_id ? "RESERVADO" : "DISPONIVEL", saldo_de_outro_credito: credito.credito_origem_id !== null, criado_em: credito.created_at })) });
  });
}
