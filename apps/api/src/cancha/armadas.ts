import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { armadasVoltaSchema, resultadoBinarioSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { ArmadasVolta } from "@gestao-campeira/contracts";
import { audit_logs, canchas, competidores, inscricao_membros, inscricoes, julgamentos, openDatabase, ordem_chamada, rodeios, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const statusSchema = armadasVoltaSchema.shape.equipes.element.shape.status;

/** Tudo o que foi lançado em uma volta, para a comissão achar a armada que precisa de revisão. */
export function registrarArmadas(api: FastifyInstance, banco: Banco): void {
  api.get("/api/v1/canchas/:canchaId/voltas/:voltaId/armadas", async (request, reply) => {
    const params = z.strictObject({ canchaId: uuidV7Schema, voltaId: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Confira os dados da volta." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [local] = await banco.select({ cancha: canchas, status: rodeios.status }).from(canchas).innerJoin(rodeios, eq(rodeios.id, canchas.rodeio_id)).where(eq(canchas.id, params.data.canchaId));
    if (!local) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const { cancha } = local;
    const sessao = await exigirSessao(banco, request, ["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"], cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const dados = await banco.transaction(async (tx): Promise<ArmadasVolta | null> => {
      const [volta] = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.id, params.data.voltaId), eq(voltas_baterias.cancha_id, cancha.id), eq(voltas_baterias.tenant_id, sessao.tenantId)));
      if (!volta) return null;
      const fila = await tx.select({ linha: ordem_chamada, codigo: inscricoes.codigo_formacao }).from(ordem_chamada).innerJoin(inscricoes, eq(inscricoes.id, ordem_chamada.inscricao_id))
        .where(and(eq(ordem_chamada.volta_id, volta.id), eq(inscricoes.tenant_id, sessao.tenantId), eq(inscricoes.rodeio_id, cancha.rodeio_id))).orderBy(asc(ordem_chamada.posicao));
      const membros = await tx.select({ inscricao_id: inscricao_membros.inscricao_id, competidor_id: competidores.id, nome: competidores.nome }).from(inscricao_membros)
        .innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id)).innerJoin(ordem_chamada, eq(ordem_chamada.inscricao_id, inscricao_membros.inscricao_id))
        .where(eq(ordem_chamada.volta_id, volta.id)).orderBy(asc(inscricao_membros.ordem_na_equipe));
      const registros = await tx.select({ armada: julgamentos, juiz: usuarios.nome }).from(julgamentos).leftJoin(usuarios, eq(usuarios.id, julgamentos.juiz_id)).where(eq(julgamentos.volta_id, volta.id)).orderBy(asc(julgamentos.numero_tentativa), asc(julgamentos.created_at));
      const revisoes = await tx.select({ novo: audit_logs.valor_novo_json }).from(audit_logs).innerJoin(julgamentos, eq(julgamentos.id, audit_logs.registro_id)).where(and(eq(julgamentos.volta_id, volta.id), eq(audit_logs.acao, "REVISAR_JULGAMENTO")));
      const decisoes = await tx.select({ ordem_id: audit_logs.registro_id, acao: audit_logs.acao, motivo: audit_logs.motivo, em: audit_logs.created_at, responsavel: usuarios.nome }).from(audit_logs)
        .innerJoin(ordem_chamada, eq(ordem_chamada.id, audit_logs.registro_id)).innerJoin(usuarios, eq(usuarios.id, audit_logs.usuario_id))
        .where(and(eq(ordem_chamada.volta_id, volta.id), eq(audit_logs.entidade_alvo, "ordem_chamada"), inArray(audit_logs.acao, ["PULAR_INSCRICAO", "DECLARAR_WO"]))).orderBy(desc(audit_logs.created_at));
      const decisao = (ordemId: string, acao: "PULAR_INSCRICAO" | "DECLARAR_WO") => {
        const registro = decisoes.find((item) => item.ordem_id === ordemId && item.acao === acao);
        return registro ? { motivo: registro.motivo, em: registro.em, responsavel: registro.responsavel } : null;
      };
      const substitutos = new Set(revisoes.map(({ novo }) => z.object({ julgamento_id: uuidV7Schema }).parse(JSON.parse(novo ?? "{}")).julgamento_id));
      const armadas = registros.flatMap(({ armada, juiz }) => {
        const resultado = resultadoBinarioSchema.safeParse(armada.resultado_binario);
        return resultado.success ? [{ ...armada, exibicao: { julgamento_id: armada.id, resultado: resultado.data, juiz, registrada_em: armada.occurred_at } }] : [];
      });
      return {
        volta_id: volta.id, revisavel: volta.status === "EM_ANDAMENTO" && cancha.volta_ativa_id === volta.id && local.status === "EM_ANDAMENTO",
        equipes: fila.map(({ linha, codigo }) => ({
          inscricao_id: linha.inscricao_id, codigo_formacao: codigo, posicao: linha.posicao, status: statusSchema.parse(linha.status),
          pulo: linha.status === "PULADO" ? decisao(linha.id, "PULAR_INSCRICAO") : null, wo: decisao(linha.id, "DECLARAR_WO"),
          integrantes: membros.filter(({ inscricao_id }) => inscricao_id === linha.inscricao_id).map(({ competidor_id, nome }) => {
            const doMembro = armadas.filter((item) => item.inscricao_id === linha.inscricao_id && item.competidor_id === competidor_id);
            return { competidor_id, nome, armadas: doMembro.filter((item) => item.is_superseded === 0).map((ativa) => ({
              ...ativa.exibicao, numero: ativa.numero_tentativa, revisada: substitutos.has(ativa.id),
              conflitos: doMembro.filter((item) => item.numero_tentativa === ativa.numero_tentativa && item.conflict_review_required === 1).map(({ exibicao }) => exibicao),
            })) };
          }),
        })),
      };
    });
    if (!dados) return reply.code(404).send({ erro: "Volta não encontrada." });
    return reply.header("cache-control", "no-store").send(armadasVoltaSchema.parse(dados));
  });
}
