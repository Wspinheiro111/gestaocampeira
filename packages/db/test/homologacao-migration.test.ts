import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { migrate } from "drizzle-orm/libsql/migrator";
import { expect, it } from "vitest";
import { openDatabase } from "../src/client.js";

// Ordem de dependência das tabelas que a demonstração preenche.
const TABELAS = ["tenants", "usuarios", "entidades_tradicionalistas", "competidores", "rodeios", "preflight_checklists", "canchas", "modalidades", "categorias", "inscricoes", "inscricao_membros", "pre_inscricoes_fila", "patrocinadores_midia"];

/** A demonstração sempre grava no esquema atual; o banco antigo recebe os mesmos dados, só nas colunas que já existiam. */
async function copiarDemonstracao(destino: Awaited<ReturnType<typeof openDatabase>>["client"], pasta: string, migrationsFolder: string): Promise<void> {
  const url = pathToFileURL(join(pasta, "demonstracao.db")).href;
  const { client, db } = await openDatabase({ url });
  try {
    await migrate(db, { migrationsFolder });
    execFileSync(process.execPath, ["--import", "tsx", "src/seed.ts"], { env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url } });
    for (const tabela of TABELAS) {
      const colunas = (await destino.execute(`PRAGMA table_info(${tabela})`)).rows.map(({ name }) => String(name));
      const { rows } = await client.execute(`SELECT ${colunas.join(", ")} FROM ${tabela}`);
      expect(rows.length, tabela).toBeGreaterThan(0);
      for (const linha of rows) {
        await destino.execute({ sql: `INSERT INTO ${tabela} (${colunas.join(", ")}) VALUES (${colunas.map(() => "?").join(", ")})`, args: colunas.map((coluna) => linha[coluna] ?? null) });
      }
    }
  } finally { client.close(); }
}

it("atualiza banco anterior sem apagar volta legada e protege homologações contra substituição", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-upgrade-homologacao-"));
  const antiga = join(pasta, "migrations-antigas"), meta = join(antiga, "meta");
  const origem = fileURLToPath(new URL("../drizzle/", import.meta.url));
  const url = pathToFileURL(join(pasta, "banco.db")).href;
  try {
    await mkdir(meta, { recursive: true });
    for (const nome of ["0000_initial.sql", "0001_hub_authority.sql"]) await copyFile(join(origem, nome), join(antiga, nome));
    const journal: unknown = JSON.parse(await readFile(join(origem, "meta/_journal.json"), "utf8"));
    if (typeof journal !== "object" || journal === null || !("entries" in journal) || !Array.isArray(journal.entries)) throw new Error("Journal de migrações inválido.");
    await writeFile(join(meta, "_journal.json"), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 2) }));
    const { client, db } = await openDatabase({ url });
    try {
      await migrate(db, { migrationsFolder: antiga });
      await copiarDemonstracao(client, pasta, origem);
      const tenant = "018f7f11-0000-7000-8000-000000000001", cancha = "018f7f11-0000-7000-8000-000000000004";
      const [modalidade] = (await client.execute({ sql: "SELECT id FROM modalidades WHERE tenant_id = ? LIMIT 1", args: [tenant] })).rows;
      if (typeof modalidade?.id !== "string") throw new Error("Modalidade de teste ausente.");
      const voltaId = "018f7f11-1111-7000-8000-000000000001", agora = new Date().toISOString();
      await client.execute({ sql: "INSERT INTO voltas_baterias (id, tenant_id, modalidade_id, cancha_id, numero_volta, status, created_at) VALUES (?, ?, ?, ?, 1, 'HOMOLOGADA', ?)", args: [voltaId, tenant, modalidade.id, cancha, agora] });
      await migrate(db, { migrationsFolder: origem });
      await migrate(db, { migrationsFolder: origem });
      expect((await client.execute({ sql: "SELECT status, homologada_por FROM voltas_baterias WHERE id = ?", args: [voltaId] })).rows).toMatchObject([{ status: "HOMOLOGADA", homologada_por: null }]);
      await client.execute("PRAGMA recursive_triggers = OFF");
      await expect(client.execute({ sql: "UPDATE voltas_baterias SET status = 'ENCERRADA' WHERE id = ?", args: [voltaId] })).rejects.toThrow();
      await expect(client.execute({ sql: "DELETE FROM voltas_baterias WHERE id = ?", args: [voltaId] })).rejects.toThrow();
      await expect(client.execute({ sql: "INSERT OR REPLACE INTO voltas_baterias SELECT * FROM voltas_baterias WHERE id = ?", args: [voltaId] })).rejects.toThrow();
      await expect(client.execute({ sql: "INSERT INTO voltas_baterias (id, tenant_id, modalidade_id, cancha_id, numero_volta, status, created_at) VALUES (?, ?, ?, ?, 2, 'HOMOLOGADA', ?)", args: ["018f7f11-1111-7000-8000-000000000002", tenant, modalidade.id, cancha, agora] })).rejects.toThrow();
      expect((await client.execute("PRAGMA foreign_key_check")).rows).toHaveLength(0);
      expect((await client.execute("PRAGMA integrity_check")).rows[0]?.[0]).toBe("ok");
    } finally { client.close(); }
  } finally { await rm(pasta, { recursive: true, force: true }); }
}, 120_000);
