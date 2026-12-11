import { mkdir, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@libsql/client";
import type { Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import * as schema from "./schema.js";
import { ClienteLocal } from "./cliente-local.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
export function databaseUrl(value = process.env.DATABASE_URL ?? "file:./data/cloud.db"): string {
  if (value.startsWith("file:") && !value.startsWith("file:/")) return `file:${resolve(root, value.slice(5))}`;
  return value;
}
export async function openDatabase(input: { url?: string; authToken?: string } = {}) {
  const url = databaseUrl(input.url);
  const local = url.startsWith("file:");
  if (local) await mkdir(dirname(fileURLToPath(new URL(url))), { recursive: true });
  const original = createClient({ url, authToken: input.authToken ?? process.env.DATABASE_AUTH_TOKEN });
  let client: Client = original;
  try {
    if (local) {
      const caminho = await realpath(resolve(fileURLToPath(new URL(url))));
      const clienteLocal = new ClienteLocal(original, caminho);
      client = clienteLocal;
      await clienteLocal.inicializar();
    }
    return { client, db: drizzle(client, { schema }) };
  } catch (error) {
    client.close();
    throw error;
  }
}
