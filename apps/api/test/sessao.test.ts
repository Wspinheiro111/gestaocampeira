import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hash } from "bcryptjs";
import { audit_logs, canchas, homologacao_pin, openDatabase, rodeios, tenants, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";

function id(n: number): string {
  return `018f7f11-0000-7000-8000-${String(n).padStart(12, "0")}`;
}

it("autentica via HTTP, aplica RBAC, isola tenant e rodeio da sessão por PIN e, na nuvem, só aceita o PIN do jurado", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-test-api-"));
  const databaseUrl = pathToFileURL(join(pasta, "api.db")).href;
  const data = "2026-12-08T12:00:00.000Z";
  let api: Awaited<ReturnType<typeof criarApi>> | undefined, hub: typeof api;
  try {
    execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], {
      cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)),
      env: { ...process.env, DATABASE_URL: databaseUrl },
    });
    const { client, db } = await openDatabase({ url: databaseUrl });
    try {
      await db.insert(tenants).values([1, 2].map((n) => ({
        id: id(n), nome_entidade: `CTG ${n}`, slug: `ctg-${n}`, cidade: "Santo Ângelo", uf: "RS", created_at: data, updated_at: data,
      })));
      const pin = await hash("123456", 4);
      const password = await hash("senha-de-teste", 4);
      await db.insert(usuarios).values([
        { id: id(10), tenant_id: id(1), nome: "Diretor", role: "DIRETOR_CAMPEIRO", email: "diretor@example.invalid", password_hash: password, pin_cancha_hash: pin, created_at: data },
        { id: id(11), tenant_id: id(1), nome: "Narrador", role: "NARRADOR", pin_cancha_hash: await hash("987654", 4), created_at: data },
        { id: id(12), tenant_id: id(1), nome: "Jurado", role: "JUIZ", pin_cancha_hash: await hash("246813", 4), created_at: data },
      ]);
      await db.insert(rodeios).values([20, 21, 22].map((n) => ({
        id: id(n), tenant_id: n === 22 ? id(2) : id(1), nome: `Rodeio ${n}`, slug: `rodeio-${n}`, local_parque: "Parque",
        cidade: "Santo Ângelo", uf: "RS", data_inicio: "2026-12-08", data_fim: "2026-12-09", status: "INSCRICOES_ABERTAS", created_at: data, updated_at: data,
      })));
      await db.insert(canchas).values([{ id: id(30), tenant_id: id(1), rodeio_id: id(20), nome: "Cancha da entidade", codigo: "C1", created_at: data },
        { id: id(31), tenant_id: id(2), rodeio_id: id(22), nome: "Cancha de outra entidade", codigo: "C2", created_at: data }]);
    } finally { client.close(); }
    const opcoes = { databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000" };
    api = await criarApi(opcoes);
    const base = await api.listen({ host: "127.0.0.1", port: 0 });
    const login = (rota: string, corpo: object) => fetch(`${base}/api/v1/auth/${rota}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(corpo),
    });
    const preVoo = (numero: number, token?: string) => fetch(`${base}/api/v1/rodeios/${id(numero)}/preflight`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    const obterToken = async (resposta: Response) => {
      expect(resposta.status).toBe(200);
      expect(resposta.headers.get("cache-control")).toBe("no-store");
      return z.object({ token: z.string() }).parse(await resposta.json()).token;
    };
    expect((await preVoo(20)).status).toBe(401);
    expect((await fetch(`${base}/api/v1/rodeios`)).status).toBe(401);
    expect((await login("login", { email: "diretor@example.invalid", senha: "incorreta" })).status).toBe(401);
    const token = await obterToken(await login("login", { email: "DIRETOR@example.invalid", senha: "senha-de-teste" }));
    const lista = await fetch(`${base}/api/v1/rodeios`, { headers: { authorization: `Bearer ${token}` } });
    expect(lista.status).toBe(200);
    expect(lista.headers.get("cache-control")).toBe("no-store");
    expect(z.object({ rodeios: z.array(z.object({ id: z.string() })) }).parse(await lista.json()).rodeios.map((item) => item.id)).toEqual([id(20), id(21)]);
    expect((await preVoo(20, token)).status).toBe(200);
    expect((await preVoo(22, token)).status).toBe(404);
    const listarCanchas = (numero: number, credencial: string) => fetch(`${base}/api/v1/rodeios/${id(numero)}/canchas`, { headers: { authorization: `Bearer ${credencial}` } });
    const listaCanchas = await listarCanchas(20, token);
    expect(listaCanchas.status).toBe(200);
    expect(z.object({ canchas: z.array(z.object({ id: z.string() })) }).parse(await listaCanchas.json()).canchas.map(c => c.id)).toEqual([id(30)]);
    expect((await listarCanchas(22, token)).status).toBe(404);
    const iniciar = (corpo: object, credencial: string) => fetch(`${base}/api/v1/rodeios/${id(20)}/iniciar-operacao`, {
      method: "POST", headers: { authorization: `Bearer ${credencial}`, "content-type": "application/json" }, body: JSON.stringify(corpo),
    });
    const tentativa = { client_mutation_id: v7() };
    expect((await iniciar(tentativa, token)).status).toBe(409);
    expect((await iniciar({ ...tentativa, override: { pin: "654321", motivo: "Equipamento reserva disponível" } }, token)).status).toBe(403);
    const autorizado = { ...tentativa, override: { pin: "123456", motivo: "Equipamento reserva disponível" } };
    const respostasConcorrentes = await Promise.all([iniciar(autorizado, token), iniciar(autorizado, token)]);
    expect(respostasConcorrentes.map((resposta) => resposta.status)).toEqual([200, 200]);
    expect((await iniciar({ ...autorizado, override: { ...autorizado.override, motivo: "Outro motivo para liberação" } }, token)).status).toBe(409);
    const { client: verificacao, db: banco } = await openDatabase({ url: databaseUrl });
    try {
      expect(await banco.select().from(audit_logs)).toHaveLength(1);
      expect(await banco.select().from(homologacao_pin)).toHaveLength(1);
    } finally { verificacao.close(); }
    const pinToken = api.jwt.sign({ sub: id(10), tenant_id: id(1), rodeio_id: id(20) });
    expect((await fetch(`${base}/api/v1/rodeios`, { headers: { authorization: `Bearer ${pinToken}` } })).status).toBe(403);
    expect((await preVoo(20, pinToken)).status).toBe(200);
    expect((await listarCanchas(20, pinToken)).status).toBe(200);
    expect((await listarCanchas(21, pinToken)).status).toBe(404);
    expect((await preVoo(21, pinToken)).status).toBe(404);
    // Quem adivinhar o PIN do diretor pela internet recebe a mesma resposta de um PIN que não existe.
    const recusado = { erro: "Credenciais inválidas." };
    for (const pin of ["123456", "987654", "111222"]) {
      const resposta = await login("login-pin", { rodeio_id: id(20), pin });
      expect([resposta.status, await resposta.json()], pin).toEqual([401, recusado]);
    }
    const jurado = await obterToken(await login("login-pin", { rodeio_id: id(20), pin: "246813" }));
    expect((await listarCanchas(20, jurado)).status).toBe(200);
    expect((await listarCanchas(21, jurado)).status).toBe(404);
    expect((await preVoo(20, jurado)).status).toBe(403);
    expect((await login("login-pin", { rodeio_id: id(22), pin: "246813" })).status).toBe(401);

    hub = await criarApi({ ...opcoes, servico: "HUB" });
    const noParque = (rodeio: number, pin: string) => hub?.inject({ method: "POST", url: "/api/v1/auth/login-pin", payload: { rodeio_id: id(rodeio), pin } });
    for (const [pin, papel] of [["123456", "DIRETOR_CAMPEIRO"], ["987654", "NARRADOR"], ["246813", "JUIZ"]] as const) {
      expect((await noParque(20, pin))?.json(), papel).toMatchObject({ papel });
    }
    expect((await noParque(22, "123456"))?.statusCode).toBe(401);
  } finally {
    await api?.close();
    await hub?.close();
    await rm(pasta, { recursive: true, force: true });
  }
}, 15_000);
