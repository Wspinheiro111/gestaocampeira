import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/** Fecha um texto para guardar no banco. `dono` amarra o conteúdo à linha: copiar para outra não abre. */
export type Guarda = { fechar(texto: string, dono: string): string; abrir(fechado: string, dono: string): string };

const VERSAO = "v1", NONCE = 12, SELO = 16;

/** AES-256-GCM. A senha só existe na configuração da nuvem: uma cópia do banco sozinha não abre nada. */
export function criarGuarda(senha: string): Guarda {
  const chave = Buffer.from(hkdfSync("sha256", senha, "gestaocampeira", "credenciais-de-recebimento", 32));
  return {
    fechar(texto, dono) {
      const nonce = randomBytes(NONCE), cifra = createCipheriv("aes-256-gcm", chave, nonce, { authTagLength: SELO }).setAAD(Buffer.from(dono));
      const conteudo = Buffer.concat([cifra.update(texto, "utf8"), cifra.final()]);
      return `${VERSAO}.${Buffer.concat([nonce, cifra.getAuthTag(), conteudo]).toString("base64url")}`;
    },
    abrir(fechado, dono) {
      const [versao, corpo] = fechado.split("."), bytes = Buffer.from(corpo ?? "", "base64url");
      if (versao !== VERSAO || bytes.length < NONCE + SELO) throw new Error("Credencial guardada em formato desconhecido.");
      const cifra = createDecipheriv("aes-256-gcm", chave, bytes.subarray(0, NONCE), { authTagLength: SELO }).setAAD(Buffer.from(dono)).setAuthTag(bytes.subarray(NONCE, NONCE + SELO));
      return Buffer.concat([cifra.update(bytes.subarray(NONCE + SELO)), cifra.final()]).toString("utf8");
    },
  };
}
