import { asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { buscaEntidadesSchema, criarEntidadeSchema, entidadeOpcaoSchema } from "@gestao-campeira/contracts";
import { entidades_tradicionalistas } from "@gestao-campeira/db";
import { auditar, campo, registrarMutacao } from "../rodeios/mutacao.js";
import type { Banco } from "../rodeios/mutacao.js";
import { simplificarTexto } from "./cadastro-balcao.js";

const MAXIMO = 10;

/** Diretório nacional de CTGs para o formulário público. São milhares no Rio Grande do Sul, então o celular recebe só o que a pessoa procura. */
export function registrarBuscaEntidades(api: FastifyInstance, banco: Banco): void {
  api.get("/api/v1/publico/entidades", { config: { rateLimit: { max: 90, timeWindow: "1 minute" } } }, async (request, reply) => {
    const consulta = z.strictObject({ busca: z.string().trim().min(3).max(80) }).safeParse(request.query);
    if (!consulta.success) return reply.code(422).send({ erro: "Digite pelo menos três letras do nome ou da cidade." });
    const palavras = simplificarTexto(consulta.data.busca).split(" ");
    const todas = await banco.select().from(entidades_tradicionalistas).orderBy(asc(entidades_tradicionalistas.nome), asc(entidades_tradicionalistas.id));
    const entidades = todas.map(({ id, nome, cidade, uf }) => ({ id, nome, cidade_uf: `${cidade}/${uf}` }))
      .filter(({ nome, cidade_uf }) => { const texto = simplificarTexto(`${nome} ${cidade_uf}`); return palavras.every((palavra) => texto.includes(palavra)); }).slice(0, MAXIMO);
    return reply.header("cache-control", "public, max-age=300").send(buscaEntidadesSchema.parse({ entidades }));
  });
}

/** Fora da demonstração o diretório começa vazio. Só até o início do rodeio: o Hub leva a cópia inteira quando assume. */
export function registrarCadastroEntidades(api: FastifyInstance, banco: Banco): void {
  registrarMutacao(api, banco, { caminho: "entidades", acao: "criar-entidade", codigo: 201, corpo: criarEntidadeSchema, resultado: z.strictObject({ entidade: entidadeOpcaoSchema }),
    aplicar: async (contexto, { entidade }) => {
      const { tx, alvoId: id, agora } = contexto, chave = (item: { nome: string; cidade: string }) => simplificarTexto(`${item.nome} | ${item.cidade}`);
      const doEstado = await tx.select().from(entidades_tradicionalistas).where(eq(entidades_tradicionalistas.uf, entidade.uf));
      if (doEstado.some((item) => chave(item) === chave(entidade))) throw campo("entidade.nome", "Esta entidade já está no diretório.");
      await tx.insert(entidades_tradicionalistas).values({ id, ...entidade, created_at: agora });
      await auditar(contexto, { entidade: "entidades_tradicionalistas", id, acao: "CRIAR_ENTIDADE", motivo: "Inclusão no diretório de entidades pela organização.", anterior: null, novo: entidade });
      return { entidade: { id, nome: entidade.nome, cidade_uf: `${entidade.cidade}/${entidade.uf}` } };
    } });
}
