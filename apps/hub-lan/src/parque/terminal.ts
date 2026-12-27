import { createInterface } from "node:readline/promises";
import { ErroParque } from "./sistema.js";

/*
 * Conversa com quem está instalando. Sem alguém no teclado, como numa instalação automática, nada fica esperando resposta: vale a opção segura ou o
 * comando para e diz qual opção informar.
 */
export const temGente = (): boolean => process.stdin.isTTY === true && process.stdout.isTTY === true && !process.argv.includes("--sem-perguntas");
export const dizer = (texto: string): void => { console.log(texto); };
export const passo = (texto: string): void => { console.log(`\n> ${texto}`); };

export async function perguntar(texto: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await terminal.question(`${texto} `)).trim(); } finally { terminal.close(); }
}
export async function confirmar(texto: string, semGente: boolean): Promise<boolean> {
  if (!temGente()) return semGente;
  for (;;) { const resposta = (await perguntar(`${texto} [s/n]`)).toLowerCase(); if (/^s(im)?$/.test(resposta)) return true; if (/^n([aã]o)?$/.test(resposta)) return false; }
}
/** Uma opção só dispensa a pergunta. `semGente` explica o que informar no comando quando não há quem responda. */
export async function escolher<T>(titulo: string, opcoes: readonly { nome: string; valor: T }[], semGente: string): Promise<T> {
  const [unica, ...outras] = opcoes;
  if (!unica) throw new Error("Escolha sem opções.");
  if (!outras.length) return unica.valor;
  if (!temGente()) throw new ErroParque(semGente);
  dizer(`\n${titulo}`); for (const [i, { nome }] of opcoes.entries()) dizer(`  ${i + 1}. ${nome}`);
  for (;;) { const escolhida = opcoes[Number(await perguntar(`Digite o número, de 1 a ${opcoes.length}:`)) - 1]; if (escolhida) return escolhida.valor; }
}
