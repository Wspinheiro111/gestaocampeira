import { lstat, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  let url = databaseUrl(input.url);
  const local = url.startsWith("file:");
  let caminhoLocal: string | undefined;
  if (local) {
    const endereco = new URL(url);
    const caminho = resolve(fileURLToPath(endereco));
    await mkdir(dirname(caminho), { recursive: true });
    try { caminhoLocal = await realpath(caminho); }
    catch (erro) {
      if (!(erro instanceof Error && "code" in erro && erro.code === "ENOENT")) throw erro;
      try {
        if ((await lstat(caminho)).isSymbolicLink()) throw new Error("O caminho do banco aponta para um link inexistente.");
      } catch (falha) {
        if (!(falha instanceof Error && "code" in falha && falha.code === "ENOENT")) throw falha;
      }
      caminhoLocal = join(await realpath(dirname(caminho)), basename(caminho));
    }
    const canonico = pathToFileURL(caminhoLocal);
    canonico.search = endereco.search;
    canonico.hash = endereco.hash;
    url = canonico.href;
  }
  const original = createClient({ url, authToken: input.authToken ?? process.env.DATABASE_AUTH_TOKEN });
  let client: Client = original;
  try {
    if (local) {
      if (!caminhoLocal) throw new Error("Caminho local do banco ausente.");
      const clienteLocal = new ClienteLocal(original, caminhoLocal);
      client = clienteLocal;
      await clienteLocal.inicializar();
    }
    return { client, db: drizzle(client, { schema }) };
  } catch (error) {
    client.close();
    throw error;
  }
}
