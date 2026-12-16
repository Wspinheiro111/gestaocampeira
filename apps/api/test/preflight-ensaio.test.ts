import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { strToU8, zipSync } from "fflate";
import { PDFDocument } from "pdf-lib";
import { local_event_store, openDatabase, rodeios, tenants } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { criarApi } from "../src/app.js";
import { conferirContingenciaEnsaio, executarEnsaio } from "../src/preflight/ensaio.js";

it("recusa contingência do ensaio com arquivo ausente, PDF inválido ou armadas divergentes", async () => {
  const documento = await PDFDocument.create();
  documento.addPage();
  const pdf = await documento.save();
  const csv = strToU8('"Inscrição";"Resultado"\r\n' + ["Positiva", "Negativa", "Positiva", "Negativa", "Positiva"].map((resultado) => `"ENSAIO-1";"${resultado}"\r\n`).join(""));
  await expect(conferirContingenciaEnsaio(zipSync({ "contingencia.pdf": pdf, "contingencia.csv": csv }))).resolves.toBeUndefined();
  await expect(conferirContingenciaEnsaio(zipSync({ "contingencia.pdf": pdf }))).rejects.toThrow();
  await expect(conferirContingenciaEnsaio(zipSync({ "contingencia.pdf": strToU8("inválido"), "contingencia.csv": csv }))).rejects.toThrow();
  await expect(conferirContingenciaEnsaio(zipSync({ "contingencia.pdf": pdf, "contingencia.csv": strToU8('"Inscrição";"Resultado"\r\n"ENSAIO-1";"Positiva"\r\n') }))).rejects.toThrow();
});

it("executa cinco armadas e homologação em arquivo isolado sem alterar o banco operacional", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-ensaio-teste-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const token = "credencial-interna-do-hub-exclusiva-do-teste-local";
  const deviceId = v7();
  let api: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl } });
    api = await criarApi({ databaseUrl, jwtSecret: "segredo-exclusivo-de-ensaio-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB", hubSyncToken: token, hubDeviceId: deviceId });
    const chamar = (authorization: string | undefined, payload: object) => api!.inject({ method: "POST", url: "/api/v1/preflight/ensaio-cinco-armadas", ...(authorization ? { headers: { authorization } } : {}), payload });
    expect((await chamar(undefined, { client_mutation_id: v7() })).statusCode).toBe(401);
    expect((await chamar(`Bearer ${token}`, { client_mutation_id: "inválido" })).statusCode).toBe(422);
    const id = v7();
    const resposta = await chamar(`Bearer ${token}`, { client_mutation_id: id });
    expect(resposta.statusCode, resposta.body).toBe(200);
    expect(resposta.json()).toEqual({ client_mutation_id: id, hub_device_id: deviceId, armadas: 5, volta_homologada: true, dados_de_ensaio_removidos: true, aprova_preflight: false });
    expect(resposta.headers["cache-control"]).toBe("no-store");
    expect((await readdir(pasta)).filter((nome) => nome.startsWith(".gestaocampeira-ensaio-"))).toEqual([]);
    const { client, db } = await openDatabase({ url: databaseUrl });
    try { expect(await db.select().from(rodeios)).toEqual([]); expect(await db.select().from(tenants)).toEqual([]); expect(await db.select().from(local_event_store)).toEqual([]); }
    finally { client.close(); }
  } finally { await api?.close(); await rm(pasta, { recursive: true, force: true }); }
}, 30_000);

it("não declara sucesso quando não pode criar o diretório isolado", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-ensaio-ausente-"));
  try { await expect(executarEnsaio(join(pasta, "inexistente"))).rejects.toThrow(); }
  finally { await rm(pasta, { recursive: true, force: true }); }
});

it("mantém ensaios simultâneos isolados e remove seus diretórios", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-ensaio-simultaneo-"));
  try {
    await Promise.all([executarEnsaio(pasta), executarEnsaio(pasta)]);
    expect(await readdir(pasta)).toEqual([]);
  } finally { await rm(pasta, { recursive: true, force: true }); }
}, 30_000);
