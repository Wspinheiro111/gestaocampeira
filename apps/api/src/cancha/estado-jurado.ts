import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ancoraConsultaSchema, estadoJuradoSchema, estadoNarradorSchema, formatPublicDisplayName, resultadoBinarioSchema, tiroDeLacoConfigSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { AncoraHistorico, ConfirmacaoJurado } from "@gestao-campeira/contracts";
import { buildNarratorInsight, resolveNextPointer, TiroDeLacoEngine, VacaParadaEngine, verificarDescanso } from "@gestao-campeira/engines";
import type { AvaliacaoVolta } from "@gestao-campeira/engines";
import { audit_logs, canchas, competidores, entidades_tradicionalistas, inscricao_membros, inscricoes, julgamentos, local_event_store, modalidades, openDatabase, ordem_chamada, rodeios, tenants, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { ErroApuracao } from "./apurar.js";
import { armadasDeWo } from "./wo-assinado.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Sessao = Awaited<ReturnType<typeof exigirSessao>>;
const PAPEIS = { JURADO: ["JUIZ", "JUIZ_CHEFE"], NARRADOR: ["NARRADOR", "DIRETOR_CAMPEIRO"] } as const;
type Perfil = keyof typeof PAPEIS;
const consultaSchema = z.object({ ancora: ancoraConsultaSchema.optional() });
export const confirmacaoConsultaSchema = consultaSchema.extend({ confirmacao: z.enum(["evento", "retrato"]).optional() });

/** Responde se o evento que o aparelho conhecia ainda pertence ao histórico deste Hub. */
export async function conferirAncora(tx: Transacao, tenantId: string, rodeioId: string, ancora?: AncoraHistorico): Promise<ConfirmacaoJurado["ancora_conferida"]> {
  if (!ancora) return null;
  const [evento] = await tx.select({ seq: local_event_store.seq }).from(local_event_store)
    .where(and(eq(local_event_store.seq, ancora.seq), eq(local_event_store.client_mutation_id, ancora.client_mutation_id), eq(local_event_store.tenant_id, tenantId), eq(local_event_store.rodeio_id, rodeioId)));
  return { ...ancora, reconhecida: evento !== undefined };
}

/**
 * Impede que um Hub restaurado de cópia antiga aceite, fora de contexto, a armada de um aparelho que já viu um histórico posterior.
 * Só vale para quem informa a referência; repetições de armadas já recebidas são respondidas antes desta conferência.
 */
export async function recusarHistoricoDivergente(tx: Transacao, tenantId: string, rodeioId: string, ancora?: AncoraHistorico) {
  if ((await conferirAncora(tx, tenantId, rodeioId, ancora))?.reconhecida !== false) return null;
  return { status: 409, erro: "O Hub não reconhece o histórico deste aparelho. Confira se ele voltou de uma cópia antiga antes de enviar armadas.", codigo: "HISTORICO_DIVERGENTE" } as const;
}

/**
 * Dados que acompanham uma armada já confirmada. A decisão está gravada neste ponto: qualquer falha daqui em diante
 * só retira o retrato da resposta, e o aparelho volta a exigir uma consulta antes do próximo lançamento.
 */
export async function montarConfirmacao(api: FastifyInstance, banco: Banco, sessao: Sessao, cancha: { id: string; rodeio_id: string }, mutacao: string, pedido: z.infer<typeof confirmacaoConsultaSchema>): Promise<ConfirmacaoJurado> {
  let confirmacao: ConfirmacaoJurado = { evento: null, ancora_conferida: null, retrato: null };
  try {
    confirmacao = await repetirTransacao(() => banco.transaction(async (tx) => {
      const [evento] = await tx.select({ seq: local_event_store.seq, client_mutation_id: local_event_store.client_mutation_id }).from(local_event_store)
        .where(and(eq(local_event_store.client_mutation_id, mutacao), eq(local_event_store.tenant_id, sessao.tenantId), eq(local_event_store.rodeio_id, cancha.rodeio_id)));
      return { evento: evento ?? null, ancora_conferida: await conferirAncora(tx, sessao.tenantId, cancha.rodeio_id, pedido.ancora), retrato: null };
    }));
    if (pedido.confirmacao === "retrato") {
      const leitura = await lerEstadoCancha(banco, "JURADO", sessao, cancha, pedido.ancora);
      if (!("erro" in leitura)) return { ...confirmacao, retrato: estadoJuradoSchema.parse(leitura.dados) };
    }
  } catch (erro) {
    if (!(erro instanceof ErroApuracao) && !(erro instanceof BancoOcupado)) api.log.error("Armada confirmada, mas o retrato da cancha não pôde ser lido.");
  }
  return confirmacao;
}

// Retrato interno, consistente e sem documentos de identificação; não concede autoridade ao tablet.
export function registrarEstadoJurado(api: FastifyInstance, banco: Banco): void {
  registrarEstadoCancha(api, banco, "JURADO");
}
export function registrarEstadoNarrador(api: FastifyInstance, banco: Banco): void {
  registrarEstadoCancha(api, banco, "NARRADOR");
}
function registrarEstadoCancha(api: FastifyInstance, banco: Banco, perfil: Perfil): void {
  const rota = perfil === "JURADO" ? "estado-jurado" : "estado-narrador";
  api.get(`/api/v1/canchas/:canchaId/${rota}`, async (request, reply) => {
    const params = z.strictObject({ canchaId: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Cancha inválida." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const sessao = await exigirSessao(banco, request, PAPEIS[perfil], cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const consulta = consultaSchema.safeParse(request.query);
    if (!consulta.success) return reply.code(422).send({ erro: "Referência de histórico inválida." });
    try {
      const resultado = await lerEstadoCancha(banco, perfil, sessao, cancha, consulta.data.ancora);
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
      return reply.header("cache-control", "no-store").send(resultado.dados);
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      throw erro;
    }
  });
}

/** Lê a cancha numa única transação. O retrato descreve o Hub naquele instante e nunca concede autoridade ao aparelho. */
async function lerEstadoCancha(banco: Banco, perfil: Perfil, sessao: Sessao, cancha: { id: string; rodeio_id: string }, ancora?: AncoraHistorico) {
  const papeis: readonly string[] = PAPEIS[perfil];
  return repetirTransacao(() => banco.transaction(async (tx) => {
    const [ator] = await tx.select({ papel: usuarios.role }).from(usuarios).innerJoin(tenants, eq(tenants.id, usuarios.tenant_id))
      .where(and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1), eq(tenants.ativo, 1)));
    if (!ator || ator.papel !== sessao.papel || !papeis.includes(ator.papel)) return { status: 403, erro: "Usuário sem autorização para consultar esta cancha." } as const;
    const [atual] = await tx.select().from(canchas).where(and(eq(canchas.id, cancha.id), eq(canchas.tenant_id, sessao.tenantId), eq(canchas.rodeio_id, cancha.rodeio_id), eq(canchas.ativa, 1)));
    const [rodeio] = await tx.select({ id: rodeios.id }).from(rodeios).where(and(eq(rodeios.id, cancha.rodeio_id), eq(rodeios.tenant_id, sessao.tenantId), eq(rodeios.status, "EM_ANDAMENTO")));
    if (!atual || !rodeio) return { status: 409, erro: "A cancha ou o rodeio não estão em operação." } as const;
    // O cursor cobre o rodeio inteiro: resgates da secretaria alteram a fila sem pertencer a uma cancha.
    const [ultimoEvento] = await tx.select({ seq: local_event_store.seq, client_mutation_id: local_event_store.client_mutation_id }).from(local_event_store)
      .where(and(eq(local_event_store.tenant_id, sessao.tenantId), eq(local_event_store.rodeio_id, rodeio.id))).orderBy(desc(local_event_store.seq)).limit(1);
    const base = { tenant_id: sessao.tenantId, rodeio_id: rodeio.id, usuario_id: sessao.actorId, cancha_id: cancha.id, cursor_seq: ultimoEvento?.seq ?? 0, gerado_em: new Date().toISOString(),
      ancora: ultimoEvento ?? null, ancora_conferida: await conferirAncora(tx, sessao.tenantId, rodeio.id, ancora) };
    if (!atual.volta_ativa_id) return { status: 200, dados: perfil === "JURADO" ? estadoJuradoSchema.parse({ ...base, volta: null, fila: [] })
      : estadoNarradorSchema.parse({ ...base, volta: null, fila: [], cancha_nome: atual.nome, descanso_minimo: null, insight: null, ultimo_lancamento: null }) } as const;
    const [volta] = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.id, atual.volta_ativa_id), eq(voltas_baterias.cancha_id, cancha.id), eq(voltas_baterias.tenant_id, sessao.tenantId), eq(voltas_baterias.status, "EM_ANDAMENTO")));
    if (!volta) throw new ErroApuracao("A volta ativa precisa de conferência.");
    const [modalidade] = await tx.select().from(modalidades).where(and(eq(modalidades.id, volta.modalidade_id), eq(modalidades.tenant_id, sessao.tenantId), eq(modalidades.rodeio_id, rodeio.id)));
    if (!modalidade || !["TIRO_DE_LACO", "VACA_PARADA"].includes(modalidade.tipo_motor)) throw new ErroApuracao("Motor esportivo indisponível para esta modalidade.");
    let regras: z.infer<typeof tiroDeLacoConfigSchema>;
    try { regras = tiroDeLacoConfigSchema.parse(JSON.parse(modalidade.config_regras_json)); }
    catch { throw new ErroApuracao("Configuração esportiva inválida."); }
    if (regras.modo_avaliacao !== modalidade.modo_avaliacao) throw new ErroApuracao("Modo de avaliação divergente da configuração.");
    const engine = modalidade.tipo_motor === "VACA_PARADA" ? new VacaParadaEngine(regras) : new TiroDeLacoEngine(regras);
    const fila = await tx.select({ ordem: ordem_chamada, inscricao: inscricoes }).from(ordem_chamada)
      .innerJoin(inscricoes, and(eq(inscricoes.id, ordem_chamada.inscricao_id), eq(inscricoes.tenant_id, sessao.tenantId), eq(inscricoes.rodeio_id, rodeio.id), eq(inscricoes.modalidade_id, modalidade.id)))
      .where(eq(ordem_chamada.volta_id, volta.id)).orderBy(asc(ordem_chamada.posicao));
    const [total] = await tx.select({ quantidade: sql<number>`count(*)` }).from(ordem_chamada).where(eq(ordem_chamada.volta_id, volta.id));
    if (Number(total?.quantidade ?? 0) !== fila.length || fila.filter((item) => item.ordem.status === "NA_BRETE").length > 1) throw new ErroApuracao("A ordem da cancha precisa de conferência.");
    const membros = await tx.select({ inscricao_id: inscricao_membros.inscricao_id, competidor_id: competidores.id, nome: competidores.nome, apelido: competidores.apelido_cancha, mascarar: competidores.mascarar_nome_publico, ordem: inscricao_membros.ordem_na_equipe,
      cavalo: inscricao_membros.nome_cavalo_opcional, chave_cavalo_compartilhado: inscricao_membros.chave_cavalo_compartilhado, entidade_id: competidores.entidade_padrao_id }).from(ordem_chamada)
      .innerJoin(inscricao_membros, eq(inscricao_membros.inscricao_id, ordem_chamada.inscricao_id)).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id))
      .where(eq(ordem_chamada.volta_id, volta.id)).orderBy(asc(ordem_chamada.posicao), asc(inscricao_membros.ordem_na_equipe));
    const registros = await tx.select({ id: julgamentos.id, criado_em: julgamentos.created_at, substituido_por: julgamentos.superseded_by, inscricao_id: julgamentos.inscricao_id, competidor_id: julgamentos.competidor_id, numero_tentativa: julgamentos.numero_tentativa,
      resultado_binario: julgamentos.resultado_binario, is_superseded: julgamentos.is_superseded, conflito: julgamentos.conflict_review_required }).from(julgamentos)
      .where(and(eq(julgamentos.volta_id, volta.id), eq(julgamentos.tenant_id, sessao.tenantId), eq(julgamentos.rodeio_id, rodeio.id), eq(julgamentos.cancha_id, cancha.id)))
      .orderBy(asc(julgamentos.numero_tentativa), asc(julgamentos.created_at), asc(julgamentos.id));
    const [totalJulgamentos] = await tx.select({ quantidade: sql<number>`count(*)` }).from(julgamentos).where(eq(julgamentos.volta_id, volta.id));
    if (Number(totalJulgamentos?.quantidade ?? 0) !== registros.length || registros.some((registro) => !fila.some(({ inscricao }) => inscricao.id === registro.inscricao_id))) throw new ErroApuracao("Há julgamento fora da fila ou do escopo da cancha.");
    const avaliacoes = new Map<string, AvaliacaoVolta>();
    const itens = fila.map(({ ordem, inscricao }) => {
      const equipe = membros.filter((m) => m.inscricao_id === inscricao.id);
      if (equipe.length !== modalidade.tamanho_equipe || equipe.some((m, i) => m.ordem !== i + 1 || ![0, 1].includes(m.mascarar))) throw new ErroApuracao("A formação da fila precisa de conferência.");
      const historico = registros.filter((j) => j.inscricao_id === inscricao.id);
      if (historico.some((j) => !equipe.some((m) => m.competidor_id === j.competidor_id))) throw new ErroApuracao("Há julgamento fora da equipe.");
      const armadas = historico.filter((j) => j.is_superseded === 0).map((j) => {
        const resultado = resultadoBinarioSchema.safeParse(j.resultado_binario);
        if (!resultado.success) throw new ErroApuracao("Há julgamento com resultado inválido.");
        return { competidor_id: j.competidor_id, numero_tentativa: j.numero_tentativa, resultado_binario: resultado.data };
      });
      if (ordem.status === "AGUARDANDO" && armadas.length) throw new ErroApuracao("Há armadas em uma equipe que ainda aguarda chamada.");
      let proximo: ReturnType<typeof resolveNextPointer>;
      try {
        const avaliacao = engine.avaliarVolta(equipe.map((m) => m.competidor_id), armadas.map((a) => ({ ...a, is_superseded: 0 })), volta.numero_volta);
        avaliacoes.set(inscricao.id, avaliacao);
        proximo = resolveNextPointer(avaliacao.membros);
      }
      catch { throw new ErroApuracao("A sequência de julgamentos precisa de conferência."); }
      if (ordem.status === "NA_BRETE" && (proximo.status !== "NA_BRETE" || ordem.competidor_atual_id !== proximo.competidor_atual_id || ordem.ordem_membro_atual !== proximo.ordem_membro_atual)) throw new ErroApuracao("O ponteiro da brete precisa de conferência.");
      if (ordem.status === "CONCLUIDO" && proximo.status !== "CONCLUIDO") throw new ErroApuracao("A conclusão da equipe precisa de conferência.");
      return { inscricao_id: inscricao.id, codigo: inscricao.codigo_formacao, posicao: ordem.posicao, status: ordem.status,
        membros: equipe.map((m) => ({ competidor_id: m.competidor_id, nome: formatPublicDisplayName(m.nome, m.apelido, m.mascarar === 1, m.mascarar === 1), ordem: m.ordem })), armadas,
        ponteiro: proximo.status === "NA_BRETE" && ["NA_BRETE", "AGUARDANDO"].includes(ordem.status) ? { competidor_id: proximo.competidor_atual_id, ordem_membro: proximo.ordem_membro_atual, numero_tentativa: proximo.numero_tentativa } : null,
        conflitos_pendentes: historico.filter((j) => j.conflito === 1).length };
    });
    const dados = { ...base, volta: { id: volta.id, numero: volta.numero_volta, fase: volta.fase, forca: volta.forca,
      modalidade_id: modalidade.id, modalidade_nome: modalidade.nome, tipo_motor: modalidade.tipo_motor, regras }, fila: itens };
    if (perfil === "JURADO") return { status: 200, dados: estadoJuradoSchema.parse(dados) } as const;

    const idsEntidades = [...new Set([...fila.map(({ inscricao }) => inscricao.entidade_representada_id), ...membros.map((m) => m.entidade_id)].filter((id) => id !== null))];
    const entidades = new Map((idsEntidades.length ? await tx.select().from(entidades_tradicionalistas).where(inArray(entidades_tradicionalistas.id, idsEntidades)) : [])
      .map((e) => [e.id, { nome: e.nome, cidade_uf: `${e.cidade}/${e.uf}`, regiao: e.regiao_tradicionalista }]));
    const pulos = await tx.select({ ordem_id: audit_logs.registro_id, motivo: audit_logs.motivo, pulado_em: audit_logs.created_at }).from(audit_logs)
      .innerJoin(ordem_chamada, and(eq(ordem_chamada.id, audit_logs.registro_id), eq(ordem_chamada.volta_id, volta.id), eq(ordem_chamada.status, "PULADO")))
      .where(and(eq(audit_logs.tenant_id, sessao.tenantId), eq(audit_logs.rodeio_id, rodeio.id), eq(audit_logs.entidade_alvo, "ordem_chamada"), eq(audit_logs.acao, "PULAR_INSCRICAO"))).orderBy(desc(audit_logs.created_at));
    const entradaDescanso = (inscricaoId: string) => ({ id: inscricaoId, membros: membros.filter((m) => m.inscricao_id === inscricaoId) });
    const chamadas = fila.filter(({ ordem }) => ordem.chamado_em !== null && ["CONCLUIDO", "NA_BRETE"].includes(ordem.status))
      .sort((x, y) => (x.ordem.chamado_em ?? "").localeCompare(y.ordem.chamado_em ?? "")).map(({ inscricao }) => entradaDescanso(inscricao.id));
    const descansos = new Map(verificarDescanso(chamadas, fila.filter(({ ordem }) => ordem.status === "AGUARDANDO").map(({ inscricao }) => entradaDescanso(inscricao.id)), modalidade.intervalo_minimo_descanso)
      .map(({ id, ...descanso }) => [id, descanso]));
    const naBrete = fila.find(({ ordem }) => ordem.status === "NA_BRETE");
    const avaliacaoBrete = naBrete && avaliacoes.get(naBrete.inscricao.id);
    // O W.O. da comissão não passou pela brete: o narrador continua vendo a última armada laçada.
    const assinadas = await armadasDeWo(tx, registros.flatMap(({ id, resultado_binario }) => resultado_binario === "WO" ? [id] : []));
    const ultimo = registros.filter(({ id }) => !assinadas.has(id)).reduce<typeof registros[number] | undefined>((maior, j) => !maior || j.criado_em > maior.criado_em || (j.criado_em === maior.criado_em && j.id > maior.id) ? j : maior, undefined);
    const itemUltimo = ultimo && itens.find((item) => item.inscricao_id === ultimo.inscricao_id);
    return { status: 200, dados: estadoNarradorSchema.parse({ ...dados, cancha_nome: atual.nome, descanso_minimo: modalidade.intervalo_minimo_descanso,
      insight: avaliacaoBrete ? buildNarratorInsight(avaliacaoBrete) : null,
      fila: fila.map(({ ordem, inscricao }, i) => {
        const item = itens[i];
        const pulo = pulos.find((registro) => registro.ordem_id === ordem.id);
        return { ...item, nome_equipe: inscricao.nome_equipe, entidade: inscricao.entidade_representada_id ? entidades.get(inscricao.entidade_representada_id) ?? null : null,
          membros: item?.membros.map((membro) => {
            const cadastro = membros.find((m) => m.inscricao_id === inscricao.id && m.competidor_id === membro.competidor_id);
            return { ...membro, cavalo: cadastro?.cavalo ?? null, entidade: cadastro?.entidade_id ? entidades.get(cadastro.entidade_id) ?? null : null };
          }), descanso: descansos.get(inscricao.id) ?? null, pulo: pulo ? { motivo: pulo.motivo, pulado_em: pulo.pulado_em } : null };
      }),
      ultimo_lancamento: ultimo ? { julgamento_id: ultimo.id, inscricao_id: ultimo.inscricao_id, codigo: itemUltimo?.codigo, competidor_nome: itemUltimo?.membros.find((m) => m.competidor_id === ultimo.competidor_id)?.nome,
        numero_tentativa: ultimo.numero_tentativa, resultado_binario: ultimo.resultado_binario, registrado_em: ultimo.criado_em,
        situacao: ultimo.conflito === 1 ? "CONFLITO" : ultimo.is_superseded === 0 ? "ATIVO" : ultimo.substituido_por ? "SUBSTITUIDO" : "DESFEITO", positivas_equipe: avaliacoes.get(ultimo.inscricao_id)?.positivas } : null }) } as const;
  }));
}
