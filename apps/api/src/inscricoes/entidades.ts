import { asc } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { buscaEntidadesSchema } from "@gestao-campeira/contracts";
import { entidades_tradicionalistas, openDatabase } from "@gestao-campeira/db";
import { simplificarTexto } from "./cadastro-balcao.js";

const MAXIMO = 10;

/** Diretório nacional de CTGs para o formulário público. São milhares no Rio Grande do Sul, então o celular recebe só o que a pessoa procura. */
export function registrarBuscaEntidades(api: FastifyInstance, banco: Awaited<ReturnType<typeof openDatabase>>["db"]): void {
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
