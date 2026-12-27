import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, inArray, isNull, max, notInArray, or } from "drizzle-orm";
import { createSelectSchema } from "drizzle-zod";
import { v7 } from "uuid";
import { z } from "zod";
import { campoCadastroSchema, centavosSchema, decisaoCadastroSchema, metodoBalcaoSchema, tiroDeLacoConfigSchema, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { insertIntoLiveQueue, TiroDeLacoEngine } from "@gestao-campeira/engines";
import { audit_logs, competidores, creditos_competidores, hub_substituicoes, inscricao_membros, inscricoes, ordem_chamada, pre_inscricoes_fila, rodeios, sessoes_caixa, transacoes_financeiras, voltas_baterias } from "@gestao-campeira/db";
import { membroDoCadastro } from "./cadastro-balcao.js";
import { gravarCavalosVinculados } from "./cavalo.js";
import { conferirEquipe, ErroInscricao, exigirModalidadeAberta, proximoCodigo } from "./equipe.js";
import type { Categoria, Modalidade, Transacao } from "./equipe.js";

export type EscopoBalcao = { tenant_id: string; rodeio_id: string; actor_id: string; device_id: string; client_mutation_id: string };
const comandoSchema = z.strictObject({
  inscricao_id: uuidV7Schema, modalidade_id: uuidV7Schema, categoria_id: uuidV7Schema.nullable(), prefila_id: uuidV7Schema.nullable(),
  // Preenchida só na recompra: a primeira inscrição da equipe, mesmo quando quem volta à prova já é uma recompra.
  inscricao_origem_id: uuidV7Schema.nullable(),
  integrantes: z.array(z.strictObject({ id: uuidV7Schema, competidor_id: uuidV7Schema, nome_cavalo_opcional: z.string().nullable(), chave_cavalo_compartilhado: z.string().nullable() })).min(1).max(10),
  // Nulo quando o crédito cobre o valor inteiro. Os campos de crédito são opcionais para o Hub conseguir enviar inscrições gravadas antes de eles existirem.
  sessao_caixa_id: uuidV7Schema, metodo: metodoBalcaoSchema.nullable(), transacao_id: uuidV7Schema, transacao_mutation_id: uuidV7Schema, ordem_id: uuidV7Schema,
  // Existe quando a secretaria aceitou o descanso reduzido. Só é usado se nenhuma posição respeitar o intervalo.
  descanso_reduzido_audit_id: uuidV7Schema.nullable(), registrado_em: utcTimestampSchema,
  credito: z.strictObject({ ids: z.array(uuidV7Schema).min(1).max(50).refine((ids) => new Set(ids).size === ids.length), saldo_id: uuidV7Schema, transacao_id: uuidV7Schema, transacao_mutation_id: uuidV7Schema }).nullable().default(null),
  /** Quem já estava inscrito e passa a dividir o cavalo com um integrante desta equipe. */
  cavalos_vinculados: z.array(z.strictObject({ membro_id: uuidV7Schema, chave: z.string().min(1), audit_id: uuidV7Schema })).max(500).default([]),
});
export const encaixeSchema = z.strictObject({ volta_id: uuidV7Schema, cancha_id: uuidV7Schema, posicao: z.number().int().positive(), descanso_reduzido: z.boolean() });
const derivadosSchema = z.strictObject({ codigo_formacao: z.string(), valor_centavos: centavosSchema, encaixe: encaixeSchema.nullable(),
  credito: z.strictObject({ usado_centavos: z.number().int().positive().safe(), saldo_centavos: centavosSchema }).nullable().default(null) });
const cadastroSchema = z.strictObject({
  competidor: createSelectSchema(competidores).strict(),
  conferencia: z.strictObject({ audit_id: uuidV7Schema, decisao: decisaoCadastroSchema, campos: z.array(campoCadastroSchema).min(1) }).nullable(),
});
export type ComandoBalcao = z.infer<typeof comandoSchema>;
export type DerivadosBalcao = z.infer<typeof derivadosSchema>;
export type CadastroEvento = z.infer<typeof cadastroSchema>;
/** O Hub envia o que decidiu e o que calculou. A nuvem recalcula com a mesma regra e só aceita se der igual. */
export const eventoBalcaoSchema = z.strictObject({ comando: comandoSchema, derivados: derivadosSchema, cadastros: z.array(cadastroSchema).min(1).max(10) });

export function tipoEventoBalcao(comando: Pick<ComandoBalcao, "inscricao_origem_id" | "prefila_id">): "RECOMPRA_CRIADA" | "PRE_FILA_RESGATADA" | "INSCRICAO_PRESENCIAL_CRIADA" {
  if (comando.inscricao_origem_id) return "RECOMPRA_CRIADA";
  return comando.prefila_id ? "PRE_FILA_RESGATADA" : "INSCRICAO_PRESENCIAL_CRIADA";
}

type Escopo = Pick<EscopoBalcao, "tenant_id" | "rodeio_id">;
type Inscricao = typeof inscricoes.$inferSelect;
type Volta = typeof voltas_baterias.$inferSelect;
type Integrante = Pick<ComandoBalcao["integrantes"][number], "competidor_id" | "nome_cavalo_opcional" | "chave_cavalo_compartilhado">;
type Pedido = Pick<ComandoBalcao, "modalidade_id" | "categoria_id" | "prefila_id" | "inscricao_origem_id"> & { integrantes: readonly Integrante[]; cavalos_vinculados?: readonly { membro_id: string; chave: string }[]; quando: string };
const statusFilaSchema = z.enum(["AGUARDANDO", "NA_BRETE", "CONCLUIDO", "PULADO"]);

export const integrantesDe = (tx: Transacao, inscricaoId: string) => tx.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricaoId)).orderBy(asc(inscricao_membros.ordem_na_equipe));
const essencial = ({ competidor_id, nome_cavalo_opcional, chave_cavalo_compartilhado }: Integrante): Integrante => ({ competidor_id, nome_cavalo_opcional, chave_cavalo_compartilhado });

/** Recompra é a segunda chance dentro da volta em que a equipe caiu, até a volta de corte e o limite da modalidade. */
async function exigirRecompra(tx: Transacao, escopo: Escopo, modalidade: Modalidade, volta: Volta | undefined, pedido: Pedido & { inscricao_origem_id: string }): Promise<Inscricao> {
  const equipe = await tx.select().from(inscricoes).where(and(eq(inscricoes.tenant_id, escopo.tenant_id), eq(inscricoes.rodeio_id, escopo.rodeio_id), eq(inscricoes.modalidade_id, modalidade.id),
    or(eq(inscricoes.id, pedido.inscricao_origem_id), eq(inscricoes.inscricao_origem_id, pedido.inscricao_origem_id)), notInArray(inscricoes.status_pagamento, ["CANCELADO", "ESTORNADO", "CONVERTIDO_CREDITO"])));
  const raiz = equipe.find(({ id }) => id === pedido.inscricao_origem_id);
  if (!raiz || raiz.is_recompra === 1 || raiz.status_pagamento !== "PAGO" || raiz.categoria_id !== pedido.categoria_id) throw new ErroInscricao(409, "A inscrição original não permite recompra.");
  let engine: TiroDeLacoEngine | undefined;
  try { engine = new TiroDeLacoEngine(tiroDeLacoConfigSchema.parse(JSON.parse(modalidade.config_regras_json))); } catch { /* Outro motor esportivo, sem recompra. */ }
  if (!engine || modalidade.modo_avaliacao !== "ELIMINACAO_DIRETA" || modalidade.permite_recompra !== 1 || modalidade.valor_recompra_centavos === null) throw new ErroInscricao(409, "Esta modalidade não permite recompra.");
  if (equipe.some(({ eliminado }) => eliminado !== 1)) throw new ErroInscricao(409, "A equipe ainda está na prova. A recompra só vale depois da eliminação.");
  if (equipe.length - 1 >= modalidade.max_recompras) throw new ErroInscricao(409, "A equipe já usou todas as recompras permitidas.");
  const [caiuNestaVolta] = volta ? await tx.select({ id: ordem_chamada.id }).from(ordem_chamada).where(and(eq(ordem_chamada.volta_id, volta.id), inArray(ordem_chamada.inscricao_id, equipe.map(({ id }) => id)))).limit(1) : [];
  if (!volta || volta.fase !== "CLASSIFICATORIA" || !caiuNestaVolta) throw new ErroInscricao(409, "A recompra só vale durante a volta em que a equipe foi eliminada.");
  if (!engine.permiteRecompra({ eliminada: true, porteiraFechada: modalidade.porteira_fechada_em !== null, habilitada: true, numeroVolta: volta.numero_volta, recompras: equipe.length - 1, maxRecompras: modalidade.max_recompras })) {
    throw new ErroInscricao(409, "O prazo de recompra desta modalidade terminou.");
  }
  if (!isDeepStrictEqual((await integrantesDe(tx, raiz.id)).map(essencial), pedido.integrantes.map(essencial))) throw new ErroInscricao(409, "A recompra deve manter a equipe da inscrição original.");
  return raiz;
}

const voltasDe = (tx: Transacao, modalidade: Modalidade) => tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, modalidade.id), eq(voltas_baterias.tenant_id, modalidade.tenant_id)));

/** Equipe nova entra antes do sorteio ou, com porteira aberta, durante a primeira volta. Devolve a volta que está correndo, se houver. */
export async function exigirPrazoDeInscricao(tx: Transacao, modalidade: Modalidade): Promise<Volta | undefined> {
  const voltas = await voltasDe(tx, modalidade);
  const [volta] = voltas;
  if (!volta) return undefined;
  if (voltas.length > 1 || volta.status !== "EM_ANDAMENTO" || volta.numero_volta !== 1) throw new ErroInscricao(409, "A primeira volta já terminou. A modalidade não recebe novas inscrições.");
  if (modalidade.permite_inscricao_porteira_aberta !== 1) throw new ErroInscricao(409, "A modalidade não permite inscrição com a prova em andamento.");
  return volta;
}

/** Lugar na fila ao vivo. Sem posição que respeite o descanso, sugere o fim da fila e avisa. `vinculados` são cavalos que passam a ser divididos com esta equipe. */
export async function encontrarLugar(tx: Transacao, volta: Volta, modalidade: Modalidade, integrantes: readonly Integrante[], vinculados: readonly { membro_id: string; chave: string }[] = []) {
  const chaves = new Map(vinculados.map(({ membro_id, chave }) => [membro_id, chave]));
  const ordem = await tx.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, volta.id)).orderBy(asc(ordem_chamada.posicao));
  const membros = ordem.length ? await tx.select().from(inscricao_membros).where(inArray(inscricao_membros.inscricao_id, ordem.map((item) => item.inscricao_id))) : [];
  const fila = ordem.map((item) => ({ entrada: { id: item.inscricao_id, membros: membros.filter((m) => m.inscricao_id === item.inscricao_id).map((m) => ({ ...m, chave_cavalo_compartilhado: chaves.get(m.id) ?? m.chave_cavalo_compartilhado })) }, status: statusFilaSchema.parse(item.status), chamado_em: item.chamado_em }));
  const lugar = insertIntoLiveQueue(fila, { id: v7(), membros: integrantes.map((m) => ({ ...m, inscricao_id: volta.id })) }, modalidade.intervalo_minimo_descanso);
  const indice = lugar ? lugar.posicao - 1 : ordem.length;
  return { volta, seguintes: ordem.slice(indice), posicao: ordem[indice]?.posicao ?? ((ordem.at(-1)?.posicao ?? 0) + 1), descanso_reduzido: !lugar,
    equipes_na_frente: ordem.slice(0, indice).filter(({ status }) => status === "AGUARDANDO" || status === "NA_BRETE").length };
}

type Encaixe = { inscricao_id: string; competidor_id: string | null; ordem_id: string; descanso_reduzido_audit_id: string | null; quando: string };

/** Põe a equipe no lugar encontrado, empurrando quem vem depois. Descanso abaixo do configurado só entra com aceite, que fica na auditoria. */
export async function encaixarNaFila(tx: Transacao, escopo: Omit<EscopoBalcao, "client_mutation_id">, modalidade: Modalidade, lugar: Awaited<ReturnType<typeof encontrarLugar>>, encaixe: Encaixe): Promise<z.infer<typeof encaixeSchema>> {
  const { volta, posicao, descanso_reduzido } = lugar;
  if (descanso_reduzido) {
    if (!encaixe.descanso_reduzido_audit_id) throw new ErroInscricao(409, "Não há posição que respeite o descanso configurado.");
    await tx.insert(audit_logs).values({ id: encaixe.descanso_reduzido_audit_id, tenant_id: escopo.tenant_id, rodeio_id: escopo.rodeio_id, usuario_id: escopo.actor_id, device_id: escopo.device_id, created_at: encaixe.quando,
      entidade_alvo: "inscricoes", registro_id: encaixe.inscricao_id, acao: "ENCAIXE_DESCANSO_REDUZIDO",
      valor_novo_json: JSON.stringify({ volta_id: volta.id, posicao, descanso_minimo: modalidade.intervalo_minimo_descanso }), motivo: "Encaixe no fim da fila aceito no balcão, abaixo do descanso configurado" });
  }
  for (const item of [...lugar.seguintes].reverse()) await tx.update(ordem_chamada).set({ posicao: item.posicao + 1 }).where(eq(ordem_chamada.id, item.id));
  await tx.insert(ordem_chamada).values({ id: encaixe.ordem_id, volta_id: volta.id, inscricao_id: encaixe.inscricao_id, posicao, status: "AGUARDANDO", competidor_atual_id: encaixe.competidor_id, inserido_porteira_aberta: 1 });
  return { volta_id: volta.id, cancha_id: volta.cancha_id, posicao, descanso_reduzido };
}

/** Confere tudo o que decide uma inscrição de balcão, sem gravar nada. A prévia da tela e a gravação usam a mesma resposta. */
export async function planejarInscricao(tx: Transacao, escopo: Escopo, pedido: Pedido) {
  const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, escopo.rodeio_id), eq(rodeios.tenant_id, escopo.tenant_id)));
  if (!rodeio || rodeio.status !== "EM_ANDAMENTO") throw new ErroInscricao(409, "O rodeio precisa estar em andamento.");
  const [prefila] = pedido.prefila_id ? await tx.select().from(pre_inscricoes_fila).where(and(eq(pre_inscricoes_fila.id, pedido.prefila_id), eq(pre_inscricoes_fila.tenant_id, escopo.tenant_id), eq(pre_inscricoes_fila.rodeio_id, escopo.rodeio_id))) : [];
  if (pedido.prefila_id && (!prefila || prefila.status !== "AGUARDANDO_BALCAO" || prefila.expira_em <= pedido.quando)) throw new ErroInscricao(404, "Código de pré-fila indisponível.");
  if (prefila && (prefila.modalidade_id !== pedido.modalidade_id || prefila.categoria_id !== pedido.categoria_id || prefila.inscricao_origem_id !== pedido.inscricao_origem_id)) throw new ErroInscricao(409, "A pré-fila é de outra modalidade ou categoria.");
  const { modalidade, categoria } = await exigirModalidadeAberta(tx, { ...escopo, modalidade_id: pedido.modalidade_id, categoria_id: pedido.categoria_id });

  const { inscricao_origem_id } = pedido;
  const emAndamento = inscricao_origem_id ? (await voltasDe(tx, modalidade)).find(({ status }) => status === "EM_ANDAMENTO") : await exigirPrazoDeInscricao(tx, modalidade);
  const raiz = inscricao_origem_id ? await exigirRecompra(tx, escopo, modalidade, emAndamento, { ...pedido, inscricao_origem_id }) : null;
  const valor_centavos = raiz ? modalidade.valor_recompra_centavos : categoria?.valor_override_centavos ?? modalidade.valor_balcao_centavos;
  if (valor_centavos === null || !Number.isSafeInteger(valor_centavos) || valor_centavos < 0) throw new Error("Valor de inscrição inválido.");
  return { rodeio, modalidade, categoria, prefila: prefila ?? null, raiz, valor_centavos, lugar: emAndamento ? await encontrarLugar(tx, emAndamento, modalidade, pedido.integrantes, pedido.cavalos_vinculados) : null };
}

/** Os cadastros vêm do Hub: são os dados que a secretaria conferiu, mesmo quando a nuvem sabe algo diferente da pessoa. */
export async function conferirElegibilidade(tx: Transacao, cadastros: readonly Pick<CadastroEvento, "competidor">[], plano: { modalidade: Modalidade; categoria: Categoria | null; rodeio: { data_inicio: string } }): Promise<void> {
  await conferirEquipe(tx, { membros: cadastros.map(({ competidor }) => membroDoCadastro(competidor)), modalidade: plano.modalidade, categoria: plano.categoria, dataInicio: plano.rodeio.data_inicio, permiteTurboSimplificado: true });
}

/** Créditos que a equipe pode gastar aqui. Só valem os reservados para este rodeio: outro Hub da entidade pode estar usando os demais sem internet. */
export const creditosDaEquipe = (tx: Transacao, escopo: Escopo, competidorIds: readonly string[]) => tx.select().from(creditos_competidores).where(and(eq(creditos_competidores.tenant_id, escopo.tenant_id), eq(creditos_competidores.reservado_rodeio_id, escopo.rodeio_id),
  eq(creditos_competidores.utilizado, 0), inArray(creditos_competidores.competidor_id, [...competidorIds]))).orderBy(asc(creditos_competidores.created_at), asc(creditos_competidores.id));

/** Gasta os créditos na ordem pedida. O que sobra do último vira um crédito novo do mesmo titular, porque o valor de um crédito não muda. */
async function gastarCreditos(tx: Transacao, escopo: Escopo, comando: ComandoBalcao, valor: number): Promise<DerivadosBalcao["credito"]> {
  if (!comando.credito) return null;
  const disponiveis = new Map((await creditosDaEquipe(tx, escopo, comando.integrantes.map(({ competidor_id }) => competidor_id))).map((credito) => [credito.id, credito]));
  let falta = valor, saldo_centavos = 0;
  for (const id of comando.credito.ids) {
    const credito = disponiveis.get(id);
    if (!credito) throw new ErroInscricao(409, "Um dos créditos não está disponível para esta equipe.");
    if (falta === 0) throw new ErroInscricao(409, "Um dos créditos não é necessário para pagar esta inscrição.");
    await tx.update(creditos_competidores).set({ utilizado: 1, utilizado_inscricao_id: comando.inscricao_id }).where(eq(creditos_competidores.id, id));
    saldo_centavos = Math.max(0, credito.valor_centavos - falta);
    falta = Math.max(0, falta - credito.valor_centavos);
    if (saldo_centavos > 0) await tx.insert(creditos_competidores).values({ id: comando.credito.saldo_id, tenant_id: escopo.tenant_id, competidor_id: credito.competidor_id, rodeio_origem_id: credito.rodeio_origem_id, valor_centavos: saldo_centavos,
      motivo: "Saldo de crédito usado em parte", credito_origem_id: id, reservado_rodeio_id: escopo.rodeio_id, created_at: comando.registrado_em });
  }
  return { usado_centavos: valor - falta, saldo_centavos };
}

/** Única regra de gravação do balcão: o Hub decide com ela e a nuvem repete a mesma conta ao espelhar o evento. */
/** Dinheiro só entra no turno aberto de quem está recebendo. */
export async function exigirTurno(tx: Transacao, escopo: Pick<EscopoBalcao, "tenant_id" | "rodeio_id" | "actor_id">, sessaoCaixaId: string): Promise<typeof sessoes_caixa.$inferSelect> {
  const [caixa] = await tx.select().from(sessoes_caixa).where(and(eq(sessoes_caixa.id, sessaoCaixaId), eq(sessoes_caixa.tenant_id, escopo.tenant_id), eq(sessoes_caixa.rodeio_id, escopo.rodeio_id), eq(sessoes_caixa.operador_id, escopo.actor_id), isNull(sessoes_caixa.fechado_em)));
  if (!caixa) throw new ErroInscricao(409, "Abra um turno de caixa para registrar o pagamento.");
  return caixa;
}

export async function aplicarInscricaoBalcao(tx: Transacao, escopo: EscopoBalcao, comando: ComandoBalcao, cadastros: readonly CadastroEvento[]) {
  const { tenant_id, rodeio_id } = escopo;
  const quando = comando.registrado_em;
  const plano = await planejarInscricao(tx, escopo, { ...comando, quando });
  await conferirElegibilidade(tx, cadastros, plano);
  const { modalidade, prefila, raiz, valor_centavos, lugar } = plano;
  const caixa = await exigirTurno(tx, escopo, comando.sessao_caixa_id);

  const codigos = await tx.select({ codigo: inscricoes.codigo_formacao }).from(inscricoes).where(and(eq(inscricoes.tenant_id, tenant_id), eq(inscricoes.rodeio_id, rodeio_id)));
  // Depois de uma troca de computador, a numeração pula: pode haver comprovante impresso de uma inscrição que não chegou à nuvem.
  const [troca] = await tx.select({ piso: max(hub_substituicoes.piso_codigo) }).from(hub_substituicoes).where(eq(hub_substituicoes.rodeio_id, rodeio_id));
  const codigo_formacao = proximoCodigo("SEC", codigos.map(({ codigo }) => codigo), troca?.piso ?? 0);
  await tx.insert(inscricoes).values({
    id: comando.inscricao_id, client_mutation_id: escopo.client_mutation_id, tenant_id, rodeio_id, modalidade_id: modalidade.id, categoria_id: comando.categoria_id, codigo_formacao,
    nome_equipe: raiz?.nome_equipe ?? null, entidade_representada_id: raiz?.entidade_representada_id ?? null, is_recompra: raiz ? 1 : 0, inscricao_origem_id: raiz?.id ?? null, modo_turbo: raiz ? 0 : 1,
    status_pagamento: "PAGO", valor_devido_centavos: valor_centavos, valor_pago_centavos: valor_centavos,
    termo_aceite_versao: prefila?.termo_aceite_versao ?? null, termo_aceite_em: prefila?.termo_aceite_em ?? null, termo_aceite_ip: prefila?.termo_aceite_ip ?? null, created_at: quando, updated_at: quando,
  });
  for (const [indice, integrante] of comando.integrantes.entries()) await tx.insert(inscricao_membros).values({ ...integrante, inscricao_id: comando.inscricao_id, ordem_na_equipe: indice + 1 });
  await gravarCavalosVinculados(tx, { ...escopo, modalidade_id: modalidade.id }, comando.cavalos_vinculados, comando.inscricao_id, comando.integrantes.map(({ chave_cavalo_compartilhado }) => chave_cavalo_compartilhado), quando);
  const encaixe = lugar ? await encaixarNaFila(tx, escopo, modalidade, lugar, { inscricao_id: comando.inscricao_id, competidor_id: comando.integrantes[0]?.competidor_id ?? null, ordem_id: comando.ordem_id, descanso_reduzido_audit_id: comando.descanso_reduzido_audit_id, quando }) : null;
  const credito = await gastarCreditos(tx, escopo, comando, valor_centavos);
  const restante = valor_centavos - (credito?.usado_centavos ?? 0);
  if (credito && restante === 0 && comando.metodo) throw new ErroInscricao(409, "Os créditos já cobrem o valor. Retire a outra forma de pagamento.");
  const lancar = (id: string, client_mutation_id: string, metodo: string, valor: number) => tx.insert(transacoes_financeiras).values({ id, client_mutation_id, tenant_id, rodeio_id, inscricao_id: comando.inscricao_id, sessao_caixa_id: caixa.id, tipo: raiz ? "RECOMPRA" : "INSCRICAO", origem: "SECRETARIA",
    metodo, valor_bruto_centavos: valor, valor_liquido_ctg_centavos: valor, status: "PAGO", operador_id: escopo.actor_id, created_at: quando });
  if (credito && comando.credito) await lancar(comando.credito.transacao_id, comando.credito.transacao_mutation_id, "CREDITO", credito.usado_centavos);
  if (!credito || restante > 0) {
    if (!comando.metodo) throw new ErroInscricao(409, "Os créditos não cobrem todo o valor. Informe como a equipe paga a diferença.");
    await lancar(comando.transacao_id, comando.transacao_mutation_id, comando.metodo, restante);
  }
  if (prefila) await tx.update(pre_inscricoes_fila).set({ status: "RESGATADA", inscricao_gerada_id: comando.inscricao_id }).where(eq(pre_inscricoes_fila.id, prefila.id));

  const auditoria = { tenant_id, rodeio_id, usuario_id: escopo.actor_id, device_id: escopo.device_id, created_at: quando };
  for (const [indice, { conferencia }] of cadastros.entries()) {
    const integrante = comando.integrantes[indice];
    if (conferencia && integrante) await tx.insert(audit_logs).values({ ...auditoria, id: conferencia.audit_id, entidade_alvo: "competidores", registro_id: integrante.competidor_id, acao: "CONFERIR_CADASTRO",
      valor_novo_json: JSON.stringify({ decisao: conferencia.decisao, campos: conferencia.campos }), motivo: "Dados informados no balcão diferentes do cadastro" });
  }
  const derivados: DerivadosBalcao = { codigo_formacao, valor_centavos, encaixe, credito };
  return { derivados, plano };
}
