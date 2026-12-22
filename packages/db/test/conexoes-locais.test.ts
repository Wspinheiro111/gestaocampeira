import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as aguardar } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { openDatabase } from "../src/client.js";
import { bancoOcupado } from "../src/cliente-local.js";

/** Outro programa com uma transação de escrita aberta. Devolve o controle quando a trava já existe. */
async function prenderEmOutroProcesso(url: string, espera = 250) {
  const filho = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./fixtures/trava-escrita.mts", import.meta.url))], {
    env: { ...process.env, GESTAO_CAMPEIRA_TEST_DB: url, GESTAO_CAMPEIRA_TEST_ESPERA: String(espera) }, stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  filho.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  const terminou = new Promise<number | null>((resolve, reject) => { filho.once("error", reject); filho.once("exit", resolve); });
  try {
    await new Promise<void>((resolve, reject) => {
      filho.once("message", (mensagem) => mensagem === "bloqueado" ? resolve() : reject(new Error("Sinal inesperado do processo de teste.")));
      filho.once("error", reject);
      filho.once("exit", (codigo) => reject(new Error(`Processo encerrou antes da trava: ${codigo}; ${stderr}`)));
    });
  } catch (erro) { if (filho.exitCode === null) filho.kill(); throw erro; }
  return { terminar: async () => { expect(await terminou, stderr).toBe(0); } };
}

it("rejeita link simbólico quebrado sem criar um banco no destino", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-link-quebrado-"));
  const alias = join(pasta, "alias.db");
  try {
    await symlink(join(pasta, "ausente.db"), alias);
    await expect(openDatabase({ url: pathToFileURL(alias).href })).rejects.toThrow("link inexistente");
    expect(await readdir(pasta)).toEqual(["alias.db"]);
  } finally { await rm(pasta, { recursive: true, force: true }); }
});

it("reaplica PRAGMAs em cada conexão e preserva concorrência e rollback", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-conexoes-"));
  const caminho = join(pasta, "local.db");
  const primeiro = await openDatabase({ url: pathToFileURL(caminho).href });
  const alias = join(pasta, "alias.db");
  await symlink(caminho, alias);
  const segundo = await openDatabase({ url: `file:${alias}` });
  try {
    const verificar = async () => primeiro.db.transaction(async (tx) => ({
      fk: await tx.all(sql`PRAGMA foreign_keys`), recursivos: await tx.all(sql`PRAGMA recursive_triggers`),
      sync: await tx.all(sql`PRAGMA synchronous`), espera: await tx.all(sql`PRAGMA busy_timeout`), wal: await tx.all(sql`PRAGMA journal_mode`),
    }));
    for (let i = 0; i < 3; i++) expect(await verificar()).toEqual({ fk: [{ foreign_keys: 1 }], recursivos: [{ recursive_triggers: 1 }], sync: [{ synchronous: 2 }], espera: [{ timeout: 5000 }], wal: [{ journal_mode: "wal" }] });
    await primeiro.client.execute("PRAGMA recursive_triggers = OFF");
    expect((await primeiro.client.execute("PRAGMA recursive_triggers")).rows[0]?.[0]).toBe(0);
    expect((await verificar()).recursivos).toEqual([{ recursive_triggers: 1 }]);
    await primeiro.client.executeMultiple(`CREATE TABLE valor (numero INTEGER NOT NULL); INSERT INTO valor VALUES (0);
      CREATE TRIGGER incremento AFTER UPDATE ON valor WHEN NEW.numero < 3 BEGIN UPDATE valor SET numero = NEW.numero + 1; END;`);
    const somenteLeitura = await primeiro.client.transaction("read");
    try {
      expect((await somenteLeitura.execute("PRAGMA recursive_triggers")).rows[0]?.[0]).toBe(1);
      expect((await somenteLeitura.execute("PRAGMA query_only")).rows[0]?.[0]).toBe(1);
      await expect(somenteLeitura.execute("INSERT INTO valor VALUES (9)")).rejects.toThrow();
    } finally { somenteLeitura.close(); }
    expect((await primeiro.client.execute("PRAGMA query_only")).rows[0]?.[0]).toBe(0);
    expect((await primeiro.client.execute("SELECT count(*) FROM valor")).rows[0]?.[0]).toBe(1);
    expect((await primeiro.client.batch(["SELECT numero FROM valor"], "read"))[0]?.rows[0]?.[0]).toBe(0);
    await expect(primeiro.client.batch(["INSERT INTO valor VALUES (9)"], "read")).rejects.toThrow();
    await expect(primeiro.client.batch(["SELECT numero FROM valor", "INSERT INTO valor VALUES (9)"], "read")).rejects.toThrow();
    expect((await primeiro.client.execute("PRAGMA query_only")).rows[0]?.[0]).toBe(0);
    expect((await primeiro.client.execute("SELECT count(*) FROM valor")).rows[0]?.[0]).toBe(1);
    await primeiro.db.transaction((tx) => tx.run(sql`UPDATE valor SET numero = 1`));
    expect((await primeiro.client.execute("SELECT numero FROM valor")).rows[0]?.[0]).toBe(3);
    await primeiro.client.executeMultiple("CREATE TABLE pai (id INTEGER PRIMARY KEY); CREATE TABLE filho (pai_id INTEGER REFERENCES pai(id) DEFERRABLE INITIALLY DEFERRED);");
    await expect(primeiro.db.transaction((tx) => tx.run(sql`INSERT INTO filho (pai_id) VALUES (99)`))).rejects.toThrow();
    expect((await primeiro.client.execute("SELECT count(*) FROM filho")).rows[0]?.[0]).toBe(0);
    await primeiro.client.execute("DROP TRIGGER incremento");
    await primeiro.client.execute("UPDATE valor SET numero = 0");
    await Promise.all([
      primeiro.db.transaction(async (tx) => { await tx.run(sql`UPDATE valor SET numero = numero + 1`); await aguardar(40); }),
      segundo.db.transaction(async (tx) => { await tx.run(sql`UPDATE valor SET numero = numero + 1`); await aguardar(40); }),
    ]);
    expect((await primeiro.client.execute("SELECT numero FROM valor")).rows[0]?.[0]).toBe(2);
    await primeiro.client.execute("UPDATE valor SET numero = 0");
    const trava = await prenderEmOutroProcesso(pathToFileURL(caminho).href);
    await segundo.db.transaction((tx) => tx.run(sql`UPDATE valor SET numero = numero + 1`));
    await trava.terminar();
    expect((await primeiro.client.execute("SELECT numero FROM valor")).rows[0]?.[0]).toBe(2);
    await primeiro.client.execute("UPDATE valor SET numero = 0");
    await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? primeiro.db : segundo.db).transaction((tx) => tx.run(sql`UPDATE valor SET numero = numero + 1`))));
    expect((await primeiro.client.execute("SELECT numero FROM valor")).rows[0]?.[0]).toBe(40);
    const transacao = await primeiro.client.transaction();
    await transacao.execute("UPDATE valor SET numero = 99");
    transacao.close();
    expect((await segundo.client.execute("SELECT numero FROM valor")).rows[0]?.[0]).toBe(40);
    expect(await verificar()).toMatchObject({ recursivos: [{ recursive_triggers: 1 }], espera: [{ timeout: 5000 }] });
    const pendente = await primeiro.client.transaction();
    const operacaoAguardando = segundo.client.execute("SELECT numero FROM valor");
    const rejeitada = expect(operacaoAguardando).rejects.toThrow();
    segundo.client.close();
    await pendente.rollback();
    await rejeitada;
    expect(await verificar()).toMatchObject({ recursivos: [{ recursive_triggers: 1 }] });
    primeiro.client.close();
    await primeiro.client.reconnect();
    expect(await verificar()).toMatchObject({ recursivos: [{ recursive_triggers: 1 }], espera: [{ timeout: 5000 }] });
    expect((await primeiro.client.execute("SELECT numero FROM valor")).rows[0]?.[0]).toBe(40);
    const reaberto = await openDatabase({ url: pathToFileURL(caminho).href });
    try { expect((await reaberto.client.execute("SELECT numero FROM valor")).rows[0]?.[0]).toBe(40); }
    finally { reaberto.client.close(); }
  } finally { primeiro.client.close(); segundo.client.close(); await rm(pasta, { recursive: true, force: true }); }
}, 30_000);

it("volta a gravar depois que outro programa segura o banco além da espera do SQLite", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-ocupado-"));
  const url = pathToFileURL(join(pasta, "local.db")).href;
  const { client, db } = await openDatabase({ url });
  const somar = () => db.transaction((tx) => tx.run(sql`UPDATE valor SET numero = numero + 1`));
  const ler = async () => (await client.execute("SELECT numero FROM valor")).rows[0]?.[0];
  try {
    await client.executeMultiple("CREATE TABLE valor (numero INTEGER NOT NULL); INSERT INTO valor VALUES (0);");
    // Cada volta deixa uma recusa de natureza diferente: a abertura da transação e a gravação fora dela.
    for (const [indice, gravar] of [somar, () => client.execute("UPDATE valor SET numero = numero + 1")].entries()) {
      const trava = await prenderEmOutroProcesso(url, 6000);
      const recusa: unknown = await gravar().then(() => null, (erro: unknown) => erro);
      expect(bancoOcupado(recusa)).toBe(true);
      await trava.terminar();
      await somar();
      await client.execute("UPDATE valor SET numero = numero + 1");
      // Uma soma do outro programa e as duas de agora. A recusada não entrou.
      expect(await ler()).toBe(3 * (indice + 1));
      expect((await client.execute("PRAGMA recursive_triggers")).rows[0]?.[0]).toBe(1);
      expect((await client.execute("PRAGMA synchronous")).rows[0]?.[0]).toBe(2);
    }
  } finally { client.close(); await rm(pasta, { recursive: true, force: true }); }
}, 40_000);
