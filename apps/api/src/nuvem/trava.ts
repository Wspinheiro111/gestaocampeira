import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { ErroNuvem } from "./ambiente.js";

/**
 * Uma tarefa por vez, mesmo quando a outra corre em outro programa ou em outro contêiner. Quem chega depois espera. A trava é do sistema operacional e
 * fica com um `flock` que vive enquanto este programa mantém a conversa com ele: se este cair, a trava se solta sozinha.
 */
export async function umaPorVez<T>(arquivo: string, esperarSegundos: number, fazer: () => Promise<T>): Promise<T> {
  await mkdir(dirname(arquivo), { recursive: true });
  const guarda = spawn("flock", ["-w", String(esperarSegundos), arquivo, "cat"], { stdio: ["pipe", "pipe", "ignore"] });
  // Se o `flock` desistir de esperar, a conversa acaba do lado de lá. Quem conta isso é o fim dele, logo abaixo.
  guarda.stdin.on("error", () => undefined);
  const fim = new Promise<void>((resolver) => { guarda.once("close", () => { resolver(); }); });
  await new Promise<void>((resolver, rejeitar) => {
    guarda.once("error", (erro) => { rejeitar(new ErroNuvem(`O programa flock, que põe uma cópia de cada vez, não abriu: ${erro.message}`)); });
    guarda.once("close", () => { rejeitar(new ErroNuvem("Outra cópia está em andamento e não terminou a tempo. Tente de novo mais tarde.")); });
    // O `cat` só começa com a trava na mão, e devolve o que recebe.
    guarda.stdout.once("data", () => { resolver(); });
    guarda.stdin.write("vez\n");
  });
  try { return await fazer(); } finally { guarda.stdin.end(); await fim; }
}
