import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { gestaoctgSalvoSchema, minhaEntidadeSchema, pararLacadoresSchema, trazerLacadoresSchema } from "@gestao-campeira/contracts";
import { ligacoes_gestaoctg, tenants, usuarios } from "@gestao-campeira/db";
import type { GestaoCtgAdapter } from "../adapters/gestaoctg.js";
import type { Pagamentos } from "../adapters/index.js";
import { exigirSessao } from "../auth/sessao.js";
import { apresentarRecebimento } from "../financeiro/recebimento.js";
import { auditarEntidade } from "../plataforma/auditoria.js";
import { camposInvalidos, comRecibo, ErroCadastro, responderErro, semDetalhe, versaoSeguinte } from "../rodeios/mutacao.js";
import type { Banco, Transacao } from "../rodeios/mutacao.js";
import { criarAtualizacaoLacadores } from "./lacadores.js";
import { apresentarGestaoCtg, lerLigacao, retirarLacadores } from "./ligacao.js";

type Contexto = { tx: Transacao; tenantId: string; actorId: string; agora: string };

/** O que o patrão vê e decide sobre o próprio CTG, fora de um rodeio. */
export function registrarMinhaEntidade(api: FastifyInstance, banco: Banco, gestaoctg: GestaoCtgAdapter | undefined, pagamentos: Pagamentos | undefined): void {
  const atualizacao = gestaoctg && criarAtualizacaoLacadores(banco, gestaoctg, () => { api.log.error("Falha ao atualizar os laçadores do GestãoCTG"); });
  if (atualizacao) {
    api.addHook("onReady", () => { atualizacao.pedir(); });
    api.addHook("preClose", () => atualizacao.parar());
  }
  const disponivel = gestaoctg !== undefined;

  api.get("/api/v1/entidade", async (request, reply) => {
    const { tenantId } = await exigirSessao(banco, request, ["PATRAO"]);
    const dados = await banco.transaction(async (tx) => {
      const [entidade] = await tx.select({ nome_entidade: tenants.nome_entidade, cidade: tenants.cidade, uf: tenants.uf }).from(tenants).where(eq(tenants.id, tenantId));
      return { ...entidade, gestaoctg: await apresentarGestaoCtg(tx, tenantId, disponivel), recebimento: await apresentarRecebimento(tx, tenantId, pagamentos) };
    });
    return reply.header("cache-control", "no-store").send(minhaEntidadeSchema.parse(dados));
  });

  function mutacao<E extends { client_mutation_id: string }>(acao: string, formato: z.ZodType<E>, aplicar: (contexto: Contexto, entrada: E) => Promise<void>): void {
    api.post(`/api/v1/entidade/lacadores/${acao}`, { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
      const { tenantId, actorId } = await exigirSessao(banco, request, ["PATRAO"]);
      const corpo = formato.safeParse(request.body, semDetalhe);
      if (!corpo.success) return reply.code(422).send(camposInvalidos(corpo.error));
      try {
        const dados = await comRecibo(banco, { client_mutation_id: corpo.data.client_mutation_id, tenantId, resumo: [`${acao}-lacadores`, actorId, corpo.data], resultado: gestaoctgSalvoSchema }, async (tx, agora) => {
          const [patrao] = await tx.select({ id: usuarios.id }).from(usuarios).where(and(eq(usuarios.id, actorId), eq(usuarios.tenant_id, tenantId), eq(usuarios.ativo, 1), eq(usuarios.role, "PATRAO")));
          if (!patrao) throw new ErroCadastro(403, "Seu perfil não tem mais acesso a esta operação.");
          await aplicar({ tx, tenantId, actorId, agora }, corpo.data);
          return { gestaoctg: await apresentarGestaoCtg(tx, tenantId, disponivel) };
        });
        atualizacao?.pedir();
        return reply.header("cache-control", "no-store").send(dados);
      } catch (erro) { return responderErro(reply, erro); }
    });
  }

  mutacao("trazer", trazerLacadoresSchema, async ({ tx, tenantId, actorId, agora }) => {
    if (!disponivel) throw new ErroCadastro(409, "A ligação com o GestãoCTG não está ativada nesta instalação.");
    const ligacao = await lerLigacao(tx, tenantId);
    if (!ligacao) throw new ErroCadastro(409, "Este CTG ainda não está ligado ao GestãoCTG. Peça a ligação à administração do sistema.");
    const pedido = { lacadores_pedido_em: ligacao.lacadores_tentado_em ? versaoSeguinte(ligacao.lacadores_tentado_em, agora) : agora };
    if (ligacao.lacadores_autorizado_em) { await tx.update(ligacoes_gestaoctg).set(pedido).where(eq(ligacoes_gestaoctg.tenant_id, tenantId)); return; }
    await tx.update(ligacoes_gestaoctg).set({ ...pedido, lacadores_autorizado_por: actorId, lacadores_autorizado_em: agora }).where(eq(ligacoes_gestaoctg.tenant_id, tenantId));
    await auditarEntidade(tx, { tenantId, autor: { origem: "ENTIDADE", actorId }, agora, entidade: "ligacoes_gestaoctg", id: tenantId, acao: "TRAZER_LACADORES", motivo: "O patrão liberou nome, CPF, nascimento e gênero dos laçadores para o balcão.",
      anterior: null, novo: { ctg_no_gestaoctg: ligacao.ctg_nome, codigo_no_gestaoctg: ligacao.ctg_id } });
  });
  mutacao("parar", pararLacadoresSchema, async ({ tx, tenantId, actorId, agora }, { motivo }) => {
    const ligacao = await lerLigacao(tx, tenantId);
    if (!ligacao?.lacadores_autorizado_em) throw new ErroCadastro(409, "Os laçadores do GestãoCTG já não estão neste sistema.");
    await retirarLacadores(tx, tenantId);
    await auditarEntidade(tx, { tenantId, autor: { origem: "ENTIDADE", actorId }, agora, entidade: "ligacoes_gestaoctg", id: tenantId, acao: "PARAR_LACADORES", motivo, anterior: { lacadores: ligacao.lacadores_total }, novo: { lacadores: 0 } });
  });
}
