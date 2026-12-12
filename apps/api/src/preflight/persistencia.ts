import { mkdtemp, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import { v7 } from "uuid";
import { z } from "zod";
import { openDatabase } from "@gestao-campeira/db";

export async function diretorioRealDoBanco(url: string): Promise<string> {
  return dirname(await realpath(fileURLToPath(new URL(url))));
}

// Um arquivo separado, no mesmo diretório do Hub, nunca recebe dados do rodeio.
export async function verificarReabertura(diretorio: string): Promise<void> {
  const pasta = await mkdtemp(join(diretorio, ".gestaocampeira-preflight-"));
  try {
    const url = pathToFileURL(join(pasta, "prova.db")).href;
    const valor = v7();
    const primeiro = await openDatabase({ url });
    try {
      await primeiro.db.transaction(async (tx) => {
        await tx.run(sql`CREATE TABLE prova (valor TEXT NOT NULL)`);
        await tx.run(sql`INSERT INTO prova (valor) VALUES (${valor})`);
      });
    } finally { primeiro.client.close(); }
    const segundo = await openDatabase({ url });
    try {
      const lido = z.object({ valor: z.string() }).parse((await segundo.db.all(sql`SELECT valor FROM prova`))[0]);
      if (lido.valor !== valor) throw new Error("A prova persistida divergiu após reabrir o arquivo.");
    } finally { segundo.client.close(); }
  } finally { await rm(pasta, { recursive: true, force: true }); }
}
