/** Desenha a imagem numa largura e altura e devolve o arquivo embutido, no formato e na qualidade pedidos. */
export type Desenhar = (largura: number, altura: number, formato: "image/webp" | "image/jpeg" | "image/png", qualidade: number) => string;
export type Medida = { largura: number; altura: number };

const ESCALAS = [1, 0.8, 0.64, 0.5, 0.4, 0.3], QUALIDADES = [0.9, 0.8, 0.7, 0.55];
/** A imagem viaja dentro do cadastro até o Hub, que não tem internet no parque: por isso precisa ser pequena. Reduz a qualidade antes do tamanho. */
export function caberNoLimite(original: Medida, caixa: Medida, limite: number, desenhar: Desenhar, transparente = true): string | null {
  const ajuste = Math.min(1, caixa.largura / original.largura, caixa.altura / original.altura);
  for (const escala of ESCALAS) {
    const largura = Math.max(1, Math.round(original.largura * ajuste * escala)), altura = Math.max(1, Math.round(original.altura * ajuste * escala));
    for (const qualidade of QUALIDADES) {
      const webp = desenhar(largura, altura, "image/webp", qualidade);
      if (webp.length <= limite) return webp;
      // Navegador que não grava WebP devolve PNG, e a qualidade não muda nada nele. Sem transparência, o JPEG resolve.
      if (webp.startsWith("data:image/webp")) continue;
      if (transparente) break;
      const jpeg = desenhar(largura, altura, "image/jpeg", qualidade);
      if (jpeg.length <= limite) return jpeg;
    }
  }
  return null;
}

const TIPOS = ["image/png", "image/jpeg", "image/webp", "image/svg+xml"], PESO_MAXIMO = 20 * 1024 * 1024;
export const TIPOS_IMAGEM = TIPOS.join(",");

/** Lê o arquivo escolhido e devolve uma cópia reduzida. Nada é enviado: tudo acontece no aparelho de quem cadastra. */
export async function reduzirImagem(arquivo: File, caixa: Medida, limite: number): Promise<string> {
  if (!TIPOS.includes(arquivo.type)) throw new Error("Escolha um arquivo de imagem PNG, JPG, WebP ou SVG.");
  if (arquivo.size > PESO_MAXIMO) throw new Error("O arquivo passa de 20 MB. Escolha um menor.");
  const endereco = URL.createObjectURL(arquivo);
  try {
    const imagem = new Image(); imagem.src = endereco;
    try { await imagem.decode(); } catch { throw new Error("Não foi possível abrir esta imagem. Tente outro arquivo."); }
    // Um SVG sem tamanho próprio é desenhado na caixa inteira.
    const original = imagem.naturalWidth && imagem.naturalHeight ? { largura: imagem.naturalWidth, altura: imagem.naturalHeight } : caixa;
    const quadro = document.createElement("canvas"), pincel = quadro.getContext("2d", { willReadFrequently: true });
    if (!pincel) throw new Error("Este navegador não consegue preparar a imagem. Use outro navegador.");
    const desenhar: Desenhar = (largura, altura, formato, qualidade) => {
      quadro.width = largura; quadro.height = altura; pincel.imageSmoothingQuality = "high"; pincel.drawImage(imagem, 0, 0, largura, altura);
      return quadro.toDataURL(formato, qualidade);
    };
    desenhar(64, 64, "image/png", 1);
    const { data } = pincel.getImageData(0, 0, 64, 64);
    const pronta = caberNoLimite(original, caixa, limite, desenhar, data.some((valor, indice) => indice % 4 === 3 && valor < 255));
    if (!pronta) throw new Error("A imagem ficou grande demais mesmo reduzida. Escolha uma mais simples.");
    return pronta;
  } finally { URL.revokeObjectURL(endereco); }
}
