import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// Processos reais usados pelos testes de navegador, sempre com banco e portas temporários.
export const raiz = fileURLToPath(new URL("../../../../", import.meta.url));
export const exec = promisify(execFile);
export async function portaLivre() {
  const servidor = createServer();
  await new Promise((resolve, reject) => { servidor.once("error", reject); servidor.listen(0, "127.0.0.1", resolve); });
  const endereco = servidor.address();
  if (!endereco || typeof endereco === "string") throw new Error("Porta de teste indisponível.");
  await new Promise((resolve, reject) => servidor.close(erro => erro ? reject(erro) : resolve()));
  return endereco.port;
}
export async function aguardar(url, processo) {
  const fim = Date.now() + 45_000;
  while (Date.now() < fim) {
    if (processo.exitCode !== null) throw new Error("O serviço de teste encerrou antes de ficar pronto.");
    try { await fetch(url, { signal: AbortSignal.timeout(1000) }); return; } catch { await new Promise(resolve => setTimeout(resolve, 200)); }
  }
  throw new Error("O serviço de teste não ficou disponível.");
}
export function iniciar(args, env) {
  const processo = spawn("pnpm", args, { cwd: raiz, env: { ...process.env, ...env }, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  let saida = "";
  for (const stream of [processo.stdout, processo.stderr]) stream.on("data", dados => { saida = (saida + dados.toString()).slice(-12_000); });
  return { processo, saida: () => saida };
}
export async function encerrar(servico) {
  if (!servico || !servico.processo.pid) return;
  const processo = servico.processo;
  const terminou = processo.exitCode === null ? new Promise(resolve => processo.once("exit", resolve)) : Promise.resolve();
  try { if (process.platform === "win32") processo.kill("SIGTERM"); else process.kill(-processo.pid, "SIGTERM"); } catch { /* o grupo de teste já terminou */ }
  let timer;
  await Promise.race([terminou, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
  if (timer) clearTimeout(timer);
  if (processo.exitCode === null) { try { if (process.platform === "win32") processo.kill("SIGKILL"); else process.kill(-processo.pid, "SIGKILL"); } catch { /* o grupo de teste já terminou */ } }
}

/** O que a pessoa estava vendo quando o roteiro parou: endereço, títulos e avisos. Sem o que ela digitou. */
export const naTela = async pagina => pagina.isClosed() ? "página fechada" : pagina.evaluate(() => `${location.pathname} (${document.visibilityState})\n${[...document.querySelectorAll("h1, h2, [role=alert], [role=status], dialog[open]")].map(item => item.textContent.trim()).filter(Boolean).join(" | ").slice(0, 600)}`).catch(erro => `sem resposta da página: ${erro.message}`);

/**
 * Tudo o que a tela deixou gravado no navegador, para o teste procurar sessão e dado pessoal. O papel do aparelho fica gravado de propósito e sai à parte,
 * depois de conferir que ele só diz de quem é o aparelho. Que ele não serve de sessão quem prova é `tentativas-pin.test.ts`.
 */
export async function guardadoNoNavegador(pagina) {
  const [local, ...resto] = await pagina.evaluate(() => [{ ...localStorage }, { ...sessionStorage }, document.cookie]);
  for (const [chave, papel] of Object.entries(local)) if (chave.startsWith("gestaocampeira:aparelho:")) {
    assert.deepEqual(Object.keys(JSON.parse(Buffer.from(papel.split(".")[1] ?? "", "base64url").toString())).sort(), ["aparelho_de", "aud", "exp", "iat", "iss", "rodeio_id"]);
    delete local[chave];
  }
  return JSON.stringify([local, ...resto]);
}
