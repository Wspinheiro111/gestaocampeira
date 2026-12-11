import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { openDatabase } from "@gestao-campeira/db";
import { conferirToken } from "../sync/snapshot.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { verificarReabertura } from "./persistencia.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Resultado = { verificado_em: string; journal_mode: "wal"; synchronous: 2; foreign_keys: 1; recursive_triggers: 1; busy_timeout: 5000; escrita_leitura_transacional: true; durabilidade_em_disco_verificada: false };
class ProvaConcluida extends Error { constructor(readonly resultado: Resultado) { super("Prova concluída; reverter transação."); } }

// Não altera o esquema nem a fila operacional: a tabela e o dado de prova são revertidos.
export async function diagnosticarBanco(banco: Banco, diretorio: string): Promise<Resultado & { persistencia_apos_reabertura: true }> {
  const nome = `__gc_preflight_${v7().replaceAll("-", "")}`;
  const valor = v7();
  let resultado: Resultado | undefined;
  try {
    await repetirTransacao(() => banco.transaction(async (tx) => {
      const wal = z.object({ journal_mode: z.literal("wal") }).parse((await tx.all(sql`PRAGMA journal_mode`))[0]);
      const sync = z.object({ synchronous: z.literal(2) }).parse((await tx.all(sql`PRAGMA synchronous`))[0]);
      const fk = z.object({ foreign_keys: z.literal(1) }).parse((await tx.all(sql`PRAGMA foreign_keys`))[0]);
      const recursivos = z.object({ recursive_triggers: z.literal(1) }).parse((await tx.all(sql`PRAGMA recursive_triggers`))[0]);
      const espera = z.object({ timeout: z.literal(5000) }).parse((await tx.all(sql`PRAGMA busy_timeout`))[0]);
      const modo = z.object({ query_only: z.literal(0) }).parse((await tx.all(sql`PRAGMA query_only`))[0]);
      void modo;
      await tx.run(sql`CREATE TABLE ${sql.identifier(nome)} (valor TEXT NOT NULL)`);
      await tx.run(sql`INSERT INTO ${sql.identifier(nome)} (valor) VALUES (${valor})`);
      const lido = z.object({ valor: z.string() }).parse((await tx.all(sql`SELECT valor FROM ${sql.identifier(nome)}`))[0]);
      if (lido.valor !== valor) throw new Error("A leitura da prova divergiu da escrita.");
      throw new ProvaConcluida({ verificado_em: new Date().toISOString(), journal_mode: wal.journal_mode, synchronous: sync.synchronous,
        foreign_keys: fk.foreign_keys, recursive_triggers: recursivos.recursive_triggers, busy_timeout: espera.timeout, escrita_leitura_transacional: true, durabilidade_em_disco_verificada: false });
    }));
  } catch (erro) {
    if (!(erro instanceof ProvaConcluida)) throw erro;
    resultado = erro.resultado;
  }
  if (!resultado) throw new Error("A prova de banco não foi revertida.");
  const restante = await banco.all(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${nome}`);
  if (restante.length !== 0) throw new Error("A prova de banco deixou uma tabela persistente.");
  await verificarReabertura(diretorio);
  return { ...resultado, persistencia_apos_reabertura: true };
}

export function registrarDiagnosticoBanco(api: FastifyInstance, banco: Banco, diretorio: string, token?: string, deviceId?: string): void {
  api.post("/api/v1/preflight/diagnostico-banco", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!token || !deviceId) return reply.code(503).send({ erro: "Identidade e credencial do Hub não configuradas." });
    if (!conferirToken(request.headers.authorization, token)) return reply.code(401).send({ erro: "Credencial de serviço inválida." });
    const corpo = z.strictObject({ client_mutation_id: uuidV7Schema }).safeParse(request.body);
    if (!corpo.success) return reply.code(422).send({ erro: "Confira os dados do diagnóstico." });
    try {
      const bancoVerificado = await diagnosticarBanco(banco, diretorio);
      return reply.header("cache-control", "no-store").send({ client_mutation_id: corpo.data.client_mutation_id, hub_device_id: deviceId,
        banco: bancoVerificado, aprova_preflight: false });
    } catch (erro) {
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; execute o diagnóstico novamente." });
      request.log.error({ id: request.id }, "Diagnóstico do banco local não concluído");
      return reply.code(503).send({ erro: "Não foi possível concluir o diagnóstico do banco local." });
    }
  });
}
