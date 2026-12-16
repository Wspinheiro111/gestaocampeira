import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { canchas, openDatabase } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { ErroContingencia, lerContingencia } from "./dados.js";
import { gerarArquivo } from "./arquivos.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
export function registrarContingencia(api: FastifyInstance, banco: Banco): void {
  api.get("/api/v1/canchas/:canchaId/contingencia/export", async (request, reply) => {
    const params = z.strictObject({ canchaId: uuidV7Schema }).safeParse(request.params);
    const query = z.strictObject({ formato: z.enum(["zip", "pdf", "csv"]).default("zip") }).safeParse(request.query);
    if (!params.success || !query.success) return reply.code(422).send({ erro: "Confira a cancha e o formato da exportação." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select({ id: canchas.id, rodeio_id: canchas.rodeio_id, tenant_id: canchas.tenant_id }).from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const sessao = await exigirSessao(banco, request, ["SECRETARIA", "DIRETOR_CAMPEIRO", "NARRADOR"], cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: "Cancha não encontrada." });
    try {
      const dados = await repetirTransacao(() => banco.transaction((tx) => lerContingencia(tx, { canchaId: cancha.id, tenantId: sessao.tenantId, rodeioId: cancha.rodeio_id })));
      const arquivo = await gerarArquivo(dados, query.data.formato);
      return reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff").header("content-disposition", `attachment; filename="${arquivo.nome}"`).type(arquivo.tipo).send(Buffer.from(arquivo.bytes));
    } catch (erro) {
      if (erro instanceof ErroContingencia) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: erro.message });
      throw erro;
    }
  });
}
