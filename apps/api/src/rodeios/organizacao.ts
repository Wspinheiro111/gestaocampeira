import { and, asc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import {
  abrirInscricoesSchema, calculateAgeOnDate, configuracaoRodeioSchema, criarRodeioSchema, dateCivilSchema, editarRodeioSchema, modeloCobrancaSchema, rodeioConfiguradoSchema, uuidV7Schema,
} from "@gestao-campeira/contracts";
import type { RodeioCadastro, RodeioConfigurado } from "@gestao-campeira/contracts";
import { canchas, categorias, competidores, inscricao_membros, inscricoes, modalidades, rodeios, tenants } from "@gestao-campeira/db";
import { servidorErp } from "../adapters/erp.js";
import { exigirSessao } from "../auth/sessao.js";
import { configuracaoMidia } from "../midia/configuracao.js";
import { auditar, campo, camposInvalidos, comRecibo, ErroCadastro, hojeEmBrasilia, PAPEIS_CADASTRO, registrarMutacao, responderErro, semDetalhe, versaoSeguinte } from "./mutacao.js";
import type { Banco, Contexto, Leitor, Transacao } from "./mutacao.js";
import { listarPatrocinadores } from "./patrocinadores.js";

const resultadoRodeio = z.strictObject({ rodeio: rodeioConfiguradoSchema });

function apresentar(linha: typeof rodeios.$inferSelect): RodeioConfigurado {
  const { id, nome, slug, local_parque, cidade, uf, data_inicio, data_fim, regulamento_base, modelo_cobranca, piso_minimo_centavos, aceitar_cartao_online, cartao_cutoff_dias_antes, pix_dividido, pix_parcelas_max, cartao_parcelas_max, status, updated_at } = linha;
  return rodeioConfiguradoSchema.parse({ id, nome, slug, local_parque, cidade, uf, data_inicio, data_fim, regulamento_base, modelo_cobranca, piso_minimo_centavos, aceitar_cartao_online, cartao_cutoff_dias_antes, pix_dividido, pix_parcelas_max, cartao_parcelas_max, status,
    midia: configuracaoMidia(linha.config_midia_json), updated_at });
}
const colunas = ({ midia, ...dados }: RodeioCadastro) => ({ ...dados, config_midia_json: JSON.stringify(midia) });

async function lerRodeio(tx: Leitor, escopo: { tenantId: string; rodeioId: string }): Promise<RodeioConfigurado> {
  const [linha] = await tx.select().from(rodeios).where(and(eq(rodeios.id, escopo.rodeioId), eq(rodeios.tenant_id, escopo.tenantId)));
  if (!linha) throw new ErroCadastro(404, "Rodeio não encontrado.");
  return apresentar(linha);
}
async function exigirRodeio({ tx, tenantId, rodeioId }: Contexto, versaoEsperada: string): Promise<RodeioConfigurado> {
  const atual = await lerRodeio(tx, { tenantId, rodeioId });
  if (atual.updated_at !== versaoEsperada) throw new ErroCadastro(409, "O cadastro do rodeio foi alterado por outra pessoa. Recarregue antes de salvar.");
  return atual;
}

async function exigirSlugLivre(tx: Transacao, slug: string, rodeioId: string): Promise<void> {
  const [ocupado] = await tx.select({ id: rodeios.id }).from(rodeios).where(eq(rodeios.slug, slug));
  if (ocupado && ocupado.id !== rodeioId) throw campo("rodeio.slug", "Este endereço já é usado por outro rodeio. Escolha outro.");
}

/** Sem isto, o link público abriria sem nada para vender ou para uma data que já passou. */
async function levantarPendencias(tx: Leitor, rodeio: RodeioConfigurado, agora: string): Promise<string[]> {
  if (rodeio.status !== "RASCUNHO") return [];
  const [cancha] = await tx.select({ id: canchas.id }).from(canchas).where(and(eq(canchas.rodeio_id, rodeio.id), eq(canchas.ativa, 1))).limit(1);
  const [prova] = await tx.select({ id: modalidades.id }).from(modalidades).where(and(eq(modalidades.rodeio_id, rodeio.id), isNull(modalidades.porteira_fechada_em))).limit(1);
  return [
    ...(cancha ? [] : ["Cadastre pelo menos uma cancha."]), ...(prova ? [] : ["Cadastre pelo menos uma prova com a porteira aberta."]),
    ...(rodeio.data_inicio >= hojeEmBrasilia(agora) ? [] : ["A data de início já passou. Corrija as datas do rodeio."]),
  ];
}

/** A idade vale na data de início: mudar a data não pode deixar inscrito fora da categoria nem menor sem autorização do responsável. */
async function conferirIdades({ tx, tenantId, rodeioId }: Contexto, dataInicio: string): Promise<void> {
  const linhas = await tx.select({ codigo: inscricoes.codigo_formacao, nascimento: competidores.data_nascimento, consentimento: competidores.consentimento_lgpd_em, minima: categorias.idade_min, maxima: categorias.idade_max }).from(inscricoes)
    .innerJoin(inscricao_membros, eq(inscricao_membros.inscricao_id, inscricoes.id)).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id)).leftJoin(categorias, eq(categorias.id, inscricoes.categoria_id))
    .where(and(eq(inscricoes.rodeio_id, rodeioId), eq(inscricoes.tenant_id, tenantId), notInArray(inscricoes.status_pagamento, ["CANCELADO", "ESTORNADO"]))).orderBy(asc(inscricoes.codigo_formacao));
  const conflitos = new Set<string>();
  for (const { codigo, nascimento, consentimento, minima, maxima } of linhas) {
    if (!nascimento) continue;
    const idade = nascimento > dataInicio ? -1 : calculateAgeOnDate(nascimento, dataInicio);
    if (idade < (minima ?? 0) || idade > (maxima ?? 200) || (idade < 18 && !consentimento)) conflitos.add(codigo);
  }
  const lista = [...conflitos];
  if (lista.length) throw new ErroCadastro(409, `A nova data de início deixa ${lista.length === 1 ? "uma inscrição" : `${lista.length} inscrições`} fora da regra de idade: ${lista.slice(0, 5).join(", ")}${lista.length > 5 ? " e outras" : ""}. Resolva essas inscrições antes de mudar a data.`);
}

/** Com gente inscrita ou o link divulgado, mudar isto afeta quem já se programou. */
const COMBINADO: readonly (keyof RodeioCadastro)[] = ["data_inicio", "data_fim", "local_parque", "cidade", "uf", "aceitar_cartao_online", "cartao_cutoff_dias_antes", "pix_dividido", "pix_parcelas_max", "cartao_parcelas_max"];

export function registrarOrganizacao(api: FastifyInstance, banco: Banco): void {
  api.get("/api/v1/rodeios/:id/configuracao", async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    const { tenantId } = await exigirSessao(banco, request, PAPEIS_CADASTRO, params.data.id);
    const dados = await banco.transaction(async (tx) => {
      const rodeio = await lerRodeio(tx, { tenantId, rodeioId: params.data.id });
      const [total] = await tx.select({ total: sql<number>`count(*)` }).from(inscricoes).where(and(eq(inscricoes.rodeio_id, rodeio.id), eq(inscricoes.tenant_id, tenantId)));
      const [entidade] = await tx.select({ erp: tenants.webhook_erp_url }).from(tenants).where(eq(tenants.id, tenantId));
      return { rodeio, erp_servidor: servidorErp(entidade?.erp ?? null), patrocinadores: await listarPatrocinadores(tx, { tenantId, rodeioId: rodeio.id }), inscricoes: Number(total?.total ?? 0), pendencias: await levantarPendencias(tx, rodeio, new Date().toISOString()) };
    });
    return reply.header("cache-control", "no-store").send(configuracaoRodeioSchema.parse(dados));
  });

  api.post("/api/v1/rodeios", async (request, reply) => {
    const sessao = await exigirSessao(banco, request, PAPEIS_CADASTRO);
    const corpo = criarRodeioSchema.safeParse(request.body, semDetalhe);
    if (!corpo.success) return reply.code(422).send(camposInvalidos(corpo.error));
    const { client_mutation_id, rodeio } = corpo.data, { tenantId, actorId } = sessao;
    try {
      const dados = await comRecibo(banco, { client_mutation_id, tenantId, resumo: ["criar-rodeio", actorId, rodeio], resultado: resultadoRodeio }, async (tx, agora) => {
        const id = v7(), contexto = { tx, tenantId, rodeioId: id, actorId, alvoId: id, agora };
        if (rodeio.data_inicio < hojeEmBrasilia(agora)) throw campo("rodeio.data_inicio", "A data de início já passou.");
        await exigirSlugLivre(tx, rodeio.slug, id);
        const [entidade] = await tx.select({ modelo: tenants.modelo_cobranca_padrao, piso: tenants.piso_minimo_rodeio_centavos }).from(tenants).where(eq(tenants.id, tenantId));
        if (!entidade) throw new ErroCadastro(404, "Entidade não encontrada.");
        // Modelo de cobrança e piso são do contrato com a entidade: a tela mostra, mas não muda.
        await tx.insert(rodeios).values({ id, tenant_id: tenantId, ...colunas(rodeio), modelo_cobranca: modeloCobrancaSchema.parse(entidade.modelo), piso_minimo_centavos: entidade.piso, status: "RASCUNHO", created_at: agora, updated_at: agora });
        const gravado = await lerRodeio(tx, contexto);
        await auditar(contexto, { entidade: "rodeios", id, acao: "CRIAR_RODEIO", motivo: "Cadastro de rodeio pela organização.", anterior: null, novo: gravado });
        return { rodeio: gravado };
      });
      return reply.header("cache-control", "no-store").code(201).send(dados);
    } catch (erro) { return responderErro(reply, erro); }
  });

  registrarMutacao(api, banco, { caminho: "configuracao", acao: "editar-rodeio", codigo: 200, corpo: editarRodeioSchema, resultado: resultadoRodeio,
    aplicar: async (contexto, { rodeio, versao_esperada, motivo }) => {
      const atual = await exigirRodeio(contexto, versao_esperada), { tx, tenantId, rodeioId, agora } = contexto;
      if (rodeio.slug !== atual.slug) {
        if (atual.status !== "RASCUNHO") throw campo("rodeio.slug", "O endereço público não muda depois de abrir as inscrições: os links já divulgados deixariam de funcionar.");
        await exigirSlugLivre(tx, rodeio.slug, rodeioId);
      }
      if (rodeio.data_inicio !== atual.data_inicio) {
        if (rodeio.data_inicio < hojeEmBrasilia(agora)) throw campo("rodeio.data_inicio", "A data de início já passou.");
        await conferirIdades(contexto, dateCivilSchema.parse(rodeio.data_inicio));
      }
      if (atual.status !== "RASCUNHO" && !motivo && COMBINADO.some((chave) => rodeio[chave] !== atual[chave])) throw campo("motivo", "As inscrições já abriram: informe o motivo para mudar datas, local ou pagamento.");
      await tx.update(rodeios).set({ ...colunas(rodeio), updated_at: versaoSeguinte(atual.updated_at, agora) }).where(and(eq(rodeios.id, rodeioId), eq(rodeios.tenant_id, tenantId)));
      const gravado = await lerRodeio(tx, contexto);
      await auditar(contexto, { entidade: "rodeios", id: rodeioId, acao: "EDITAR_RODEIO", motivo: motivo ?? "Edição do rodeio pela organização.", anterior: atual, novo: gravado });
      return { rodeio: gravado };
    } });

  registrarMutacao(api, banco, { caminho: "abrir-inscricoes", acao: "abrir-inscricoes", codigo: 200, corpo: abrirInscricoesSchema, resultado: resultadoRodeio,
    aplicar: async (contexto, { versao_esperada }) => {
      const atual = await exigirRodeio(contexto, versao_esperada), { tx, tenantId, rodeioId, agora } = contexto;
      if (atual.status !== "RASCUNHO") throw new ErroCadastro(409, "As inscrições deste rodeio já estão abertas.");
      const pendencias = await levantarPendencias(tx, atual, agora);
      if (pendencias.length) throw new ErroCadastro(409, pendencias.join(" "));
      await tx.update(rodeios).set({ status: "INSCRICOES_ABERTAS", updated_at: versaoSeguinte(atual.updated_at, agora) }).where(and(eq(rodeios.id, rodeioId), eq(rodeios.tenant_id, tenantId), inArray(rodeios.status, ["RASCUNHO"])));
      const gravado = await lerRodeio(tx, contexto);
      await auditar(contexto, { entidade: "rodeios", id: rodeioId, acao: "ABRIR_INSCRICOES", motivo: "Abertura das inscrições pela organização.", anterior: { status: atual.status }, novo: { status: gravado.status } });
      return { rodeio: gravado };
    } });
}
