import { mkdtemp, readdir, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { openDatabase } from "../src/client.js";

it.skipIf(process.platform !== "linux")("não acumula descritores após 300 transações locais", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-descritores-"));
  const { client, db } = await openDatabase({ url: pathToFileURL(join(pasta, "hub.db")).href });
  const contar = async () => {
    const entradas = await readdir("/proc/self/fd");
    const destinos = await Promise.all(entradas.map((entrada) => readlink(`/proc/self/fd/${entrada}`).catch(() => "")));
    return destinos.filter((destino) => destino.startsWith(`${pasta}/`)).length;
  };
  try {
    await client.execute("CREATE TABLE prova (valor INTEGER NOT NULL)");
    await client.executeMultiple("CREATE TABLE pai (id INTEGER PRIMARY KEY); CREATE TABLE filho (pai_id INTEGER REFERENCES pai(id) DEFERRABLE INITIALLY DEFERRED);");
    const inicial = await contar();
    for (let i = 0; i < 300; i++) await db.transaction((tx) => tx.run(sql`INSERT INTO prova (valor) VALUES (1)`));
    for (let i = 0; i < 10; i++) await expect(db.transaction((tx) => tx.run(sql`INSERT INTO filho (pai_id) VALUES (99)`))).rejects.toThrow();
    for (let i = 0; i < 10; i++) await expect(client.batch(["INSERT INTO filho (pai_id) VALUES (99)"])).rejects.toThrow();
    expect(Number((await client.execute("SELECT count(*) FROM prova")).rows[0]?.[0])).toBe(300);
    expect(Number((await client.execute("SELECT count(*) FROM filho")).rows[0]?.[0])).toBe(0);
    expect(await contar()).toBeLessThanOrEqual(inicial + 4);
  } finally { client.close(); await rm(pasta, { recursive: true, force: true }); }
}, 30_000);
