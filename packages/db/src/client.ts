import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import * as schema from "./schema.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
export function databaseUrl(value = process.env.DATABASE_URL ?? "file:./data/cloud.db"): string {
  if (value.startsWith("file:") && !value.startsWith("file:/")) return `file:${resolve(root, value.slice(5))}`;
  return value;
}
export async function openDatabase(input: { url?: string; authToken?: string } = {}) {
  const url = databaseUrl(input.url);
  const local = url.startsWith("file:");
  if (local) await mkdir(dirname(fileURLToPath(new URL(url))), { recursive: true });
  const client = createClient({ url, authToken: input.authToken ?? process.env.DATABASE_AUTH_TOKEN });
  try {
    if (local) {
      const result = await client.execute("PRAGMA journal_mode = WAL");
      if (String(result.rows[0]?.[0]).toLowerCase() !== "wal") throw new Error("Não foi possível ativar o WAL.");
      await client.execute("PRAGMA synchronous = FULL");
      await client.execute("PRAGMA foreign_keys = ON");
      await client.execute("PRAGMA busy_timeout = 5000");
      await client.execute("PRAGMA recursive_triggers = ON");
      for (const [name, expected] of [["synchronous", 2], ["foreign_keys", 1], ["busy_timeout", 5000], ["recursive_triggers", 1]] as const) {
        const result = await client.execute(`PRAGMA ${name}`);
        if (Number(result.rows[0]?.[0]) !== expected) throw new Error(`PRAGMA ${name} não aplicado.`);
      }
    }
    return { client, db: drizzle(client, { schema }) };
  } catch (error) {
    client.close();
    throw error;
  }
}
