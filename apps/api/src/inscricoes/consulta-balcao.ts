import { and, asc, desc, eq, exists, inArray, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { balcaoSchema, buscaInscricaoSchema, inscricaoEncontradaSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { InscricaoEncontrada } from "@gestao-campeira/contracts";
import { categorias, competidores, entidades_tradicionalistas, inscricao_membros, inscricoes, modalidades, openDatabase, ordem_chamada, rodeios, sessoes_caixa, transacoes_financeiras, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { simplificarTexto } from "./cadastro-balcao.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const rodeioSchema = z.strictObject({ id: uuidV7Schema });
const LIMITE = 20;

/** Leituras da tela da secretaria. O navegador não guarda turno nem inscrição: depois de recarregar, o Hub conta como ficou. */
export function registrarConsultaBalcao(api: FastifyInstance, banco: Banco, impressora: boolean): void {
  api.get("/api/v1/rodeios/:id/balcao", async (request, reply) => {
    const params = rodeioSchema.safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    const sessao = await exigirSessao(banco, request, ["SECRETARIA"], params.data.id);
    const estado = await banco.transaction(async (tx) => {
      const [rodeio] = await tx.select({ nome: rodeios.nome, slug: rodeios.slug, status: rodeios.status, data_inicio: rodeios.data_inicio }).from(rodeios).where(and(eq(rodeios.id, params.data.id), eq(rodeios.tenant_id, sessao.tenantId)));
      const [operador] = await tx.select({ nome: usuarios.nome }).from(usuarios).where(and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId)));
      if (!rodeio || !operador) return null;
      const [turno] = await tx.select({ sessao_id: sessoes_caixa.id, aberto_em: sessoes_caixa.aberto_em, saldo_inicial_centavos: sessoes_caixa.saldo_inicial_centavos }).from(sessoes_caixa)
        .where(and(eq(sessoes_caixa.tenant_id, sessao.tenantId), eq(sessoes_caixa.rodeio_id, params.data.id), eq(sessoes_caixa.operador_id, sessao.actorId), isNull(sessoes_caixa.fechado_em)));
      const entidades = await tx.select().from(entidades_tradicionalistas).orderBy(asc(entidades_tradicionalistas.nome));
      return balcaoSchema.parse({ rodeio, operador: operador.nome, turno: turno ?? null, impressora, entidades: entidades.map(({ id, nome, cidade, uf }) => ({ id, nome, cidade_uf: `${cidade}/${uf}` })) });
    });
    if (!estado) return reply.code(404).send({ erro: "Rodeio não encontrado." });
    return reply.header("cache-control", "no-store").send(estado);
  });

  // Segunda via, recompra e conferência do que foi gravado. POST porque CPF em endereço acaba em histórico e registro de acesso.
  api.post("/api/v1/rodeios/:id/inscricoes/busca", async (request, reply) => {
    const params = rodeioSchema.safeParse(request.params);
    const corpo = buscaInscricaoSchema.safeParse(request.body);
    const digitado = corpo.success ? corpo.data.busca ?? "" : "";
    const compacto = digitado.replace(/[.\-\s]/g, "").toUpperCase();
    const cpf = /^\d{11}$/.test(compacto) ? compacto : null;
    const codigo = cpf ? null : /^(ON|SEC)?(\d{1,9})$/.exec(compacto);
    if (!params.success || !corpo.success || (digitado && !cpf && !codigo && !/\p{L}.*\p{L}.*\p{L}/u.test(digitado))) return reply.code(422).send({ erro: "Digite o código da inscrição, o CPF ou pelo menos três letras do nome." });
    const sessao = await exigirSessao(banco, request, ["SECRETARIA"], params.data.id);
    const encontradas = await banco.transaction(async (tx): Promise<InscricaoEncontrada[]> => {
      const doRodeio = and(eq(inscricoes.tenant_id, sessao.tenantId), eq(inscricoes.rodeio_id, params.data.id));
      const doOperador = tx.select({ id: transacoes_financeiras.id }).from(transacoes_financeiras).where(and(eq(transacoes_financeiras.inscricao_id, inscricoes.id), eq(transacoes_financeiras.operador_id, sessao.actorId)));
      const lista = await tx.select({ inscricao: inscricoes, modalidade: modalidades.nome, categoria: categorias.nome }).from(inscricoes).innerJoin(modalidades, eq(modalidades.id, inscricoes.modalidade_id)).leftJoin(categorias, eq(categorias.id, inscricoes.categoria_id))
        .where(and(doRodeio, digitado ? undefined : exists(doOperador))).orderBy(desc(inscricoes.created_at), desc(inscricoes.id));
      const pessoas = await tx.select({ inscricao_id: inscricao_membros.inscricao_id, cpf: competidores.cpf, nome: competidores.nome }).from(inscricao_membros).innerJoin(inscricoes, eq(inscricoes.id, inscricao_membros.inscricao_id))
        .innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id)).where(doRodeio).orderBy(asc(inscricao_membros.ordem_na_equipe));
      const equipes = new Map<string, typeof pessoas>();
      for (const pessoa of pessoas) equipes.set(pessoa.inscricao_id, [...equipes.get(pessoa.inscricao_id) ?? [], pessoa]);
      const termo = simplificarTexto(digitado);
      const combina = ({ inscricao }: (typeof lista)[number]) => {
        if (!digitado) return true;
        if (codigo) { const [, prefixo, numero] = codigo; const partes = /^(ON|SEC)-(\d+)$/.exec(inscricao.codigo_formacao); return partes !== null && Number(partes[2]) === Number(numero) && (!prefixo || prefixo === partes[1]); }
        const equipe = equipes.get(inscricao.id) ?? [];
        return cpf ? equipe.some((pessoa) => pessoa.cpf === cpf) : equipe.some((pessoa) => simplificarTexto(pessoa.nome).includes(termo)) || simplificarTexto(inscricao.nome_equipe ?? "").includes(termo);
      };
      const escolhidas = lista.filter(combina).slice(0, LIMITE);
      const chamadas = escolhidas.length ? await tx.select({ inscricao_id: ordem_chamada.inscricao_id, posicao: ordem_chamada.posicao, status: ordem_chamada.status, numero_volta: voltas_baterias.numero_volta }).from(ordem_chamada)
        .innerJoin(voltas_baterias, eq(voltas_baterias.id, ordem_chamada.volta_id)).where(inArray(ordem_chamada.inscricao_id, escolhidas.map(({ inscricao }) => inscricao.id))).orderBy(desc(voltas_baterias.numero_volta)) : [];
      return escolhidas.map(({ inscricao, modalidade, categoria }) => {
        const chamada = chamadas.find(({ inscricao_id }) => inscricao_id === inscricao.id);
        return inscricaoEncontradaSchema.parse({ inscricao_id: inscricao.id, codigo_formacao: inscricao.codigo_formacao, modalidade, categoria, integrantes: (equipes.get(inscricao.id) ?? []).map(({ nome }) => nome), status_pagamento: inscricao.status_pagamento,
          valor_pago_centavos: inscricao.valor_pago_centavos, criada_em: inscricao.created_at, is_recompra: inscricao.is_recompra === 1, eliminada: inscricao.eliminado === 1,
          fila: chamada ? { numero_volta: chamada.numero_volta, posicao: chamada.posicao, status: chamada.status } : null });
      });
    });
    return reply.header("cache-control", "no-store").send({ inscricoes: encontradas });
  });
}
