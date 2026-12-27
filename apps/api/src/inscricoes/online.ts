import { and, asc, eq, inArray, or } from "drizzle-orm";
import { z } from "zod";
import { acaoOnlineSchema, centavosSchema, metodoBalcaoSchema, metodoOnlineSchema, motivoCadastroSchema, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { AcaoOnline, PendenciaOnline, roleSchema } from "@gestao-campeira/contracts";
import { situacaoDoPagamento } from "@gestao-campeira/engines";
import { audit_logs, categorias, competidores, inscricao_membros, inscricoes, modalidades, ordem_chamada, rodeios, transacoes_financeiras } from "@gestao-campeira/db";
import { encaixarNaFila, encaixeSchema, encontrarLugar, exigirTurno, exigirPrazoDeInscricao, integrantesDe } from "./balcao.js";
import type { EscopoBalcao } from "./balcao.js";
import { ErroInscricao, exigirModalidadeAberta } from "./equipe.js";
import type { Transacao } from "./equipe.js";

/*
 * Com o rodeio em andamento, o dinheiro continua chegando pela nuvem, mas a prova já está correndo no Hub. Nenhum pagamento põe equipe na fila sozinho
 * e nenhum estorno tira: alguém decide, com motivo, e a decisão fica na auditoria. Devolver o dinheiro é feito no provedor; aqui fica registrado que é devido.
 */
type Escopo = Pick<EscopoBalcao, "tenant_id" | "rodeio_id">;
type Inscricao = typeof inscricoes.$inferSelect;
type Lancamento = typeof transacoes_financeiras.$inferSelect;
type Papel = z.infer<typeof roleSchema>;
type Regra = { papeis: readonly Papel[]; exige: readonly string[]; resultado: "PAGO" | "CANCELADO" | "ESTORNADO"; auditoria: string };
/** Quem pagou em partes chega aqui com a inscrição em aberto ou paga em parte, conforme o que entrou antes do rodeio. */
const EM_ABERTO = ["PENDENTE", "PARCIAL"], NA_PROVA = ["PAGO"];
export const REGRAS_ONLINE: Readonly<Record<AcaoOnline, Regra>> = {
  INCLUIR: { papeis: ["SECRETARIA"], exige: EM_ABERTO, resultado: "PAGO", auditoria: "PAGAMENTO_ONLINE_INCLUIDO" },
  COMPLETAR: { papeis: ["SECRETARIA"], exige: EM_ABERTO, resultado: "PAGO", auditoria: "PAGAMENTO_ONLINE_COMPLETADO" },
  DEVOLVER: { papeis: ["SECRETARIA"], exige: EM_ABERTO, resultado: "CANCELADO", auditoria: "PAGAMENTO_ONLINE_A_DEVOLVER" },
  RETIRAR: { papeis: ["DIRETOR_CAMPEIRO", "PATRAO"], exige: NA_PROVA, resultado: "ESTORNADO", auditoria: "ESTORNO_EQUIPE_RETIRADA" },
  MANTER: { papeis: ["DIRETOR_CAMPEIRO", "PATRAO"], exige: NA_PROVA, resultado: "PAGO", auditoria: "ESTORNO_EQUIPE_MANTIDA" },
};
const comandoSchema = z.strictObject({
  acao: acaoOnlineSchema, inscricao_id: uuidV7Schema, transacao_id: uuidV7Schema, motivo: motivoCadastroSchema, audit_id: uuidV7Schema,
  ordem_id: uuidV7Schema, descanso_reduzido_audit_id: uuidV7Schema.nullable(), registrado_em: utcTimestampSchema,
  // Os dois campos abaixo faltam nos eventos gravados antes do pagamento em partes.
  /** Diferença recebida no caixa para inteirar a inscrição. */
  completar: z.strictObject({ sessao_caixa_id: uuidV7Schema, metodo: metodoBalcaoSchema, transacao_id: uuidV7Schema, transacao_mutation_id: uuidV7Schema, valor_centavos: centavosSchema }).nullable().default(null),
  /** Partes já estornadas quando a comissão manteve a equipe: um estorno posterior volta a pedir decisão. */
  estornadas: z.array(uuidV7Schema).default([]),
});
export type ComandoOnline = z.infer<typeof comandoSchema>;
const derivadosSchema = z.strictObject({ status_pagamento: z.string(), encaixe: encaixeSchema.nullable() });
export type DerivadosOnline = z.infer<typeof derivadosSchema>;
export const eventoOnlineSchema = z.strictObject({ comando: comandoSchema, derivados: derivadosSchema });

const naOrdem = async (tx: Transacao, inscricaoId: string) => (await tx.select({ id: ordem_chamada.id }).from(ordem_chamada).where(eq(ordem_chamada.inscricao_id, inscricaoId)).limit(1)).length > 0;
const SEM_RETIRADA = "A equipe já está na ordem de chamada e não pode ser retirada da prova.";

/** Mesma janela do balcão: antes do sorteio ou na primeira volta com porteira aberta. Integrantes e idade já foram conferidos na compra. */
async function planejarEntrada(tx: Transacao, escopo: Escopo, inscricao: Inscricao) {
  const { modalidade } = await exigirModalidadeAberta(tx, { ...escopo, modalidade_id: inscricao.modalidade_id, categoria_id: inscricao.categoria_id });
  const volta = await exigirPrazoDeInscricao(tx, modalidade);
  const integrantes = await integrantesDe(tx, inscricao.id);
  return { modalidade, integrantes, lugar: volta ? await encontrarLugar(tx, volta, modalidade, integrantes) : null };
}

/** Partes cujo estorno a comissão já decidiu ignorar. */
export async function estornosMantidos(tx: Transacao, escopo: Escopo): Promise<Set<string>> {
  const linhas = await tx.select({ valor: audit_logs.valor_novo_json }).from(audit_logs).where(and(eq(audit_logs.tenant_id, escopo.tenant_id), eq(audit_logs.rodeio_id, escopo.rodeio_id), eq(audit_logs.acao, REGRAS_ONLINE.MANTER.auditoria)));
  const decisao = z.object({ transacao_id: z.string(), estornadas: z.array(z.string()).default([]) });
  return new Set(linhas.flatMap(({ valor }) => { const { transacao_id, estornadas } = decisao.parse(JSON.parse(valor ?? "{}")); return [transacao_id, ...estornadas]; }));
}

/** O que falta alguém decidir: dinheiro de quem ficou fora da prova, ou equipe na prova com o dinheiro devolvido. Uma linha por inscrição, mesmo paga em partes. */
export async function listarPendentes(tx: Transacao, escopo: Escopo, filtro: { modalidade_id?: string; inscricao_id?: string } = {}) {
  const comEstorno = tx.select({ id: transacoes_financeiras.inscricao_id }).from(transacoes_financeiras).where(and(eq(transacoes_financeiras.rodeio_id, escopo.rodeio_id), eq(transacoes_financeiras.origem, "ONLINE"), eq(transacoes_financeiras.status, "ESTORNADO")));
  const linhas = await tx.select({ inscricao: inscricoes, transacao: transacoes_financeiras }).from(transacoes_financeiras).innerJoin(inscricoes, eq(inscricoes.id, transacoes_financeiras.inscricao_id))
    .where(and(eq(transacoes_financeiras.tenant_id, escopo.tenant_id), eq(transacoes_financeiras.rodeio_id, escopo.rodeio_id), eq(transacoes_financeiras.tipo, "INSCRICAO"), or(inArray(inscricoes.status_pagamento, EM_ABERTO), and(inArray(inscricoes.status_pagamento, NA_PROVA), inArray(inscricoes.id, comEstorno))),
      filtro.modalidade_id ? eq(inscricoes.modalidade_id, filtro.modalidade_id) : undefined, filtro.inscricao_id ? eq(inscricoes.id, filtro.inscricao_id) : undefined)).orderBy(asc(inscricoes.codigo_formacao), asc(transacoes_financeiras.parcela_numero));
  const mantidos = await estornosMantidos(tx, escopo), porInscricao = new Map<string, { inscricao: Inscricao; lancamentos: Lancamento[] }>();
  for (const { inscricao, transacao } of linhas) {
    const grupo = porInscricao.get(inscricao.id) ?? { inscricao, lancamentos: [] };
    grupo.lancamentos.push(transacao);
    porInscricao.set(inscricao.id, grupo);
  }
  return [...porInscricao.values()].flatMap(({ inscricao, lancamentos }) => {
    const pagamento = situacaoDoPagamento(inscricao.valor_devido_centavos, lancamentos), online = lancamentos.filter(({ origem }) => origem === "ONLINE");
    const estorno = inscricao.status_pagamento === "PAGO", motivo = online.filter(({ status }) => status === (estorno ? "ESTORNADO" : "PAGO"));
    // Se a diferença já foi coberta de outro jeito, o estorno de uma parte não deixa nada para decidir.
    const transacao = estorno ? motivo.find(({ id }) => pagamento.faltaCentavos > 0 && !mantidos.has(id)) : motivo[0];
    return transacao ? [{ inscricao, transacao, pagamento, partes: motivo }] : [];
  });
}

export async function detalharPendentes(tx: Transacao, escopo: Escopo): Promise<PendenciaOnline[]> {
  const pendentes = await listarPendentes(tx, escopo);
  const detalhes: PendenciaOnline[] = [];
  for (const { inscricao, transacao, pagamento, partes } of pendentes) {
    const [prova] = await tx.select({ modalidade: modalidades.nome, categoria: categorias.nome }).from(modalidades).leftJoin(categorias, inscricao.categoria_id ? eq(categorias.id, inscricao.categoria_id) : undefined).where(eq(modalidades.id, inscricao.modalidade_id));
    const equipe = await tx.select({ id: competidores.id, nome: competidores.nome }).from(inscricao_membros).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id)).where(eq(inscricao_membros.inscricao_id, inscricao.id)).orderBy(asc(inscricao_membros.ordem_na_equipe));
    if (!prova) throw new Error("Inscrição sem modalidade.");
    const base = { inscricao_id: inscricao.id, transacao_id: transacao.id, codigo_formacao: inscricao.codigo_formacao, modalidade_id: inscricao.modalidade_id, modalidade: prova.modalidade, categoria: inscricao.categoria_id ? prova.categoria : null, integrantes: equipe.map(({ nome }) => nome),
      valor_inscricao_centavos: inscricao.valor_devido_centavos, valor_pago_centavos: partes.reduce((soma, { valor_bruto_centavos }) => soma + valor_bruto_centavos, 0),
      falta_centavos: pagamento.faltaCentavos, partes: { pagas: pagamento.pagas, total: pagamento.total }, metodo: metodoOnlineSchema.parse(transacao.metodo), outras_inscricoes: await outrasDaEquipe(tx, inscricao, equipe.map(({ id }) => id)) };
    if (inscricao.status_pagamento === "PAGO") {
      const presa = await naOrdem(tx, inscricao.id);
      detalhes.push({ ...base, situacao: "ESTORNO", acoes: presa ? ["MANTER"] : ["RETIRAR", "MANTER"], impedimento: presa ? SEM_RETIRADA : null, encaixe: null });
      continue;
    }
    const incompleta = pagamento.faltaCentavos > 0, situacao = incompleta ? "PAGAMENTO_EM_PARTE" as const : "PAGAMENTO_TARDIO" as const;
    try {
      const { lugar } = await planejarEntrada(tx, escopo, inscricao);
      detalhes.push({ ...base, situacao, acoes: [incompleta ? "COMPLETAR" : "INCLUIR", "DEVOLVER"], impedimento: null,
        encaixe: lugar ? { numero_volta: lugar.volta.numero_volta, posicao: lugar.posicao, equipes_na_frente: lugar.equipes_na_frente, descanso_reduzido: lugar.descanso_reduzido } : null });
    } catch (erro) {
      if (!(erro instanceof ErroInscricao)) throw erro;
      detalhes.push({ ...base, situacao, acoes: ["DEVOLVER"], impedimento: erro.message, encaixe: null });
    }
  }
  return detalhes;
}

/** Inscrições pagas da mesma equipe na mesma prova. Repetir a equipe é permitido; a secretaria só precisa saber antes de decidir. */
async function outrasDaEquipe(tx: Transacao, inscricao: Inscricao, integrantes: readonly string[]): Promise<string[]> {
  const linhas = await tx.select({ id: inscricoes.id, codigo: inscricoes.codigo_formacao, competidor: inscricao_membros.competidor_id }).from(inscricoes).innerJoin(inscricao_membros, eq(inscricao_membros.inscricao_id, inscricoes.id))
    .where(and(eq(inscricoes.modalidade_id, inscricao.modalidade_id), eq(inscricoes.tenant_id, inscricao.tenant_id), eq(inscricoes.status_pagamento, "PAGO"), eq(inscricoes.is_recompra, 0))).orderBy(asc(inscricoes.codigo_formacao));
  const equipes = new Map<string, { codigo: string; pessoas: Set<string> }>();
  for (const { id, codigo, competidor } of linhas) {
    if (id === inscricao.id) continue;
    const equipe = equipes.get(id) ?? { codigo, pessoas: new Set<string>() };
    equipe.pessoas.add(competidor);
    equipes.set(id, equipe);
  }
  return [...equipes.values()].filter(({ pessoas }) => pessoas.size === integrantes.length && integrantes.every((id) => pessoas.has(id))).map(({ codigo }) => codigo);
}

/** Única regra de gravação: o Hub decide com ela e a nuvem repete ao espelhar. A nuvem não confere o status do lançamento, que lá pode já ter mudado de novo. */
export async function aplicarDecisaoOnline(tx: Transacao, escopo: Omit<EscopoBalcao, "client_mutation_id">, comando: ComandoOnline): Promise<DerivadosOnline> {
  const { tenant_id, rodeio_id } = escopo, quando = comando.registrado_em, regra = REGRAS_ONLINE[comando.acao];
  const [linha] = await tx.select({ inscricao: inscricoes, transacao: transacoes_financeiras, rodeio: rodeios.status }).from(inscricoes)
    .innerJoin(transacoes_financeiras, and(eq(transacoes_financeiras.inscricao_id, inscricoes.id), eq(transacoes_financeiras.id, comando.transacao_id))).innerJoin(rodeios, eq(rodeios.id, inscricoes.rodeio_id))
    .where(and(eq(inscricoes.id, comando.inscricao_id), eq(inscricoes.tenant_id, tenant_id), eq(inscricoes.rodeio_id, rodeio_id)));
  if (!linha || linha.transacao.origem !== "ONLINE" || linha.transacao.tipo !== "INSCRICAO") throw new ErroInscricao(404, "Pagamento online não encontrado.");
  if (linha.rodeio !== "EM_ANDAMENTO") throw new ErroInscricao(409, "O rodeio precisa estar em andamento.");
  const { inscricao } = linha;
  if (!regra.exige.includes(inscricao.status_pagamento)) throw new ErroInscricao(409, "Esta inscrição já foi decidida ou não está mais nessa situação.");
  if (comando.acao === "RETIRAR" && await naOrdem(tx, inscricao.id)) throw new ErroInscricao(409, SEM_RETIRADA);

  let encaixe: DerivadosOnline["encaixe"] = null;
  if ((comando.acao === "COMPLETAR") !== (comando.completar !== null)) throw new ErroInscricao(422, "O recebimento da diferença não combina com a decisão.");
  if (comando.completar) {
    const { sessao_caixa_id, metodo, transacao_id, transacao_mutation_id, valor_centavos } = comando.completar;
    if (valor_centavos <= 0 || valor_centavos >= inscricao.valor_devido_centavos) throw new ErroInscricao(409, "A diferença não combina com o preço da inscrição.");
    const caixa = await exigirTurno(tx, escopo, sessao_caixa_id);
    await tx.insert(transacoes_financeiras).values({ id: transacao_id, client_mutation_id: transacao_mutation_id, tenant_id, rodeio_id, inscricao_id: inscricao.id, sessao_caixa_id: caixa.id, tipo: "INSCRICAO", origem: "SECRETARIA",
      metodo, valor_bruto_centavos: valor_centavos, valor_liquido_ctg_centavos: valor_centavos, status: "PAGO", operador_id: escopo.actor_id, created_at: quando });
  }
  if (comando.acao === "INCLUIR" || comando.acao === "COMPLETAR") {
    const { modalidade, integrantes, lugar } = await planejarEntrada(tx, escopo, inscricao);
    if (lugar) encaixe = await encaixarNaFila(tx, escopo, modalidade, lugar, { inscricao_id: inscricao.id, competidor_id: integrantes[0]?.competidor_id ?? null, ordem_id: comando.ordem_id, descanso_reduzido_audit_id: comando.descanso_reduzido_audit_id, quando });
  }
  if (regra.resultado !== inscricao.status_pagamento) {
    await tx.update(inscricoes).set({ status_pagamento: regra.resultado, valor_pago_centavos: regra.resultado === "PAGO" ? inscricao.valor_devido_centavos : 0, updated_at: quando }).where(eq(inscricoes.id, inscricao.id));
  }
  const derivados = { status_pagamento: regra.resultado, encaixe };
  await tx.insert(audit_logs).values({ id: comando.audit_id, tenant_id, rodeio_id, usuario_id: escopo.actor_id, device_id: escopo.device_id, created_at: quando, entidade_alvo: "inscricoes", registro_id: inscricao.id, acao: regra.auditoria,
    valor_anterior_json: JSON.stringify({ status_pagamento: inscricao.status_pagamento }), valor_novo_json: JSON.stringify({ ...derivados, transacao_id: comando.transacao_id, ...(comando.completar ? { completado_centavos: comando.completar.valor_centavos } : {}), ...(comando.estornadas.length ? { estornadas: comando.estornadas } : {}) }), motivo: comando.motivo });
  return derivados;
}
