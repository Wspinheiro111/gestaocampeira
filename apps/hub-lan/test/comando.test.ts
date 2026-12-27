import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { v7 } from "uuid";
import { describe, expect, it } from "vitest";

/** Roda o comando como quem instala o computador: processo próprio, com as variáveis do ambiente. */
function rodar(acao: "carregar" | "recuperar", argumentos: string[], variaveis: Record<string, string>) {
  const { HUB_SYNC_TOKEN: _credencial, HUB_PORT: _porta, ...ambiente } = process.env;
  return new Promise<{ saiu: number | null; saida: string; erro: string }>((resolver) => {
    const processo = execFile(process.execPath, ["--import", "tsx", `src/${acao}.ts`, ...argumentos], { cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...ambiente, ...variaveis } }, (_erro, saida, erro) => resolver({ saiu: processo.exitCode, saida: saida.trim(), erro: erro.trim() }));
  });
}
/** Porta que ninguém está ouvindo. */
async function portaLivre(): Promise<string> {
  const servidor = createServer(); await new Promise<void>((pronto) => servidor.listen(0, "127.0.0.1", pronto));
  const endereco = servidor.address(); await new Promise((fechado) => servidor.close(fechado));
  if (endereco === null || typeof endereco === "string") throw new Error("Porta indisponível.");
  return String(endereco.port);
}

describe.each(["carregar", "recuperar"] as const)("comando %s", (acao) => {
  it("diz o que falta, em uma frase, e sai com erro sem tocar em nada", async () => {
    const rodeio = v7(), HUB_SYNC_TOKEN = "credencial-de-teste-com-mais-de-32-caracteres", HUB_PORT = await portaLivre();
    expect(await rodar(acao, [], { HUB_SYNC_TOKEN })).toEqual({ saiu: 1, saida: "", erro: "Informe o identificador do rodeio, como o painel mostra em Computador do parque." });
    expect(await rodar(acao, ["38-rodeio"], { HUB_SYNC_TOKEN })).toMatchObject({ saiu: 1, erro: "Informe o identificador do rodeio, como o painel mostra em Computador do parque." });
    expect(await rodar(acao, [rodeio], {})).toEqual({ saiu: 1, saida: "", erro: "Falta HUB_SYNC_TOKEN, a mesma credencial com que o Hub foi ligado." });
    expect(await rodar(acao, [rodeio], { HUB_SYNC_TOKEN, HUB_PORT: "abc" })).toMatchObject({ saiu: 1, erro: "HUB_PORT precisa ser um número de porta, como 3444." });
    expect(await rodar(acao, [rodeio], { HUB_SYNC_TOKEN, HUB_PORT })).toEqual({ saiu: 1, saida: "", erro: `O Hub não respondeu na porta ${HUB_PORT}. Ligue o Hub neste computador e rode de novo.` });
  }, 60_000);
});
