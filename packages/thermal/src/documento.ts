import { EscPosBuilder, resolveEncoding } from "escpos-builder-ts";

export type PerfilBobina = {
  larguraMm: 58 | 80;
  codificacao: "cp850" | "cp860";
};

export type LinhaImpressa =
  | { texto: string; destaque?: true; centro?: true }
  | { elemento: "separador" }
  | { elemento: "qr"; destino: string };

const PONTUACAO: Readonly<Record<string, string>> = { "—": "-", "–": "-", "−": "-", "“": "\"", "”": "\"", "„": "\"", "‘": "'", "’": "'", "…": "...", "•": "·" };

/** O que falta na tabela da impressora sairia como "?". Usa a pontuação simples ou a letra sem o sinal, e só onde a tabela não tem o original. */
function naTabela(texto: string, codificacao: PerfilBobina["codificacao"]): string {
  const { encode } = resolveEncoding(codificacao);
  const existe = (trecho: string) => trecho.includes("?") || !encode(trecho).includes(63);
  return Array.from(texto.normalize("NFC"), (letra) => existe(letra) ? letra : PONTUACAO[letra] ?? letra.normalize("NFD").replace(/\p{M}/gu, "")).join("");
}

function linhasDeTexto(texto: string, largura: number): string[] {
  const palavras = texto.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().split(/\s+/u);
  const linhas: string[] = [];
  let atual = "";
  for (const palavra of palavras) {
    const caracteres = Array.from(palavra);
    const espaco = atual ? " " : "";
    if (Array.from(atual).length + espaco.length + caracteres.length <= largura) {
      atual += espaco + palavra;
      continue;
    }
    if (atual) linhas.push(atual);
    for (let index = 0; index < caracteres.length; index += largura) {
      const parte = caracteres.slice(index, index + largura).join("");
      if (index + largura >= caracteres.length) atual = parte;
      else linhas.push(parte);
    }
  }
  linhas.push(atual);
  return linhas;
}

export function renderizarDocumento(perfil: PerfilBobina, documento: readonly LinhaImpressa[]): Uint8Array {
  const colunas = perfil.larguraMm === 58 ? 32 : 48;
  const impressora = new EscPosBuilder({ width: colunas, encoding: perfil.codificacao }).init();
  for (const linha of documento) {
    if ("texto" in linha) {
      const tamanho = linha.destaque ? 2 : 1;
      impressora.align(linha.centro ? "center" : "left").size(tamanho, tamanho);
      for (const texto of linhasDeTexto(naTabela(linha.texto, perfil.codificacao), colunas / tamanho)) impressora.textLine(texto);
      impressora.size(1, 1);
    } else if (linha.elemento === "qr") {
      impressora.align("center").qrcode(linha.destino, { size: 4, errorCorrection: "M" }).newline().align("left");
    } else {
      impressora.align("left").rule("-");
    }
  }
  return impressora.feed(3).cut().build();
}

export function centavosInteiros(valor: number): bigint {
  if (!Number.isSafeInteger(valor)) throw new RangeError("Informe um valor inteiro em centavos.");
  return BigInt(valor);
}

export function formatarReais(centavos: bigint): string {
  const negativo = centavos < 0n;
  const modulo = negativo ? -centavos : centavos;
  const reais = new Intl.NumberFormat("pt-BR").format(modulo / 100n);
  const resto = String(modulo % 100n).padStart(2, "0");
  return `${negativo ? "-" : ""}R$ ${reais},${resto}`;
}
