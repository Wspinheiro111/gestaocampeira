import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import type { EscopoJurado } from "./offline-db";

const escopoSchema = z.strictObject({ tenant_id: uuidV7Schema, rodeio_id: uuidV7Schema, cancha_id: uuidV7Schema, usuario_id: uuidV7Schema });
const registroSchema = z.strictObject({ token: z.string().min(1).max(8192), escopo: escopoSchema });
const claimsSchema = z.object({ sub: uuidV7Schema, tenant_id: uuidV7Schema, rodeio_id: uuidV7Schema, aud: z.literal("campeira-hub"), iss: z.literal("gestaocampeira"), exp: z.number().int().positive() });
const chave = (cancha: string, rodeio: string) => `gestaocampeira:sessao-jurado:${cancha}:${rodeio}`;
const chaveLancamentos = (cancha: string, rodeio: string) => `gestaocampeira:lancamentos-abertos:${cancha}:${rodeio}`;

function conteudoDoToken(token: string): unknown {
  const partes = token.split(".");
  if (partes.length !== 3 || !partes[1]) return null;
  const conteudo = partes[1].replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(conteudo.padEnd(Math.ceil(conteudo.length / 4) * 4, "=")));
}
/** Leitura local das claims; somente o Hub verifica a assinatura. */
export function lerClaims(token: string): z.infer<typeof claimsSchema> | null {
  try { return claimsSchema.parse(conteudoDoToken(token)); } catch { return null; }
}
/** De quem é a sessão aberta na nuvem com e-mail e senha. Serve só para a tela saber se quem voltou é a mesma pessoa. */
export function lerUsuarioDaNuvem(token: string): string | null {
  try { return z.object({ sub: uuidV7Schema, aud: z.literal("campeira-cloud") }).parse(conteudoDoToken(token)).sub; } catch { return null; }
}

/** Expiração e escopo da sessão guardada neste aparelho. */
function conferir(entrada: unknown, cancha: string, rodeio: string): { token: string; escopo: EscopoJurado; expiraEm: number } | null {
  try {
    const { token, escopo } = registroSchema.parse(entrada);
    const claims = lerClaims(token);
    if (!claims || claims.exp * 1000 <= Date.now() || cancha !== escopo.cancha_id || rodeio !== escopo.rodeio_id || claims.sub !== escopo.usuario_id || claims.tenant_id !== escopo.tenant_id || claims.rodeio_id !== escopo.rodeio_id) return null;
    return { token, escopo, expiraEm: claims.exp * 1000 };
  } catch { return null; }
}

export function guardarSessaoJurado(token: string, escopo: EscopoJurado): boolean {
  const registro = { token, escopo };
  if (!conferir(registro, escopo.cancha_id, escopo.rodeio_id)) return false;
  try { sessionStorage.setItem(chave(escopo.cancha_id, escopo.rodeio_id), JSON.stringify(registro)); return true; }
  catch { return false; }
}
export function lerSessaoJurado(cancha: string, rodeio: string) {
  try {
    const texto = sessionStorage.getItem(chave(cancha, rodeio));
    if (!texto) return null;
    const sessao = conferir(JSON.parse(texto), cancha, rodeio);
    if (!sessao) sessionStorage.removeItem(chave(cancha, rodeio));
    return sessao;
  } catch {
    try { sessionStorage.removeItem(chave(cancha, rodeio)); } catch { /* armazenamento indisponível */ }
    return null;
  }
}
export function apagarSessaoJurado(cancha: string, rodeio: string): void {
  try { sessionStorage.removeItem(chave(cancha, rodeio)); sessionStorage.removeItem(chaveLancamentos(cancha, rodeio)); } catch { /* a saída também limpa a sessão em memória */ }
}
/** Lembra, nesta aba, que o jurado estava lançando: depois de uma recarga a tela volta para onde ele parou. */
export function marcarLancamentosAbertos({ cancha_id, rodeio_id, usuario_id }: EscopoJurado): void {
  try { sessionStorage.setItem(chaveLancamentos(cancha_id, rodeio_id), usuario_id); } catch { /* sem armazenamento, a volta exige o toque */ }
}
export function lancamentosEstavamAbertos({ cancha_id, rodeio_id, usuario_id }: EscopoJurado): boolean {
  try { return sessionStorage.getItem(chaveLancamentos(cancha_id, rodeio_id)) === usuario_id; } catch { return false; }
}
