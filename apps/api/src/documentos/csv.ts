import { strToU8 } from "fflate";

export type Celula = string | number | null | { centavos: number };
export const limpar = (valor: string) => valor.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/gu, " ").trim();

/** Reais com vírgula e sem separador de milhar, como a planilha em português lê um número. */
export function emReais(centavos: number): string {
  const digitos = String(Math.abs(centavos)).padStart(3, "0");
  return `${centavos < 0 ? "-" : ""}${digitos.slice(0, -2)},${digitos.slice(-2)}`;
}

// O apóstrofo impede fórmulas ao abrir o arquivo em planilhas. Dinheiro é sempre número nosso e precisa continuar somável.
function celula(valor: Celula): string {
  if (typeof valor === "object" && valor !== null) return emReais(valor.centavos);
  let texto = limpar(String(valor ?? ""));
  if (/^[\s]*[=+\-@]/u.test(texto)) texto = `'${texto}`;
  return `"${texto.replace(/"/gu, '""')}"`;
}

/** UTF-8 com BOM e ponto e vírgula, para abrir direto no Excel em português. */
export function escreverCsv(linhas: readonly (readonly Celula[])[]): Uint8Array {
  return strToU8(`\uFEFF${linhas.map((linha) => linha.map(celula).join(";")).join("\r\n")}\r\n`);
}
