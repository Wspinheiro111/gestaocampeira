import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { faseVoltaSchema, resultadoBinarioSchema, sanitizePublicCompetidor, statusRodeioSchema, tiroDeLacoConfigSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { EquipeMidia, LinhaClassificacao, PatrocinadorMidia, RetratoTelao, TiroDeLacoConfig } from "@gestao-campeira/contracts";
import { resolveNextPointer, TiroDeLacoEngine, VacaParadaEngine } from "@gestao-campeira/engines";
import type { AvaliacaoVolta } from "@gestao-campeira/engines";
import { audit_logs, canchas, competidores, entidades_tradicionalistas, homologacao_pin, hub_sync_receipts, inscricao_membros, inscricoes, julgamentos, local_event_store, modalidades, openDatabase, ordem_chamada, patrocinadores_midia, premiacoes_homologadas, rodeios, tenants, voltas_baterias } from "@gestao-campeira/db";
import { ErroApuracao } from "../cancha/apurar.js";
import { trocadasPorRecompra } from "../cancha/desfecho.js";
import { armadasDeWo } from "../cancha/wo-assinado.js";
import { configuracaoMidia } from "./configuracao.js";
import { momentoDeExibicao } from "../realtime/exibicao.js";
import { obterHomologacao } from "../voltas/evidencia.js";
import { enderecoPublico } from "./imagens.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
export type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
export type Servico = "NUVEM" | "HUB";
type Volta = typeof voltas_baterias.$inferSelect;
type Cancha = typeof canchas.$inferSelect;
type Rodeio = typeof rodeios.$inferSelect;

/** O que qualquer pessoa pode ver de uma cancha. `proxima_publicacao` diz até quando este retrato vale, sem revelar o que vem. */
export type RetratoCancha = Pick<RetratoTelao, "volta" | "brete" | "ultimas" | "campeas" | "proximas" | "classificacao"> & { proxima_publicacao: string | null };
const VAZIO: RetratoCancha = { volta: null, brete: null, ultimas: [], campeas: [], proximas: [], classificacao: [], proxima_publicacao: null };

function agrupar<T>(itens: readonly T[], chave: (item: T) => string): Map<string, T[]> {
  const grupos = new Map<string, T[]>();
  for (const item of itens) grupos.set(chave(item), [...grupos.get(chave(item)) ?? [], item]);
  return grupos;
}

/** Rodeio e entidade visíveis ao público. Rascunho e entidade inativa não existem para quem está de fora. */
export async function lerRodeioPublico(tx: Transacao, filtro: { id: string } | { slug: string }) {
  const [linha] = await tx.select({ rodeio: rodeios, entidade: tenants.nome_entidade }).from(rodeios).innerJoin(tenants, eq(tenants.id, rodeios.tenant_id))
    .where(and("id" in filtro ? eq(rodeios.id, filtro.id) : eq(rodeios.slug, filtro.slug), eq(tenants.ativo, 1)));
  const status = statusRodeioSchema.exclude(["RASCUNHO"]).safeParse(linha?.rodeio.status);
  if (!linha || !status.success) return null;
  const { rodeio, entidade } = linha;
  return { rodeio, publico: { id: rodeio.id, nome: rodeio.nome, entidade, cidade_uf: `${rodeio.cidade}/${rodeio.uf}`, data_inicio: rodeio.data_inicio, status: status.data } };
}

export async function lerPatrocinadores(tx: Transacao, rodeio: Rodeio, tela: "exibir_telao" | "exibir_overlay" | "exibir_mobile"): Promise<PatrocinadorMidia[]> {
  const cotas = ["MASTER", "OURO", "PRATA", "APOIO"] as const;
  const linhas = await tx.select().from(patrocinadores_midia).where(and(eq(patrocinadores_midia.rodeio_id, rodeio.id), eq(patrocinadores_midia.tenant_id, rodeio.tenant_id), eq(patrocinadores_midia.ativo, 1), eq(patrocinadores_midia[tela], 1)));
  return cotas.flatMap((cota) => linhas.filter((item) => item.cota === cota).sort((a, b) => b.peso_rotacao - a.peso_rotacao || (a.id < b.id ? -1 : 1))
    .map((item) => ({ id: item.id, nome: item.nome_empresa, cota, logo: enderecoPublico(item.logo_url, item.id, "logo"), banner: enderecoPublico(item.banner_telao_url, item.id, "banner"), peso: Math.max(1, item.peso_rotacao) })));
}

/** Equipes com os nomes já tratados para tela pública. Com um integrante mascarado, o nome da equipe também sai: ele costuma repetir o nome da pessoa. */
export async function lerEquipes(tx: Transacao, rodeio: Rodeio, ids: readonly string[]): Promise<Map<string, EquipeMidia>> {
  if (!ids.length) return new Map();
  const linhas = await tx.select({ inscricao: inscricoes, entidade: entidades_tradicionalistas.nome }).from(inscricoes).leftJoin(entidades_tradicionalistas, eq(entidades_tradicionalistas.id, inscricoes.entidade_representada_id))
    .where(and(inArray(inscricoes.id, [...ids]), eq(inscricoes.tenant_id, rodeio.tenant_id), eq(inscricoes.rodeio_id, rodeio.id)));
  const membros = await tx.select({ inscricao_id: inscricao_membros.inscricao_id, id: competidores.id, nome: competidores.nome, apelido_cancha: competidores.apelido_cancha, mascarar: competidores.mascarar_nome_publico,
    entidade: entidades_tradicionalistas.nome, cidade: entidades_tradicionalistas.cidade, uf: entidades_tradicionalistas.uf }).from(inscricao_membros)
    .innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id)).leftJoin(entidades_tradicionalistas, eq(entidades_tradicionalistas.id, competidores.entidade_padrao_id))
    .where(inArray(inscricao_membros.inscricao_id, [...ids])).orderBy(asc(inscricao_membros.ordem_na_equipe));
  const porEquipe = agrupar(membros, (item) => item.inscricao_id);
  return new Map(linhas.flatMap(({ inscricao, entidade }) => {
    const equipe = porEquipe.get(inscricao.id);
    if (!equipe?.length) return [];
    return [[inscricao.id, { inscricao_id: inscricao.id, codigo: inscricao.codigo_formacao, nome_equipe: equipe.some((item) => item.mascarar !== 0) ? null : inscricao.nome_equipe, entidade,
      integrantes: equipe.map((item) => sanitizePublicCompetidor({ id: item.id, nome: item.nome, apelido_cancha: item.apelido_cancha, isMenor: item.mascarar !== 0, mascarar_nome_publico: item.mascarar === 0 ? 0 : 1,
        entidadeNome: item.entidade, cidadeUf: item.cidade && item.uf ? `${item.cidade}/${item.uf}` : null })) }]] as const;
  }));
}

/** Prova já conferida de um lançamento: desde quando conta e de onde veio. Lançamentos e recibos não mudam depois de gravados, então a conferência não se repete. */
type Prova = { desde: string; origem: "JURADO" | "REVISAO" | "WO" };
const provas = new Map<string, Prova>();
const LIMITE_PROVAS = 50_000;

async function conferirProvas(tx: Transacao, servico: Servico, ids: string[]): Promise<void> {
  if (provas.size + ids.length > LIMITE_PROVAS) provas.clear();
  // A equipe ausente não tem lançamento de jurado: a prova é a auditoria assinada. Na nuvem, o relógio do parque adiantado não pode esconder a decisão.
  const agora = new Date().toISOString();
  for (const [id, { declarado_em }] of await armadasDeWo(tx, ids)) provas.set(`${servico}:${id}`, { desde: servico === "HUB" || declarado_em < agora ? declarado_em : agora, origem: "WO" });
  if (servico === "HUB") {
    const linhas = await tx.select({ julgamento: julgamentos, evento: local_event_store, pin: homologacao_pin, auditoria: audit_logs }).from(julgamentos)
      .leftJoin(local_event_store, and(eq(local_event_store.client_mutation_id, julgamentos.client_mutation_id), eq(local_event_store.tenant_id, julgamentos.tenant_id), eq(local_event_store.rodeio_id, julgamentos.rodeio_id), eq(local_event_store.cancha_id, julgamentos.cancha_id)))
      .leftJoin(homologacao_pin, eq(homologacao_pin.client_mutation_id, julgamentos.client_mutation_id)).leftJoin(audit_logs, eq(audit_logs.id, homologacao_pin.audit_log_id)).where(inArray(julgamentos.id, ids));
    for (const linha of linhas) {
      const desde = momentoDeExibicao(linha);
      if (desde) provas.set(`HUB:${linha.julgamento.id}`, { desde, origem: linha.evento?.event_type === "JULGAMENTO_REVISADO" ? "REVISAO" : "JURADO" });
    }
    return;
  }
  const linhas = await tx.select({ id: julgamentos.id, tipo: hub_sync_receipts.event_type, desde: hub_sync_receipts.received_at, pin: homologacao_pin.id }).from(julgamentos)
    .innerJoin(hub_sync_receipts, and(eq(hub_sync_receipts.client_mutation_id, julgamentos.client_mutation_id), eq(hub_sync_receipts.tenant_id, julgamentos.tenant_id), eq(hub_sync_receipts.rodeio_id, julgamentos.rodeio_id)))
    .leftJoin(homologacao_pin, and(eq(homologacao_pin.client_mutation_id, julgamentos.client_mutation_id), eq(homologacao_pin.acao, "REVISAR_JULGAMENTO"))).where(inArray(julgamentos.id, ids));
  for (const { id, tipo, desde, pin } of linhas) {
    const revisada = tipo === "JULGAMENTO_REVISADO" && pin !== null;
    if (revisada || tipo === "JULGAMENTO_REGISTRADO") provas.set(`NUVEM:${id}`, { desde, origem: revisada ? "REVISAO" : "JURADO" });
  }
}

/**
 * Armadas ativas da volta com o momento em que podem ir a público.
 * No Hub vale o prazo gravado com o lançamento. Na nuvem o prazo conta da chegada: um "desfazer" enviado logo atrás ainda chega antes da publicação,
 * e o relógio do notebook do parque não interfere. Sem prova do momento, o resultado não é publicado.
 */
async function lerArmadas(tx: Transacao, servico: Servico, rodeio: Rodeio, cancha: Cancha, volta: Volta) {
  const linhas = await tx.select({ id: julgamentos.id, inscricao_id: julgamentos.inscricao_id, competidor_id: julgamentos.competidor_id, numero_tentativa: julgamentos.numero_tentativa, resultado_binario: julgamentos.resultado_binario, created_at: julgamentos.created_at }).from(julgamentos)
    .where(and(eq(julgamentos.volta_id, volta.id), eq(julgamentos.tenant_id, rodeio.tenant_id), eq(julgamentos.rodeio_id, rodeio.id), eq(julgamentos.cancha_id, cancha.id), eq(julgamentos.is_superseded, 0)));
  const novas = linhas.flatMap(({ id }) => provas.has(`${servico}:${id}`) ? [] : [id]);
  if (novas.length) await conferirProvas(tx, servico, novas);
  const atraso = servico === "HUB" ? 0 : configuracaoMidia(rodeio.config_midia_json).broadcastDelayMs;
  return linhas.map((julgamento) => {
    const prova = provas.get(`${servico}:${julgamento.id}`);
    const exibir_em = !prova ? null : prova.origem !== "JURADO" || !atraso ? prova.desde : new Date(Date.parse(prova.desde) + atraso).toISOString();
    return { julgamento, origem: prova?.origem ?? null, exibir_em };
  });
}

/** Desfecho assinado da volta. Sem assinatura válida, a volta continua valendo como parcial, mesmo que o status diga outra coisa. */
async function lerDesfecho(tx: Transacao, rodeio: Rodeio, volta: Volta): Promise<{ campeas: string[]; racha: boolean; resultado(id: string, avaliacao: AvaliacaoVolta | undefined): Pick<LinhaClassificacao, "resultado" | "forca"> } | null> {
  if (volta.status !== "HOMOLOGADA" || !volta.homologada_por || !volta.homologada_por_pin_em) return null;
  const encerrada = (campeas: string[], racha: boolean) => ({ campeas, racha, resultado: (id: string) => ({ resultado: campeas.includes(id) ? "CAMPEA" as const : "ELIMINADA" as const, forca: volta.forca }) });
  if (volta.encerrado_por_acordo_racha === 1) {
    const premiadas = await tx.select({ id: premiacoes_homologadas.inscricao_id }).from(premiacoes_homologadas)
      .innerJoin(homologacao_pin, and(eq(homologacao_pin.volta_id, volta.id), eq(homologacao_pin.acao, "ACORDO_RACHA"), eq(homologacao_pin.tenant_id, premiacoes_homologadas.tenant_id), eq(homologacao_pin.usuario_id, volta.homologada_por), eq(homologacao_pin.verificado_em, volta.homologada_por_pin_em)))
      .where(and(eq(premiacoes_homologadas.modalidade_id, volta.modalidade_id), eq(premiacoes_homologadas.tenant_id, volta.tenant_id), eq(premiacoes_homologadas.rodeio_id, rodeio.id), eq(premiacoes_homologadas.por_acordo_racha, 1),
        eq(premiacoes_homologadas.homologado_por_pin_em, volta.homologada_por_pin_em))).orderBy(asc(premiacoes_homologadas.id));
    return premiadas.length ? encerrada(premiadas.map(({ id }) => id), true) : null;
  }
  const evidencia = await obterHomologacao(tx, volta, rodeio.id);
  if (!evidencia?.valor_novo_json) return null;
  let bruto: unknown;
  try { bruto = JSON.parse(evidencia.valor_novo_json); } catch { return null; }
  const registro = z.object({ campeao_inscricao_id: uuidV7Schema.optional(), decisao_comissao: z.string().optional(), apuracao_final: z.object({ finalistas: z.array(uuidV7Schema) }).optional(),
    classificacoes: z.array(z.object({ inscricao_id: uuidV7Schema, forca: z.string().nullable() })).optional() }).safeParse(bruto);
  if (!registro.success) return null;
  const { campeao_inscricao_id: campea, decisao_comissao: decisao, apuracao_final: apuracao, classificacoes } = registro.data;
  if (campea) return encerrada([campea], false);
  const segue = (passou: boolean, forca: string | null = volta.forca) => ({ resultado: passou ? "SEGUE" as const : "ELIMINADA" as const, forca });
  if (classificacoes) {
    const forcas = new Map(classificacoes.map((item) => [item.inscricao_id, item.forca]));
    return { campeas: [], racha: false, resultado: (id) => { const forca = forcas.get(id) ?? null; return segue(forca !== null, forca); } };
  }
  if (apuracao) return { campeas: [], racha: false, resultado: (id) => segue(apuracao.finalistas.includes(id)) };
  // Volta de eliminação antes da última: a assinatura confirma o corte do regulamento, salvo quando a comissão manteve todas.
  const trocadas = decisao === "MANTER_TODAS" ? await trocadasPorRecompra(tx, volta.modalidade_id, volta.tenant_id) : null;
  return { campeas: [], racha: false, resultado: (id, avaliacao) => segue(trocadas ? !trocadas.has(id) : avaliacao?.classificacao !== "NAO_CLASSIFICA") };
}

/** Positivas das voltas classificatórias anteriores, já homologadas. Nulo quando a modalidade não soma voltas. */
async function lerAcumulado(tx: Transacao, rodeio: Rodeio, volta: Volta, regras: TiroDeLacoConfig): Promise<Map<string, number> | null> {
  if (regras.modo_avaliacao !== "ACUMULATIVO_FORCAS" || volta.fase !== "CLASSIFICATORIA" || regras.voltas_classificatorias < 2) return null;
  const anteriores = (await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, volta.modalidade_id), eq(voltas_baterias.tenant_id, rodeio.tenant_id), eq(voltas_baterias.fase, "CLASSIFICATORIA"), eq(voltas_baterias.status, "HOMOLOGADA"))))
    .filter((item) => item.numero_volta < volta.numero_volta);
  if (!anteriores.length) return new Map();
  const somas = await tx.select({ id: julgamentos.inscricao_id, positivas: sql<number>`sum(${julgamentos.resultado_binario} = 'POSITIVA')` }).from(julgamentos)
    .where(and(inArray(julgamentos.volta_id, anteriores.map(({ id }) => id)), eq(julgamentos.tenant_id, rodeio.tenant_id), eq(julgamentos.is_superseded, 0))).groupBy(julgamentos.inscricao_id);
  return new Map(somas.map(({ id, positivas }) => [id, Number(positivas)]));
}

/** Volta aberta na cancha; entre uma volta e outra, a última que a comissão assinou ali. */
async function localizarVolta(tx: Transacao, rodeio: Rodeio, cancha: Cancha) {
  const base = () => tx.select({ volta: voltas_baterias, modalidade: modalidades }).from(voltas_baterias)
    .innerJoin(modalidades, and(eq(modalidades.id, voltas_baterias.modalidade_id), eq(modalidades.tenant_id, rodeio.tenant_id), eq(modalidades.rodeio_id, rodeio.id)));
  const daCancha = and(eq(voltas_baterias.cancha_id, cancha.id), eq(voltas_baterias.tenant_id, rodeio.tenant_id));
  const [ativa] = cancha.volta_ativa_id ? await base().where(and(daCancha, eq(voltas_baterias.id, cancha.volta_ativa_id))) : [];
  if (ativa) return ativa;
  const [ultima] = await base().where(and(daCancha, eq(voltas_baterias.status, "HOMOLOGADA"))).orderBy(desc(voltas_baterias.homologada_por_pin_em)).limit(1);
  return ultima;
}

export async function lerCanchaPublica(tx: Transacao, servico: Servico, rodeio: Rodeio, cancha: Cancha, agora: string): Promise<RetratoCancha> {
  const atual = await localizarVolta(tx, rodeio, cancha);
  if (!atual) return VAZIO;
  const { volta, modalidade } = atual;
  if (!["TIRO_DE_LACO", "VACA_PARADA"].includes(modalidade.tipo_motor)) throw new ErroApuracao("Motor esportivo indisponível para esta modalidade.");
  let regras: TiroDeLacoConfig;
  try { regras = tiroDeLacoConfigSchema.parse(JSON.parse(modalidade.config_regras_json)); }
  catch { throw new ErroApuracao("Configuração esportiva inválida."); }
  const engine = modalidade.tipo_motor === "VACA_PARADA" ? new VacaParadaEngine(regras) : new TiroDeLacoEngine(regras);
  const desfecho = await lerDesfecho(tx, rodeio, volta);
  const fila = await tx.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, volta.id)).orderBy(asc(ordem_chamada.posicao));
  const equipes = await lerEquipes(tx, rodeio, [...new Set([...fila.map((item) => item.inscricao_id), ...(desfecho?.campeas ?? [])])]);
  const armadas = agrupar(await lerArmadas(tx, servico, rodeio, cancha, volta), ({ julgamento }) => julgamento.inscricao_id);
  const acumulados = await lerAcumulado(tx, rodeio, volta, regras);

  const situacoes = fila.map((ordem) => {
    const equipe = equipes.get(ordem.inscricao_id);
    if (!equipe) throw new ErroApuracao("A formação da fila precisa de conferência.");
    const posicoes = new Map(equipe.integrantes.map(({ id }, indice) => [id, indice]));
    const ordenadas = (armadas.get(ordem.inscricao_id) ?? []).map((item) => ({ ...item, indice: posicoes.get(item.julgamento.competidor_id) ?? -1 }))
      .sort((a, b) => a.indice - b.indice || a.julgamento.numero_tentativa - b.julgamento.numero_tentativa);
    // Volta assinada já é pública por inteiro. Antes disso, uma armada só aparece depois de todas as anteriores da equipe: a ordem não pode denunciar o resultado retido.
    const corte = desfecho ? -1 : ordenadas.findIndex(({ exibir_em }) => exibir_em === null || exibir_em > agora);
    const publicadas = (corte < 0 ? ordenadas : ordenadas.slice(0, corte)).map(({ julgamento, origem, exibir_em }) => ({ julgamento, origem, exibir_em, revisada: origem === "REVISAO", resultado: resultadoBinarioSchema.parse(julgamento.resultado_binario) }));
    const pendente = desfecho ? null : ordenadas.flatMap(({ exibir_em }) => exibir_em !== null && exibir_em > agora ? [exibir_em] : []).sort()[0] ?? null;
    let avaliacao: AvaliacaoVolta;
    try { avaliacao = engine.avaliarVolta(equipe.integrantes.map(({ id }) => id), publicadas.map(({ julgamento, resultado }) => ({ competidor_id: julgamento.competidor_id, numero_tentativa: julgamento.numero_tentativa, resultado_binario: resultado, is_superseded: 0 })), volta.numero_volta); }
    catch { throw new ErroApuracao("A sequência de armadas exige conferência."); }
    const anterior = acumulados?.get(ordem.inscricao_id) ?? 0;
    return { ordem, equipe, publicadas, pendente, avaliacao, lancou: publicadas.length > 0, acumulado: acumulados ? anterior + avaliacao.positivas : null, anterior,
      feitas: avaliacao.membros.reduce((soma, item) => soma + item.consumidas, 0), total: avaliacao.membros.reduce((soma, item) => soma + item.limite, 0) };
  });
  type Situacao = typeof situacoes[number];

  // Enquanto a última armada de uma equipe está retida, a tela continua nela: trocar de equipe antes anunciaria que a volta dela acabou.
  const naBrete = situacoes.find(({ ordem }) => ordem.status === "NA_BRETE");
  const retida = situacoes.filter((item) => item.pendente !== null).sort((a, b) => (a.pendente ?? "").localeCompare(b.pendente ?? ""))[0];
  const emCena = desfecho ? undefined : retida ?? naBrete;
  const descreverBrete = ({ equipe, avaliacao, publicadas, feitas, total }: Situacao) => {
    const ponteiro = resolveNextPointer(avaliacao.membros);
    return { equipe, membro_atual: ponteiro.status === "NA_BRETE" ? ponteiro.ordem_membro_atual : null, positivas: avaliacao.positivas, armadas_feitas: feitas, armadas_total: total,
      integrantes: avaliacao.membros.map((membro) => ({ competidor_id: membro.competidor_id, limite: membro.limite,
        armadas: publicadas.filter(({ julgamento }) => julgamento.competidor_id === membro.competidor_id).map(({ julgamento, resultado, revisada }) => ({ numero: julgamento.numero_tentativa, resultado, revisada })) })) };
  };
  const aguardando = situacoes.filter(({ ordem }) => ordem.status === "AGUARDANDO");
  const proximas = desfecho ? [] : [...(naBrete && naBrete !== emCena ? [naBrete] : []), ...aguardando].slice(0, 5).map(({ equipe }) => equipe);
  // W.O. assinado aparece na classificação. Em "últimas armadas" ele tomaria a lista inteira com laçadas que não aconteceram.
  const ultimas = situacoes.flatMap(({ equipe, publicadas, avaliacao }) => publicadas.filter(({ origem }) => origem !== "WO").map((item) => ({ ...item, equipe, positivas: avaliacao.positivas })))
    .sort((a, b) => b.julgamento.created_at.localeCompare(a.julgamento.created_at) || b.julgamento.id.localeCompare(a.julgamento.id)).slice(0, 5)
    .flatMap(({ julgamento, resultado, revisada, equipe, positivas }) => {
      const competidor = equipe.integrantes.find(({ id }) => id === julgamento.competidor_id);
      return competidor ? [{ julgamento_id: julgamento.id, numero: julgamento.numero_tentativa, resultado, revisada, codigo: equipe.codigo, competidor, positivas_equipe: positivas }] : [];
    });
  const campeas = (desfecho?.campeas ?? []).flatMap((id) => equipes.get(id) ?? []);
  const classificacao = situacoes.filter((item) => item.lancou || item.anterior > 0 || desfecho !== null)
    .sort((a, b) => Number(desfecho?.campeas.includes(b.ordem.inscricao_id) ?? false) - Number(desfecho?.campeas.includes(a.ordem.inscricao_id) ?? false)
      || (b.acumulado ?? b.avaliacao.positivas) - (a.acumulado ?? a.avaliacao.positivas) || b.avaliacao.positivas - a.avaliacao.positivas || a.ordem.posicao - b.ordem.posicao)
    .map((item) => ({ equipe: item.equipe, positivas: item.avaliacao.positivas, armadas_feitas: item.feitas, armadas_total: item.total, acumulado: item.acumulado, wo: item.lancou && item.publicadas.every(({ resultado }) => resultado === "WO"), ...(desfecho?.resultado(item.ordem.inscricao_id, item.avaliacao) ?? { resultado: null, forca: null }) }));
  const concluidas = situacoes.filter(({ avaliacao }) => avaliacao.concluida).length;
  return {
    volta: { id: volta.id, modalidade_id: modalidade.id, modalidade: modalidade.nome, numero: volta.numero_volta, voltas_classificatorias: regras.voltas_classificatorias, fase: faseVoltaSchema.parse(volta.fase), forca: volta.forca,
      situacao: desfecho ? "HOMOLOGADA" : fila.length > 0 && concluidas === fila.length ? "AGUARDANDO_HOMOLOGACAO" : "EM_ANDAMENTO",
      homologada_em: desfecho ? volta.homologada_por_pin_em : null, acordo_racha: desfecho?.racha ?? false, total_equipes: fila.length, equipes_concluidas: concluidas },
    brete: emCena ? descreverBrete(emCena) : null, ultimas, campeas, proximas, classificacao,
    proxima_publicacao: situacoes.flatMap(({ pendente }) => pendente ?? []).sort()[0] ?? null,
  };
}

/** Canchas abertas ao público num rodeio. */
export const lerCanchas = (tx: Transacao, rodeio: Rodeio) => tx.select().from(canchas).where(and(eq(canchas.rodeio_id, rodeio.id), eq(canchas.tenant_id, rodeio.tenant_id), eq(canchas.ativa, 1))).orderBy(asc(canchas.codigo));
