import { and, asc, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { estadoJuradoSchema, formatPublicDisplayName, resultadoBinarioSchema, tiroDeLacoConfigSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { resolveNextPointer, TiroDeLacoEngine, VacaParadaEngine } from "@gestao-campeira/engines";
import { canchas, competidores, inscricao_membros, inscricoes, julgamentos, local_event_store, modalidades, openDatabase, ordem_chamada, rodeios, tenants, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { ErroApuracao } from "./apurar.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];

// Retrato interno, consistente e sem documentos de identificação; não concede autoridade ao tablet.
export function registrarEstadoJurado(api: FastifyInstance, banco: Banco): void {
  registrarEstadoCancha(api, banco, "JURADO");
}
export function registrarEstadoNarrador(api: FastifyInstance, banco: Banco): void {
  registrarEstadoCancha(api, banco, "NARRADOR");
}
function registrarEstadoCancha(api: FastifyInstance, banco: Banco, perfil: "JURADO" | "NARRADOR"): void {
  const papeis = perfil === "JURADO" ? ["JUIZ", "JUIZ_CHEFE"] as const : ["NARRADOR", "DIRETOR_CAMPEIRO"] as const;
  const rota = perfil === "JURADO" ? "estado-jurado" : "estado-narrador";
  api.get(`/api/v1/canchas/:canchaId/${rota}`, async (request, reply) => {
    const params = z.strictObject({ canchaId: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Cancha inválida." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const sessao = await exigirSessao(banco, request, papeis, cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: "Cancha não encontrada." });
    try {
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [ator] = await tx.select({ papel: usuarios.role }).from(usuarios).innerJoin(tenants, eq(tenants.id, usuarios.tenant_id))
          .where(and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1), eq(tenants.ativo, 1)));
        if (!ator || ator.papel !== sessao.papel || !papeis.some(papel => papel === ator.papel)) return { status: 403, erro: "Usuário sem autorização para consultar esta cancha." } as const;
        const [atual] = await tx.select().from(canchas).where(and(eq(canchas.id, cancha.id), eq(canchas.tenant_id, sessao.tenantId), eq(canchas.rodeio_id, cancha.rodeio_id), eq(canchas.ativa, 1)));
        const [rodeio] = await tx.select({ id: rodeios.id }).from(rodeios).where(and(eq(rodeios.id, cancha.rodeio_id), eq(rodeios.tenant_id, sessao.tenantId), eq(rodeios.status, "EM_ANDAMENTO")));
        if (!atual || !rodeio) return { status: 409, erro: "A cancha ou o rodeio não estão em operação." } as const;
        const [cursor] = await tx.select({ seq: sql<number>`coalesce(max(${local_event_store.seq}), 0)` }).from(local_event_store)
          .where(and(eq(local_event_store.tenant_id, sessao.tenantId), eq(local_event_store.rodeio_id, rodeio.id), eq(local_event_store.cancha_id, cancha.id)));
        const base = { tenant_id: sessao.tenantId, rodeio_id: rodeio.id, usuario_id: sessao.actorId, cancha_id: cancha.id, cursor_seq: Number(cursor?.seq ?? 0), gerado_em: new Date().toISOString() };
        if (!atual.volta_ativa_id) return { status: 200, dados: estadoJuradoSchema.parse({ ...base, volta: null, fila: [] }) } as const;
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
        const membros = await tx.select({ inscricao_id: inscricao_membros.inscricao_id, competidor_id: competidores.id, nome: competidores.nome, apelido: competidores.apelido_cancha, mascarar: competidores.mascarar_nome_publico, ordem: inscricao_membros.ordem_na_equipe }).from(ordem_chamada)
          .innerJoin(inscricao_membros, eq(inscricao_membros.inscricao_id, ordem_chamada.inscricao_id)).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id))
          .where(eq(ordem_chamada.volta_id, volta.id)).orderBy(asc(ordem_chamada.posicao), asc(inscricao_membros.ordem_na_equipe));
        const registros = await tx.select({ inscricao_id: julgamentos.inscricao_id, competidor_id: julgamentos.competidor_id, numero_tentativa: julgamentos.numero_tentativa,
          resultado_binario: julgamentos.resultado_binario, is_superseded: julgamentos.is_superseded, conflito: julgamentos.conflict_review_required }).from(julgamentos)
          .where(and(eq(julgamentos.volta_id, volta.id), eq(julgamentos.tenant_id, sessao.tenantId), eq(julgamentos.rodeio_id, rodeio.id), eq(julgamentos.cancha_id, cancha.id)))
          .orderBy(asc(julgamentos.numero_tentativa), asc(julgamentos.created_at), asc(julgamentos.id));
        const [totalJulgamentos] = await tx.select({ quantidade: sql<number>`count(*)` }).from(julgamentos).where(eq(julgamentos.volta_id, volta.id));
        if (Number(totalJulgamentos?.quantidade ?? 0) !== registros.length || registros.some((registro) => !fila.some(({ inscricao }) => inscricao.id === registro.inscricao_id))) throw new ErroApuracao("Há julgamento fora da fila ou do escopo da cancha.");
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
          try { proximo = resolveNextPointer(engine.avaliarVolta(equipe.map((m) => m.competidor_id), armadas.map((a) => ({ ...a, is_superseded: 0 })), volta.numero_volta).membros); }
          catch { throw new ErroApuracao("A sequência de julgamentos precisa de conferência."); }
          if (ordem.status === "NA_BRETE" && (proximo.status !== "NA_BRETE" || ordem.competidor_atual_id !== proximo.competidor_atual_id || ordem.ordem_membro_atual !== proximo.ordem_membro_atual)) throw new ErroApuracao("O ponteiro da brete precisa de conferência.");
          if (ordem.status === "CONCLUIDO" && proximo.status !== "CONCLUIDO") throw new ErroApuracao("A conclusão da equipe precisa de conferência.");
          return { inscricao_id: inscricao.id, codigo: inscricao.codigo_formacao, posicao: ordem.posicao, status: ordem.status,
            membros: equipe.map((m) => ({ competidor_id: m.competidor_id, nome: formatPublicDisplayName(m.nome, m.apelido, m.mascarar === 1, m.mascarar === 1), ordem: m.ordem })), armadas,
            ponteiro: proximo.status === "NA_BRETE" && ["NA_BRETE", "AGUARDANDO"].includes(ordem.status) ? { competidor_id: proximo.competidor_atual_id, ordem_membro: proximo.ordem_membro_atual, numero_tentativa: proximo.numero_tentativa } : null,
            conflitos_pendentes: historico.filter((j) => j.conflito === 1).length };
        });
        const dados = estadoJuradoSchema.parse({ ...base, volta: { id: volta.id, numero: volta.numero_volta, fase: volta.fase, forca: volta.forca,
          modalidade_id: modalidade.id, modalidade_nome: modalidade.nome, tipo_motor: modalidade.tipo_motor, regras }, fila: itens });
        return { status: 200, dados } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
      return reply.header("cache-control", "no-store").send(resultado.dados);
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      throw erro;
    }
  });
}
