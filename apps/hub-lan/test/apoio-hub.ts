import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { criarApi } from "@gestao-campeira/api";
import type { ConfiguracaoApi } from "@gestao-campeira/api";
import { openDatabase } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, vi } from "vitest";
import { z } from "zod";

export const TENANT = "018f7f11-0000-7000-8000-000000000001", RODEIO = "018f7f11-0000-7000-8000-000000000002", SLUG = "38-rodeio-santo-angelo";
export const C1 = "018f7f11-0000-7000-8000-000000000004", VP = "018f7f11-0000-7000-8000-000000000005";
export const DUPLA = "018f7f11-0000-7000-8000-000000000014", QUARTETO = "018f7f11-0000-7000-8000-000000000016", VACA = "018f7f11-0000-7000-8000-000000000017", INDIVIDUAL = "018f7f11-0000-7000-8000-000000000018";
const segredo = "segredo-exclusivo-dos-cenarios-com-o-hub-real-32-bytes", credencial = "credencial-exclusiva-dos-cenarios-com-o-hub-real";
const pastaHub = fileURLToPath(new URL("../", import.meta.url)), pastaBanco = fileURLToPath(new URL("../../../packages/db/", import.meta.url));
type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];

export async function portaLivre(): Promise<number> {
  const servidor = createServer();
  servidor.listen(0, "127.0.0.1");
  await once(servidor, "listening");
  const endereco = servidor.address();
  if (!endereco || typeof endereco === "string") throw new Error("Porta de teste indisponível.");
  servidor.close();
  await once(servidor, "close");
  return endereco.port;
}

/** Impressora de rede de teste: guarda os bytes de cada conexão, sem mandar nada de volta, como a térmica na porta 9100. */
export async function ligarImpressora(porta: number) {
  const trabalhos: Buffer[] = [];
  const servidor = createServer((socket) => {
    const partes: Buffer[] = [];
    socket.on("data", (parte: Buffer) => { partes.push(parte); });
    socket.on("error", () => undefined);
    socket.once("end", () => { trabalhos.push(Buffer.concat(partes)); });
  });
  servidor.listen(porta, "127.0.0.1");
  await once(servidor, "listening");
  return { trabalhos, async desligar(): Promise<void> { if (!servidor.listening) return; servidor.close(); await once(servidor, "close"); } };
}

/**
 * Nuvem real e o processo real do Hub (`src/index.ts`), com o rodeio de demonstração copiado da nuvem para ele.
 * `contas` são os PINs que entram no Hub; `preparar` ajusta a nuvem antes da cópia; `variaveis` completam o ambiente do processo.
 */
export async function subirHub<Conta extends string>({ contas, preparar, variaveis = {}, nuvem: opcoesNuvem = {} }: {
  contas: Readonly<Record<Conta, string>>; preparar?: (db: Banco) => Promise<unknown>; variaveis?: Readonly<Record<string, string>>; nuvem?: Partial<ConfiguracaoApi>;
}) {
  const limpezas: (() => Promise<unknown>)[] = [];
  const encerrar = async () => { for (const limpar of limpezas.splice(0).reverse()) await limpar(); };
  try {
    const pasta = await mkdtemp(join(tmpdir(), "camp-hub-real-"));
    limpezas.push(() => rm(pasta, { recursive: true, force: true }));
    const urlNuvem = pathToFileURL(join(pasta, "nuvem.db")).href, urlHub = pathToFileURL(join(pasta, "hub.db")).href, device = v7();
    const rodar = (tarefa: string, url: string) => execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], { cwd: pastaBanco, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url } });
    rodar("migrate", urlNuvem); rodar("seed", urlNuvem); rodar("migrate", urlHub);
    const nuvem = await openDatabase({ url: urlNuvem });
    limpezas.push(async () => { nuvem.client.close(); });
    await preparar?.(nuvem.db);
    const cloud = await criarApi({ databaseUrl: urlNuvem, jwtSecret: segredo, webOrigin: "http://localhost:3000", hubSyncCredentials: [{ tenantId: TENANT, token: credencial }], ...opcoesNuvem });
    limpezas.push(() => cloud.close());
    const urlApi = await cloud.listen({ host: "127.0.0.1", port: 0 });
    const login = await cloud.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: "patrao@sentinela.com.br", senha: "campeira123" } });
    const inicio = await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${RODEIO}/iniciar-operacao`, headers: { authorization: `Bearer ${login.json().token}` }, payload: { client_mutation_id: v7() } });
    expect(inicio.statusCode, inicio.body).toBe(200);

    const porta = await portaLivre(), base = `http://127.0.0.1:${porta}`;
    let processo: ChildProcess | undefined, saida = "";
    async function ligar(): Promise<number> {
      const novo = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { cwd: pastaHub, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NODE_ENV: "test", HUB_PORT: String(porta), HUB_DATABASE_URL: urlHub, JWT_SECRET: segredo,
        WEB_ORIGIN: "http://localhost:3000", CLOUD_API_URL: urlApi, HUB_SYNC_TOKEN: credencial, HUB_DEVICE_ID: device, SYNC_PUSH_INTERVAL_MS: "250", PRINTER_MODE: "PREVIEW_ONLY", ...variaveis } });
      processo = novo;
      for (const fluxo of [novo.stdout, novo.stderr]) fluxo?.on("data", (dados: Buffer) => { saida = (saida + dados.toString()).slice(-8000); });
      await vi.waitFor(async () => {
        if (novo.exitCode !== null || novo.signalCode !== null) throw new Error(`O Hub encerrou ao iniciar: ${saida}`);
        expect((await fetch(`${base}/api/v1/canchas/${C1}/estado-jurado`)).status).toBe(401);
      }, { timeout: 30_000, interval: 100 });
      if (!novo.pid) throw new Error("Processo do Hub sem identificador.");
      return novo.pid;
    }
    /** SIGKILL equivale à queda de energia: nada do encerramento ordenado roda. */
    async function derrubar(sinal: "SIGKILL" | "SIGTERM"): Promise<void> {
      const atual = processo;
      if (!atual || atual.exitCode !== null || atual.signalCode !== null) return;
      const fim = once(atual, "exit");
      atual.kill(sinal);
      await fim;
      await expect(fetch(base)).rejects.toThrow();
    }
    limpezas.push(() => derrubar("SIGKILL"));
    const pid = await ligar();
    const carga = await fetch(`${base}/api/v1/sync/bootstrap/${RODEIO}`, { method: "POST", headers: { authorization: `Bearer ${credencial}`, "content-type": "application/json" }, body: JSON.stringify({ client_mutation_id: v7() }) });
    expect(carga.status, await carga.clone().text()).toBe(200);

    const tokens = new Map<string, string>();
    for (const [conta, pin] of Object.entries(contas)) {
      const resposta = await fetch(`${base}/api/v1/auth/login-pin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rodeio_id: RODEIO, pin }) });
      expect(resposta.status, await resposta.clone().text()).toBe(200);
      tokens.set(conta, z.object({ token: z.string() }).parse(await resposta.json()).token);
    }
    const token = (conta: Conta): string => {
      const valor = tokens.get(conta);
      if (!valor) throw new Error(`Conta sem sessão: ${conta}`);
      return valor;
    };
    async function chamar(conta: Conta, metodo: "GET" | "POST", caminho: string, corpo?: object) {
      const resposta = await fetch(`${base}/api/v1/${caminho}`, { method: metodo, headers: { authorization: `Bearer ${token(conta)}`, ...(corpo ? { "content-type": "application/json" } : {}) }, ...(corpo ? { body: JSON.stringify(corpo) } : {}) });
      const dados: unknown = await resposta.json();
      return { status: resposta.status, dados };
    }
    /** Lê o banco do Hub por uma conexão própria, sem passar pela API testada. */
    async function noBancoDoHub<T>(ler: (db: Banco) => Promise<T>): Promise<T> {
      const banco = await openDatabase({ url: urlHub });
      try { return await ler(banco.db); } finally { banco.client.close(); }
    }
    return { base, pid, ligar, derrubar, token, chamar, noBancoDoHub, nuvem, cloud, credencial, device, encerrar, aoEncerrar: (limpar: () => Promise<unknown>) => { limpezas.push(limpar); } };
  } catch (erro) { await encerrar(); throw erro; }
}
