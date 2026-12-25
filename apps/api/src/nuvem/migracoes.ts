import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/libsql/migrator";
import { z } from "zod";
import type { openDatabase } from "@gestao-campeira/db";

type Aberto = Awaited<ReturnType<typeof openDatabase>>;
const PASTA = fileURLToPath(new URL("../../../../packages/db/drizzle/", import.meta.url));
const diarioSchema = z.object({ entries: z.array(z.object({ when: z.number().int().positive() })).min(1) });

/** Marca da migração mais nova que este programa conhece. */
export async function migracaoDoPrograma(): Promise<number> {
  const { entries } = diarioSchema.parse(JSON.parse(await readFile(join(PASTA, "meta/_journal.json"), "utf8")));
  return Math.max(...entries.map(({ when }) => when));
}
/** Marca da migração mais nova que o banco recebeu. Nula num banco vazio. */
export async function migracaoDoBanco(client: Aberto["client"]): Promise<number | null> {
  const { rows: [tabela] } = await client.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'");
  if (!tabela) return null;
  const { rows: [linha] } = await client.execute("SELECT max(created_at) AS ultima FROM __drizzle_migrations");
  return linha?.ultima == null ? null : Number(linha.ultima);
}
export const migrar = (db: Aberto["db"]): Promise<void> => migrate(db, { migrationsFolder: PASTA });
