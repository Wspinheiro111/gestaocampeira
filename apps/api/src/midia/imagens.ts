import { createHash } from "node:crypto";

/** Imagem enviada pelo painel e guardada no próprio cadastro: funciona no parque sem internet. */
const EMBUTIDA = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/;
const ASSINATURAS: Record<string, (bytes: Buffer) => boolean> = {
  "image/png": (bytes) => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/jpeg": (bytes) => bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
  "image/webp": (bytes) => bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP",
};

/** Os bytes só valem se forem mesmo do tipo declarado: SVG e HTML disfarçados não chegam a uma tela pública. */
export function lerImagemEmbutida(valor: string): { tipo: string; bytes: Buffer } | null {
  const [, tipo, base64] = EMBUTIDA.exec(valor) ?? [];
  if (!tipo || !base64) return null;
  const bytes = Buffer.from(base64, "base64");
  return ASSINATURAS[tipo]?.(bytes) ? { tipo, bytes } : null;
}
export const versaoDaImagem = (valor: string) => createHash("sha256").update(valor).digest("hex").slice(0, 12);

/** Endereço que a tela pública pode pôr em `src`. Só aceita HTTPS, arquivo do próprio site ou imagem embutida, servida por rota própria. */
export function enderecoPublico(valor: string | null, patrocinadorId: string, tipo: "logo" | "banner"): string | null {
  if (!valor) return null;
  if (valor.startsWith("data:")) return lerImagemEmbutida(valor) ? `/api/v1/midia/patrocinadores/${patrocinadorId}/${tipo}?v=${versaoDaImagem(valor)}` : null;
  if (/^\/(?!\/|api\/)[\w./-]+$/.test(valor) && !valor.includes("..")) return valor;
  const url = URL.canParse(valor) ? new URL(valor) : null;
  return url?.protocol === "https:" && !url.username && !url.password ? url.href : null;
}
