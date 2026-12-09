import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { local_event_store, mutation_receipts, openDatabase, rodeios, sessoes_caixa } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";

it("abre e fecha caixa no Hub com reenvio idempotente e evento transacional", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-caixa-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const rodeioId = "018f7f11-0000-7000-8000-000000000002";
  let api: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    for (const tarefa of ["migrate", "seed"]) {
      execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], {
        cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)),
        env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl },
      });
    }
    const { client, db } = await openDatabase({ url: databaseUrl });
    try { await db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, rodeioId)); }
    finally { client.close(); }
    api = await criarApi({ databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB" });
    const base = await api.listen({ host: "127.0.0.1", port: 0 });
    const login = await fetch(`${base}/api/v1/auth/login-pin`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rodeio_id: rodeioId, pin: "666666" }),
    });
    const { token } = z.object({ token: z.string() }).parse(await login.json());
    const post = (path: string, payload: object) => fetch(`${base}/api/v1/financeiro/caixa/${path}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(payload),
    });
    const abertura = { client_mutation_id: v7(), rodeio_id: rodeioId, device_id: "balcao-1", saldo_inicial_centavos: 10000 };
    const primeira = await post("abrir", abertura);
    expect(primeira.status).toBe(201);
    const dados = z.object({ sessao_id: z.string() }).parse(await primeira.json());
    const replay = await post("abrir", abertura);
    expect(await replay.json()).toEqual(dados);
    expect((await post("abrir", { ...abertura, saldo_inicial_centavos: 20000 })).status).toBe(409);
    expect((await post("abrir", { ...abertura, client_mutation_id: v7() })).status).toBe(409);
    const fechamento = { client_mutation_id: v7(), device_id: "balcao-1", saldo_declarado_centavos: 9900 };
    const encerrado = await post(`${dados.sessao_id}/fechar`, fechamento);
    expect(encerrado.status).toBe(200);
    const resposta = await encerrado.json();
    expect(await (await post(`${dados.sessao_id}/fechar`, fechamento)).json()).toEqual(resposta);
    expect((await post(`${dados.sessao_id}/fechar`, { ...fechamento, client_mutation_id: v7() })).status).toBe(409);
    const { client: consulta, db: banco } = await openDatabase({ url: databaseUrl });
    try {
      expect(await banco.select().from(sessoes_caixa)).toHaveLength(1);
      expect(await banco.select().from(local_event_store)).toHaveLength(2);
      expect(await banco.select().from(mutation_receipts)).toHaveLength(2);
    } finally { consulta.close(); }
  } finally {
    await api?.close();
    await rm(pasta, { recursive: true, force: true });
  }
}, 20_000);
