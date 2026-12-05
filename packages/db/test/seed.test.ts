import { execFileSync } from "node:child_process";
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
});
