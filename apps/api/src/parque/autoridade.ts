import { createHash, createPublicKey } from "node:crypto";
import type { KeyObject } from "node:crypto";

/**
 * Número que identifica a autoridade de certificados de um CTG. Ele vai no nome do certificado e na tela da direção: computadores com o mesmo
 * número são aceitos pelos mesmos aparelhos. Sai da parte pública da chave, então nada nele ajuda quem não tem a chave.
 */
export function numeroAutoridade(chave: KeyObject | string): string {
  const publica = typeof chave === "string" || chave.type === "private" ? createPublicKey(chave) : chave;
  return createHash("sha256").update(publica.export({ type: "spki", format: "der" })).digest("hex").slice(0, 8).toUpperCase();
}
