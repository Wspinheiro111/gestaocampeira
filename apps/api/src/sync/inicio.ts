import { asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { inicioParqueSchema } from "@gestao-campeira/contracts";
import { canchas, openDatabase, rodeios } from "@gestao-campeira/db";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];

/** Primeira tela do computador do parque: que rodeios estão nele e em que canchas. Sem PIN, porque é por ela que a pessoa chega à tela que pede o PIN. */
export function registrarInicioDoParque(api: FastifyInstance, banco: Banco): void {
  api.get("/api/v1/parque/inicio", async (_request, reply) => {
    const dados = await banco.transaction(async (tx) => {
      const abertas = await tx.select({ id: canchas.id, nome: canchas.nome, rodeio_id: canchas.rodeio_id }).from(canchas).where(eq(canchas.ativa, 1)).orderBy(asc(canchas.codigo));
      const lista = await tx.select({ id: rodeios.id, nome: rodeios.nome, status: rodeios.status }).from(rodeios).orderBy(asc(rodeios.data_inicio), asc(rodeios.nome));
      return lista.map((rodeio) => ({ ...rodeio, canchas: abertas.filter(({ rodeio_id }) => rodeio_id === rodeio.id).map(({ id, nome }) => ({ id, nome })) }));
    });
    // Quem está valendo vem primeiro: no dia, é ele que a pessoa procura.
    return reply.header("cache-control", "no-store").send(inicioParqueSchema.parse({ rodeios: [...dados.filter(({ status }) => status === "EM_ANDAMENTO"), ...dados.filter(({ status }) => status !== "EM_ANDAMENTO")] }));
  });
}
