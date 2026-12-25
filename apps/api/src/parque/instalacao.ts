import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { pacoteParqueSchema } from "@gestao-campeira/contracts";
import type { PacoteParque } from "@gestao-campeira/contracts";
import { criarSegredos } from "./segredos.js";
import type { SegredosParque } from "./segredos.js";

/** Instalação do computador do parque com um código. Sem isto, valem só as credenciais escritas à mão no ambiente da nuvem. */
export const instalacaoSchema = z.object({
  segredo: z.string().min(32),
  /** Endereço público desta API: é de lá que o computador baixa o programa e é com ela que ele conversa. */
  apiPublica: z.url().refine((valor) => {
    const url = new URL(valor), local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return valor === url.origin && (url.protocol === "https:" || (url.protocol === "http:" && local));
  }, "Use o endereço https público da API, sem barra no fim."),
  /** Pasta com o pacote do parque e o manifesto dele. */
  pacoteDir: z.string().min(1),
});
export type Instalacao = { segredos: SegredosParque; pacote: PacoteParque; pasta: string; roteiro: string; comando: (codigo: string) => string };
const ROTEIRO = fileURLToPath(new URL("../../assets/instalar.sh", import.meta.url));

/** Pacote ausente ou pela metade impede a API de subir: descobrir isso no parque, na véspera do rodeio, é tarde. */
export async function prepararInstalacao({ segredo, apiPublica, pacoteDir }: z.infer<typeof instalacaoSchema>): Promise<Instalacao> {
  const pasta = resolve(pacoteDir), pacote = pacoteParqueSchema.parse(JSON.parse(await readFile(resolve(pasta, "manifesto.json"), "utf8")));
  const { size } = await stat(resolve(pasta, pacote.arquivo));
  if (size !== pacote.bytes) throw new Error(`O pacote do parque ${pacote.arquivo} tem ${size} bytes e o manifesto diz ${pacote.bytes}.`);
  const roteiro = await readFile(ROTEIRO, "utf8");
  if (!roteiro.includes("__NUVEM__")) throw new Error("O roteiro de instalação não tem onde escrever o endereço da nuvem.");
  // O Ubuntu de mesa não traz o curl. O wget vem em todos.
  return { segredos: criarSegredos(segredo), pacote, pasta, roteiro: roteiro.replaceAll("__NUVEM__", apiPublica), comando: (codigo) => `wget -qO- ${apiPublica}/instalar | sudo bash -s -- ${codigo}` };
}
