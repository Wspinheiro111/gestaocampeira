import { readFile } from "node:fs/promises";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, rgb } from "pdf-lib";
import { limpar } from "./csv.js";

let fonte: Promise<Uint8Array> | undefined;
function carregarFonte() {
  return fonte ??= readFile(new URL("../../assets/DejaVuSans.ttf", import.meta.url)).catch((erro: unknown) => { fonte = undefined; throw erro; });
}
const PRETO = rgb(0, 0, 0), VERDE = rgb(0.05, 0.25, 0.12);

/** Folha A4 de texto corrido, com quebra de linha e de página. O título se repete no alto das páginas seguintes. */
export async function criarFolha(titulo: string) {
  const documento = await PDFDocument.create();
  documento.registerFontkit(fontkit);
  const letra = await documento.embedFont(await carregarFonte(), { subset: true });
  const caracteres = new Set(letra.getCharacterSet());
  const textoSeguro = (texto: string) => Array.from(limpar(texto), (item) => caracteres.has(item.codePointAt(0) ?? 0) ? item : "�").join("");
  const margem = 36, altura = 841.89, largura = 595.28, passo = 13, limite = largura - 2 * margem;
  const tamanhoDe = (destaque: boolean) => destaque ? 10 : 9;
  const larguras = new Map<string, number>();
  const medir = (texto: string, tamanhoFonte: number) => {
    const chave = `${tamanhoFonte}:${texto}`;
    const guardada = larguras.get(chave);
    if (guardada !== undefined) return guardada;
    const valor = letra.widthOfTextAtSize(texto, tamanhoFonte);
    larguras.set(chave, valor);
    return valor;
  };
  let pagina = documento.addPage([largura, altura]);
  let numeroPagina = 1;
  let y = altura - margem;

  function quebrar(texto: string, tamanhoFonte: number, disponivel: number): string[] {
    const linhas: string[] = [];
    let linha = "", larguraLinha = 0;
    const fechar = () => { linhas.push(linha); linha = ""; larguraLinha = 0; };
    for (const palavra of textoSeguro(texto).split(/\s+/u)) {
      const larguraPalavra = medir(palavra, tamanhoFonte);
      const espaco = linha ? medir(" ", tamanhoFonte) : 0;
      if (linha && larguraLinha + espaco + larguraPalavra > disponivel) fechar();
      if (larguraPalavra > disponivel) {
        for (const caractere of palavra) {
          const larguraCaractere = medir(caractere, tamanhoFonte);
          if (linha && larguraLinha + larguraCaractere > disponivel) fechar();
          linha += caractere; larguraLinha += larguraCaractere;
        }
      } else {
        if (linha) { linha += " "; larguraLinha += medir(" ", tamanhoFonte); }
        linha += palavra; larguraLinha += larguraPalavra;
      }
    }
    fechar();
    return linhas;
  }
  /** Garante lugar para a próxima linha, abrindo outra página se preciso. */
  function reservar(linhas = 1): void {
    if (y >= margem + passo * linhas) return;
    pagina = documento.addPage([largura, altura]); y = altura - margem;
    pagina.drawText(textoSeguro(`${titulo} | Continuação — Página ${++numeroPagina}`), { x: margem, y, size: 9, font: letra, color: VERDE });
    y -= passo * 2;
  }
  function desenhar(texto: string, destaque: boolean, valor?: string): void {
    reservar();
    const size = tamanhoDe(destaque), color = destaque ? VERDE : PRETO;
    pagina.drawText(texto || " ", { x: margem, y, size, font: letra, color });
    if (valor) pagina.drawText(valor, { x: margem + limite - medir(valor, size), y, size, font: letra, color });
    y -= passo;
  }

  escrever(titulo, true);
  function escrever(texto: string, destaque = false): void {
    for (const linha of quebrar(texto, tamanhoDe(destaque), limite)) desenhar(linha, destaque);
  }
  return {
    escrever,
    /** Título de seção: deixa um respiro e não fica sozinho no pé da página. */
    secao(texto: string): void {
      y -= passo / 2;
      reservar(3);
      escrever(texto, true);
    },
    /** Rótulo à esquerda e valor alinhado à direita. */
    valor(rotulo: string, valor: string, destaque = false): void {
      const seguro = textoSeguro(valor), size = tamanhoDe(destaque);
      quebrar(rotulo, size, limite - medir(seguro, size) - 12).forEach((linha, indice) => { desenhar(linha, destaque, indice === 0 ? seguro : undefined); });
    },
    salvar: (): Promise<Uint8Array> => documento.save({ useObjectStreams: true }),
  };
}
