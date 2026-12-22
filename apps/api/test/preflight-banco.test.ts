import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import { local_event_store, mutation_receipts, openDatabase, rodeios, tenants } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { criarApi } from "../src/app.js";
import { diagnosticarBanco } from "../src/preflight/banco.js";
import { diretorioRealDoBanco, verificarReabertura } from "../src/preflight/persistencia.js";

it("diagnostica o banco real antes da importação sem persistir dados de ensaio", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-preflight-banco-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const token = "credencial-de-servico-real-no-teste-local-de-integracao";
  const hubDeviceId = v7();
  let api: Awaited<ReturnType<typeof criarApi>> | undefined;
  let semCredencial: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl } });
    const opcoes = { databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB" as const };
    api = await criarApi({ ...opcoes, hubSyncToken: token, hubDeviceId });
    semCredencial = await criarApi(opcoes);
    const url = "/api/v1/preflight/diagnostico-banco";
    const chamada = (credencial: string | undefined, payload: object) => api!.inject({ method: "POST", url, ...(credencial ? { headers: { authorization: `Bearer ${credencial}` } } : {}), payload });
    expect((await semCredencial.inject({ method: "POST", url, payload: { client_mutation_id: v7() } })).statusCode).toBe(503);
    expect((await chamada(undefined, { client_mutation_id: v7() })).statusCode).toBe(401);
    expect((await chamada("credencial-invalida", { client_mutation_id: v7() })).statusCode).toBe(401);
    expect((await chamada(token, { client_mutation_id: "inválido" })).statusCode).toBe(422);
    const mutation = v7();
    const resposta = await chamada(token, { client_mutation_id: mutation });
    expect(resposta.statusCode, resposta.body).toBe(200);
    expect(resposta.headers["cache-control"]).toBe("no-store");
    expect(resposta.json()).toMatchObject({ client_mutation_id: mutation, hub_device_id: hubDeviceId, aprova_preflight: false,
      banco: { journal_mode: "wal", synchronous: 2, foreign_keys: 1, recursive_triggers: 1, busy_timeout: 5000, escrita_leitura_transacional: true, persistencia_apos_reabertura: true, durabilidade_em_disco_verificada: false, verificado_em: expect.any(String) } });
    expect(resposta.body).not.toContain(token);
    const { client, db } = await openDatabase({ url: databaseUrl });
    try {
      expect(await db.select().from(rodeios)).toHaveLength(0);
      expect(await db.select().from(tenants)).toHaveLength(0);
      expect(await db.select().from(local_event_store)).toHaveLength(0);
      expect(await db.select().from(mutation_receipts)).toHaveLength(0);
      expect(await db.all(sql`SELECT name FROM sqlite_master WHERE name LIKE '__gc_preflight_%'`)).toHaveLength(0);
      const agora = new Date().toISOString(), tenantId = v7();
      await db.insert(tenants).values({ id: tenantId, nome_entidade: "CTG existente", slug: `ctg-${tenantId}`, cidade: "Bagé", uf: "RS", created_at: agora, updated_at: agora });
      const novamente = await chamada(token, { client_mutation_id: v7() });
      expect(novamente.statusCode, novamente.body).toBe(200);
      const simultaneos = await Promise.all([chamada(token, { client_mutation_id: v7() }), chamada(token, { client_mutation_id: v7() })]);
      expect(simultaneos.map((item) => item.statusCode)).toEqual([200, 200]);
      expect(await db.select().from(tenants)).toMatchObject([{ id: tenantId, nome_entidade: "CTG existente" }]);
      expect(await db.all(sql`SELECT name FROM sqlite_master WHERE name LIKE '__gc_preflight_%'`)).toHaveLength(0);
      expect((await readdir(pasta)).filter((nome) => nome.startsWith(".gestaocampeira-preflight-"))).toHaveLength(0);
    } finally { client.close(); }
  } finally { await semCredencial?.close(); await api?.close(); await rm(pasta, { recursive: true, force: true }); }
}, 30_000);

it("recusa diagnóstico quando o banco local deixa de estar em WAL", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-preflight-falha-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const { client, db } = await openDatabase({ url: databaseUrl });
  try {
    expect(String((await client.execute("PRAGMA journal_mode = DELETE")).rows[0]?.[0]).toLowerCase()).toBe("delete");
    await expect(diagnosticarBanco(db, pasta)).rejects.toThrow("WAL");
  } finally { client.close(); await rm(pasta, { recursive: true, force: true }); }
}, 30_000);

it("não declara persistência quando o diretório da prova não está disponível", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-preflight-sem-diretorio-"));
  try { await expect(verificarReabertura(join(pasta, "inexistente"))).rejects.toThrow(); }
  finally { await rm(pasta, { recursive: true, force: true }); }
}, 30_000);

it("usa o diretório real do banco quando o caminho é um link simbólico", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-preflight-link-"));
  const outroDiretorio = await mkdtemp(join(tmpdir(), "camp-preflight-alias-"));
  try {
    const banco = join(pasta, "hub.db"), alias = join(outroDiretorio, "alias.db");
    await writeFile(banco, "");
    await symlink(banco, alias);
    expect(await diretorioRealDoBanco(pathToFileURL(alias).href)).toBe(pasta);
  } finally { await rm(pasta, { recursive: true, force: true }); await rm(outroDiretorio, { recursive: true, force: true }); }
});
