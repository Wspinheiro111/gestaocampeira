import { mkdtemp, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { criarApi } from "@gestao-campeira/api";
import { expect, it } from "vitest";
import { criarHub } from "../src/app.js";

it("sobe o Hub local com audiência própria e sem a entrada pública de escrita da nuvem", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-test-hub-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const opcoes = { databaseUrl, jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "https://campeira.local" };
  let hub: Awaited<ReturnType<typeof criarHub>> | undefined;
  let nuvem: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], {
      cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)),
      env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl },
    });
    await expect(criarHub({ ...opcoes, databaseUrl: "libsql://gestaocampeira.example" })).rejects.toThrow(/arquivo local/);
    hub = await criarHub(opcoes);
    nuvem = await criarApi({ ...opcoes, databaseUrl: pathToFileURL(join(pasta, "cloud.db")).href });
    const origem = await hub.listen({ host: "127.0.0.1", port: 0 });
    const id = "018f7f11-0000-7000-8000-000000000002";
    const credenciais = { sub: "018f7f11-0000-7000-8000-000000000001", tenant_id: id };
    const tokenNuvem = nuvem.jwt.sign(credenciais);
    const tokenHub = hub.jwt.sign(credenciais);
    expect(() => hub?.jwt.verify(tokenNuvem)).toThrow();
    expect(hub.jwt.verify(tokenHub)).toMatchObject(credenciais);
    const escrita = await fetch(`${origem}/api/v1/publico/rodeios/festa/pre-fila`, { method: "POST" });
    expect(escrita.status).toBe(404);
  } finally {
    await hub?.close();
    await nuvem?.close();
    await rm(pasta, { recursive: true, force: true });
  }
});
