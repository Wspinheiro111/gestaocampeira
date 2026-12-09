import { and, asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { resultadoBinarioSchema, tiroDeLacoConfigSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { TiroDeLacoEngine, VacaParadaEngine } from "@gestao-campeira/engines";
import type { Armada, AvaliacaoVolta } from "@gestao-campeira/engines";
import { canchas, inscricao_membros, inscricoes, julgamentos, modalidades, openDatabase, ordem_chamada, voltas_baterias } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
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
      const [volta] = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.id, params.data.voltaId), eq(voltas_baterias.cancha_id, cancha.id), eq(voltas_baterias.tenant_id, sessao.tenantId)));
      if (!volta) return { status: 404, erro: "Volta não encontrada." } as const;
      const [modalidade] = await tx.select().from(modalidades).where(and(eq(modalidades.id, volta.modalidade_id), eq(modalidades.tenant_id, sessao.tenantId), eq(modalidades.rodeio_id, cancha.rodeio_id)));
      if (!modalidade || !["TIRO_DE_LACO", "VACA_PARADA"].includes(modalidade.tipo_motor)) return { status: 409, erro: "Motor esportivo indisponível para esta modalidade." } as const;
      let config: z.infer<typeof tiroDeLacoConfigSchema>;
      try { config = tiroDeLacoConfigSchema.parse(JSON.parse(modalidade.config_regras_json)); }
      catch { return { status: 409, erro: "Configuração esportiva inválida." } as const; }
      if (config.modo_avaliacao !== modalidade.modo_avaliacao) return { status: 409, erro: "Modo de avaliação divergente da configuração." } as const;
      const engine = modalidade.tipo_motor === "VACA_PARADA" ? new VacaParadaEngine(config) : new TiroDeLacoEngine(config);
      const fila = await tx.select({ linha: ordem_chamada, inscricao: inscricoes }).from(ordem_chamada)
        .innerJoin(inscricoes, eq(inscricoes.id, ordem_chamada.inscricao_id)).where(and(eq(ordem_chamada.volta_id, volta.id), eq(inscricoes.tenant_id, sessao.tenantId), eq(inscricoes.rodeio_id, cancha.rodeio_id), eq(inscricoes.modalidade_id, modalidade.id))).orderBy(asc(ordem_chamada.posicao));
      const historico = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, modalidade.id), eq(voltas_baterias.tenant_id, sessao.tenantId), eq(voltas_baterias.fase, "CLASSIFICATORIA"), eq(voltas_baterias.status, "HOMOLOGADA"))).orderBy(asc(voltas_baterias.numero_volta));
      const resultados = [];
      for (const { linha, inscricao } of fila) {
        const membros = await tx.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricao.id)).orderBy(asc(inscricao_membros.ordem_na_equipe));
        if (membros.length !== modalidade.tamanho_equipe || membros.some((m, i) => m.ordem_na_equipe !== i + 1)) return { status: 409, erro: "Equipe com formação inconsistente." } as const;
        const consultar = async (voltaId: string, numero: number): Promise<{ avaliacao: AvaliacaoVolta; conflitos: number }> => {
          const registros = await tx.select().from(julgamentos).where(and(eq(julgamentos.volta_id, voltaId), eq(julgamentos.inscricao_id, inscricao.id)));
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
                const apuracao = await consultar(anterior.id, anterior.numero_volta);
                anteriores.push(apuracao.avaliacao);
                conflitos += apuracao.conflitos;
              }
            }
          }
          const historicoPendente = historicoObrigatorio && (!historicoCompleto || anteriores.some((item) => !item.concluida));
          resultados.push({ inscricao_id: inscricao.id, codigo_formacao: inscricao.codigo_formacao, posicao: linha.posicao, status: linha.status,
            positivas: atual.avaliacao.positivas, concluida: atual.avaliacao.concluida, classificacao_sugerida: atual.avaliacao.classificacao,
            forca_sugerida: historicoCompleto && conflitos === 0 ? engine.sugerirForca([...anteriores, atual.avaliacao]) : null, conflitos_pendentes: conflitos, historico_pendente: historicoPendente });
        } catch { return { status: 409, erro: "A sequência de armadas exige conferência." } as const; }
      }
      return { status: 200, dados: { volta_id: volta.id, status: volta.status, modo_avaliacao: config.modo_avaliacao, resultados,
        pronta_para_conferencia: resultados.length > 0 && resultados.every((item) => item.status === "CONCLUIDO" && item.concluida && item.conflitos_pendentes === 0 && !item.historico_pendente) } } as const;
    });
    if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
    return reply.header("cache-control", "no-store").send(resultado.dados);
  });
}
