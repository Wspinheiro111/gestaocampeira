import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/client.js";

describe("Migração e seed reais", () => {
  it("aplica migration e seed duas vezes sem duplicação", async () => {
    const directory = await mkdtemp(join(tmpdir(), "campeira-test-"));
    const url = `file:${join(directory, "test.db")}`;
    const env = { ...process.env, NODE_ENV: "test", DATABASE_URL: url };
    try {
      for (let i = 0; i < 2; i++) {
        execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], { env });
        execFileSync(process.execPath, ["--import", "tsx", "src/seed.ts"], { env });
      }
      const { client } = await openDatabase({ url });
      try {
        for (const [table, count] of [["tenants", 1], ["rodeios", 2], ["canchas", 2], ["modalidades", 5], ["competidores", 30], ["inscricoes", 38], ["pre_inscricoes_fila", 3], ["patrocinadores_midia", 4]] as const) {
          const result = await client.execute(`SELECT count(*) AS total FROM ${table}`);
          expect(Number(result.rows[0]?.[0])).toBe(count);
        }
        const minors = await client.execute("SELECT count(*) FROM competidores WHERE consentimento_lgpd_em IS NOT NULL");
        expect(Number(minors.rows[0]?.[0])).toBe(6);
        expect((await client.execute("PRAGMA integrity_check")).rows[0]?.[0]).toBe("ok");
        expect((await client.execute("PRAGMA foreign_key_check")).rows).toHaveLength(0);
        await expect(client.execute("DELETE FROM inscricoes")).rejects.toThrow();
      } finally { client.close(); }
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 120_000);
  it("recusa uma fixture parcial sem apagar nem completar silenciosamente o banco", async () => {
    const directory = await mkdtemp(join(tmpdir(), "campeira-partial-"));
    const url = `file:${join(directory, "test.db")}`;
    const env = { ...process.env, NODE_ENV: "test", DATABASE_URL: url };
    try {
      execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], { env });
      const { client } = await openDatabase({ url });
      try {
        const now = new Date().toISOString();
        await client.execute({ sql: "INSERT INTO tenants (id,nome_entidade,slug,cidade,uf,created_at,updated_at) VALUES (?,?,?,?,?,?,?)", args: ["018f7f11-0000-7000-8000-000000000001", "Fixture parcial", "fixture-parcial", "Santo Ângelo", "RS", now, now] });
      } finally { client.close(); }
      const run = spawnSync(process.execPath, ["--import", "tsx", "src/seed.ts"], { env, encoding: "utf8" });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("Seed incompleto ou alterado");
      const { client: verify } = await openDatabase({ url });
      try {
        expect(Number((await verify.execute("SELECT count(*) FROM tenants")).rows[0]?.[0])).toBe(1);
        expect(Number((await verify.execute("SELECT count(*) FROM rodeios")).rows[0]?.[0])).toBe(0);
      } finally { verify.close(); }
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 120_000);
});
