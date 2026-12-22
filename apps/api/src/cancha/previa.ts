import { createHash } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { jsonValueSchema, previaHomologacaoSchema, resultadoBinarioSchema, tiroDeLacoConfigSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { JsonValue, PreviaHomologacao } from "@gestao-campeira/contracts";
import { avaliarMataMata, TiroDeLacoEngine, VacaParadaEngine } from "@gestao-campeira/engines";
import type { Armada, AvaliacaoVolta } from "@gestao-campeira/engines";
import { canchas, competidores, inscricao_membros, inscricoes, julgamentos, modalidades, openDatabase, ordem_chamada, voltas_baterias } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { obterHomologacao, possuiHomologacao } from "../voltas/evidencia.js";
import { calcularDesfecho } from "./desfecho.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type ContextoPrevia = { voltaId: string; canchaId: string; rodeioId: string; tenantId: string };

// Ordenação por código, independente do locale instalado no Hub ou na nuvem.
function serializarPrevia(valor: JsonValue): string {
  if (Array.isArray(valor)) return `[${valor.map(serializarPrevia).join(",")}]`;
  if (valor !== null && typeof valor === "object") {
    const entradas = Object.entries(valor).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return `{${entradas.map(([chave, item]) => `${JSON.stringify(chave)}:${serializarPrevia(item)}`).join(",")}}`;
  }
  return JSON.stringify(valor);
}

export async function calcularPrevia(tx: Transacao, contexto: ContextoPrevia) {
  const [volta] = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.id, contexto.voltaId), eq(voltas_baterias.cancha_id, contexto.canchaId), eq(voltas_baterias.tenant_id, contexto.tenantId)));
  if (!volta) return { status: 404, erro: "Volta não encontrada." } as const;
  const [modalidade] = await tx.select().from(modalidades).where(and(eq(modalidades.id, volta.modalidade_id), eq(modalidades.tenant_id, contexto.tenantId), eq(modalidades.rodeio_id, contexto.rodeioId)));
  if (!modalidade || !["TIRO_DE_LACO", "VACA_PARADA"].includes(modalidade.tipo_motor)) return { status: 409, erro: "Motor esportivo indisponível para esta modalidade." } as const;
  let config: z.infer<typeof tiroDeLacoConfigSchema>;
  try { config = tiroDeLacoConfigSchema.parse(JSON.parse(modalidade.config_regras_json)); }
  catch { return { status: 409, erro: "Configuração esportiva inválida." } as const; }
  if (config.modo_avaliacao !== modalidade.modo_avaliacao) return { status: 409, erro: "Modo de avaliação divergente da configuração." } as const;
  const engine = modalidade.tipo_motor === "VACA_PARADA" ? new VacaParadaEngine(config) : new TiroDeLacoEngine(config);
  const fila = await tx.select({ linha: ordem_chamada, inscricao: inscricoes }).from(ordem_chamada)
    .innerJoin(inscricoes, eq(inscricoes.id, ordem_chamada.inscricao_id)).where(and(eq(ordem_chamada.volta_id, volta.id), eq(inscricoes.tenant_id, contexto.tenantId), eq(inscricoes.rodeio_id, contexto.rodeioId), eq(inscricoes.modalidade_id, modalidade.id))).orderBy(asc(ordem_chamada.posicao));
  const linhasDaVolta = await tx.select({ id: ordem_chamada.id }).from(ordem_chamada).where(eq(ordem_chamada.volta_id, volta.id));
  if (linhasDaVolta.length !== fila.length) return { status: 409, erro: "A ordem de chamada contém inscrição fora do escopo da volta." } as const;
  const historico = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, modalidade.id), eq(voltas_baterias.tenant_id, contexto.tenantId), eq(voltas_baterias.fase, "CLASSIFICATORIA"), eq(voltas_baterias.status, "HOMOLOGADA"))).orderBy(asc(voltas_baterias.numero_volta));
  const resultados = [];
  const evidencias: unknown[] = [];
  for (const { linha, inscricao } of fila) {
    const membros = await tx.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricao.id)).orderBy(asc(inscricao_membros.ordem_na_equipe));
    if (membros.length !== modalidade.tamanho_equipe || membros.some((m, i) => m.ordem_na_equipe !== i + 1)) return { status: 409, erro: "Equipe com formação inconsistente." } as const;
    // Quem tem cadastro com ids diferentes no Hub e na nuvem é a mesma pessoa: a evidência usa o vínculo com a equipe, igual nos dois.
    const { competidor_atual_id: _atual, ...ordem } = linha;
    const vinculos = new Map(membros.map((m) => [m.competidor_id, m.id]));
    evidencias.push({ inscricao_id: inscricao.id, categoria_id: inscricao.categoria_id, status_pagamento: inscricao.status_pagamento,
      eliminado: inscricao.eliminado, forca_atribuida: inscricao.forca_atribuida, is_recompra: inscricao.is_recompra,
      inscricao_origem_id: inscricao.inscricao_origem_id, ordem,
      membros: membros.map((m) => ({ membro_id: m.id, ordem_na_equipe: m.ordem_na_equipe })) });
    const consultar = async (voltaId: string, numero: number): Promise<{ avaliacao: AvaliacaoVolta; conflitos: number }> => {
      const registros = await tx.select().from(julgamentos).where(and(eq(julgamentos.volta_id, voltaId), eq(julgamentos.inscricao_id, inscricao.id))).orderBy(asc(julgamentos.id));
      evidencias.push({ volta_id: voltaId, inscricao_id: inscricao.id, registros: registros.map((j) => ({ id: j.id, membro_id: vinculos.get(j.competidor_id) ?? null,
        numero_tentativa: j.numero_tentativa, resultado_binario: j.resultado_binario, is_superseded: j.is_superseded,
        superseded_by: j.superseded_by, conflict_review_required: j.conflict_review_required })) });
      const ativos: Armada[] = registros.filter((j) => j.is_superseded === 0).map((j) => ({ competidor_id: j.competidor_id, numero_tentativa: j.numero_tentativa, resultado_binario: resultadoBinarioSchema.parse(j.resultado_binario), is_superseded: 0 }));
      return { avaliacao: engine.avaliarVolta(membros.map((m) => m.competidor_id), ativos, numero), conflitos: registros.filter((j) => j.conflict_review_required === 1).length };
    };
    try {
      const atual = await consultar(volta.id, volta.numero_volta);
      const anteriores: AvaliacaoVolta[] = [];
      let conflitos = atual.conflitos;
      let historicoCompleto = false;
      const historicoObrigatorio = config.modo_avaliacao === "ACUMULATIVO_FORCAS" && volta.fase === "CLASSIFICATORIA" && volta.numero_volta === config.voltas_classificatorias;
      if (config.modo_avaliacao === "ACUMULATIVO_FORCAS" && volta.fase === "CLASSIFICATORIA") {
        const voltas = historico.filter((item) => item.numero_volta < volta.numero_volta);
        historicoCompleto = volta.numero_volta === config.voltas_classificatorias && voltas.length === volta.numero_volta - 1
          && voltas.every((item, i) => item.numero_volta === i + 1);
      if (historicoCompleto) {
        for (const anterior of voltas) {
          if (!await possuiHomologacao(tx, anterior, contexto.rodeioId)) { historicoCompleto = false; break; }
        }
      }
        if (historicoCompleto) {
          for (const anterior of voltas) {
            evidencias.push({ volta_id: anterior.id, homologada_por: anterior.homologada_por, homologada_por_pin_em: anterior.homologada_por_pin_em });
            const apuracao = await consultar(anterior.id, anterior.numero_volta);
            anteriores.push(apuracao.avaliacao);
            conflitos += apuracao.conflitos;
          }
        }
      }
      const historicoPendente = historicoObrigatorio && (!historicoCompleto || anteriores.some((item) => !item.concluida));
      const forcaSugerida = historicoCompleto && conflitos === 0 ? engine.sugerirForca([...anteriores, atual.avaliacao]) : null;
      const situacaoForca = historicoObrigatorio && !historicoPendente && conflitos === 0 && atual.avaliacao.concluida ? (forcaSugerida ? "CLASSIFICADA_EM_FORCA" : "SEM_FORCA") : null;
      resultados.push({ inscricao_id: inscricao.id, codigo_formacao: inscricao.codigo_formacao, posicao: linha.posicao, status: linha.status,
        positivas: atual.avaliacao.positivas, concluida: atual.avaliacao.concluida, classificacao_sugerida: atual.avaliacao.classificacao,
        forca_sugerida: forcaSugerida, situacao_forca_sugerida: situacaoForca, conflitos_pendentes: conflitos, historico_pendente: historicoPendente });
    } catch { return { status: 409, erro: "A sequência de armadas exige conferência." } as const; }
  }
  const dados = { volta_id: volta.id, status: volta.status, modo_avaliacao: config.modo_avaliacao, resultados,
    pronta_para_conferencia: resultados.length > 0 && resultados.every((item) => item.status === "CONCLUIDO" && item.concluida && item.conflitos_pendentes === 0 && !item.historico_pendente) };
  // Sugestão apenas: publicar o resultado depende de homologação humana e PIN.
  const apuracaoFinal = dados.pronta_para_conferencia && ["FORCA_FINAL", "MATA_MATA"].includes(volta.fase)
    && config.desempate === "MATA_MATA_MORTE_SUBITA" && resultados.length >= 2
    ? avaliarMataMata(resultados.map(({ inscricao_id, positivas }) => ({ inscricao_id, positivas }))) : null;
  let resultadoHomologado: { campeao_inscricao_id: string; forca: string | null; homologado_em: string } | null = null;
  if (volta.status === "HOMOLOGADA" && volta.homologada_por_pin_em) {
    const evidencia = await obterHomologacao(tx, volta, contexto.rodeioId);
    if (evidencia?.valor_novo_json) {
      try {
        const registro = z.object({ campeao_inscricao_id: uuidV7Schema, forca: z.string().nullable(), apuracao_final: z.object({ status: z.literal("CAMPEAO_DEFINIDO"), finalistas: z.tuple([uuidV7Schema]) }) }).safeParse(JSON.parse(evidencia.valor_novo_json));
        if (registro.success && registro.data.forca === volta.forca && registro.data.apuracao_final.finalistas[0] === registro.data.campeao_inscricao_id)
          resultadoHomologado = { campeao_inscricao_id: registro.data.campeao_inscricao_id, forca: registro.data.forca, homologado_em: volta.homologada_por_pin_em };
      } catch { /* Evidência inválida não é apresentada como resultado homologado. */ }
    }
  }
  // O campo de apresentação é derivado dos dados já versionados e fica fora do hash.
  const dadosVersionados = { ...dados, resultados: resultados.map(({ situacao_forca_sugerida: _situacao, ...item }) => item) };
  const versao = createHash("sha256").update(serializarPrevia(jsonValueSchema.parse(["gestao-campeira-previa-v2", { dados: dadosVersionados, config, fase: volta.fase, numero_volta: volta.numero_volta, evidencias }]))).digest("hex");
  return { status: 200, dados: { ...dados, apuracao_final_sugerida: apuracaoFinal, resultado_homologado: resultadoHomologado, versao } } as const;
}

/** Nomes de quem aparece na conferência. Na final que ainda não foi sorteada só o desfecho diz quais são as equipes. */
async function nomearEquipes(tx: Transacao, ids: readonly string[], tenantId: string): Promise<PreviaHomologacao["equipes"]> {
  const linhas = await tx.select({ id: inscricoes.id, codigo: inscricoes.codigo_formacao, nome: competidores.nome }).from(inscricoes)
    .innerJoin(inscricao_membros, eq(inscricao_membros.inscricao_id, inscricoes.id)).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id))
    .where(and(inArray(inscricoes.id, [...ids]), eq(inscricoes.tenant_id, tenantId))).orderBy(asc(inscricoes.codigo_formacao), asc(inscricao_membros.ordem_na_equipe));
  const equipes = new Map<string, PreviaHomologacao["equipes"][number]>();
  for (const { id, codigo, nome } of linhas) {
    const equipe = equipes.get(id) ?? { inscricao_id: id, codigo_formacao: codigo, integrantes: [] };
    equipe.integrantes.push(nome); equipes.set(id, equipe);
  }
  return [...equipes.values()];
}

export function registrarPrevia(api: FastifyInstance, banco: Banco): void {
  api.get("/api/v1/canchas/:canchaId/voltas/:voltaId/previa-homologacao", async (request, reply) => {
    const params = z.strictObject({ canchaId: uuidV7Schema, voltaId: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Confira os dados da volta." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const sessao = await exigirSessao(banco, request, ["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"], cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const resultado = await banco.transaction(async (tx) => {
      const previa = await calcularPrevia(tx, { voltaId: params.data.voltaId, canchaId: cancha.id, rodeioId: cancha.rodeio_id, tenantId: sessao.tenantId });
      if ("erro" in previa) return previa;
      const [linha] = await tx.select({ volta: voltas_baterias, regras: modalidades.config_regras_json }).from(voltas_baterias).innerJoin(modalidades, eq(modalidades.id, voltas_baterias.modalidade_id)).where(eq(voltas_baterias.id, params.data.voltaId));
      // A prévia só chega aqui com a configuração já validada.
      const desfecho = linha ? await calcularDesfecho(tx, linha.volta, tiroDeLacoConfigSchema.parse(JSON.parse(linha.regras)), previa.dados, cancha.rodeio_id) : null;
      const citadas = new Set([...previa.dados.resultados.map(({ inscricao_id }) => inscricao_id), ...(desfecho?.inscricoes ?? []), ...(previa.dados.resultado_homologado ? [previa.dados.resultado_homologado.campeao_inscricao_id] : [])]);
      return { status: 200, dados: previaHomologacaoSchema.parse({ ...previa.dados, desfecho_sugerido: desfecho, equipes: await nomearEquipes(tx, [...citadas], sessao.tenantId) }) } as const;
    });
    if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
    return reply.header("cache-control", "no-store").send(resultado.dados);
  });
}
