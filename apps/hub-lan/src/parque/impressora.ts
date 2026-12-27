import { createConnection } from "node:net";
import { renderizarDocumento } from "@gestao-campeira/thermal";
import { enviarImpressao } from "../print/bridge.js";
import type { Impressora, Papel } from "./configuracao.js";
import { ErroParque, rodar, tentar } from "./sistema.js";
import type { Endereco } from "./rede.js";
import { faixa, vizinhos } from "./rede.js";

export const PORTA_IMPRESSORA = 9100, FILA_USB = "campeira-termica";

export function portaAberta(ip: string, porta: number, limiteMs: number): Promise<boolean> {
  return new Promise((resolver) => {
    const conexao = createConnection({ host: ip, port: porta });
    const fim = (aberta: boolean) => { conexao.destroy(); resolver(aberta); };
    conexao.setTimeout(limiteMs, () => { fim(false); }); conexao.once("error", () => { fim(false); }); conexao.once("connect", () => { fim(true); });
  });
}
/** Procura quem atende na porta das térmicas. Em rede muito grande olha só os vizinhos mais próximos: impressora fica perto do computador. */
export async function procurarNaRede({ ip, prefixo }: Pick<Endereco, "ip" | "prefixo">): Promise<string[]> {
  const alvos = vizinhos(faixa(ip, Math.max(prefixo, 24))).filter((alvo) => alvo !== ip), fila = [...alvos], achadas = new Set<string>();
  await Promise.all(Array.from({ length: 64 }, async () => { for (let alvo = fila.shift(); alvo; alvo = fila.shift()) if (await portaAberta(alvo, PORTA_IMPRESSORA, 700)) achadas.add(alvo); }));
  return alvos.filter((alvo) => achadas.has(alvo));
}
/** Impressoras ligadas por USB que o sistema enxerga, prontas ou não. */
export async function procurarNoCabo(): Promise<{ filas: string[]; usb: string[] }> {
  const [filas, aparelhos] = await Promise.all([tentar("lpstat", ["-e"]), tentar("lpinfo", ["--include-schemes", "usb", "-v"], { limiteMs: 20_000 })]);
  return { filas: filas.codigo === 0 ? filas.saida.split("\n").map((linha) => linha.trim()).filter(Boolean) : [], usb: aparelhos.codigo === 0 ? aparelhos.saida.split("\n").flatMap((linha) => /^direct (usb:\/\/\S+)$/.exec(linha.trim())?.[1] ?? []) : [] };
}
/** Fila sem tradução: o programa já manda os comandos da térmica, e qualquer driver no meio estragaria o papel. */
export async function criarFilaUsb(aparelho: string): Promise<Impressora> {
  await rodar("lpadmin", ["-p", FILA_USB, "-E", "-v", aparelho, "-m", "raw", "-o", "printer-error-policy=retry-current-job"]);
  return { modo: "SPOOLER", fila: FILA_USB };
}
export const nomeDaImpressora = (impressora: Impressora): string => impressora.modo === "TCP" ? `${impressora.host}${impressora.porta === PORTA_IMPRESSORA ? "" : `:${impressora.porta}`}` : impressora.modo === "SPOOLER" ? `fila ${impressora.fila}` : "nenhuma";

/** Papel curto, com as letras que costumam sair trocadas quando a tabela da impressora é outra. */
export async function imprimirTeste(impressora: Impressora, papel: Papel, computador: { nome: string; entidade: string }): Promise<void> {
  const separador = { elemento: "separador" } as const;
  const papelPronto = renderizarDocumento(papel, [{ texto: computador.entidade, centro: true }, { texto: "TESTE DE IMPRESSÃO", centro: true }, separador, { texto: `Computador: ${computador.nome}` }, { texto: "Confira: ação, laçador, três, avó, você" }, separador,
    { texto: "Se as letras acima saíram certas, está pronta.", centro: true }]);
  try { await enviarImpressao(impressora, papelPronto); } catch { throw new ErroParque(`A impressora (${nomeDaImpressora(impressora)}) não aceitou o teste. Confira se está ligada, com papel e na mesma rede.`); }
}
