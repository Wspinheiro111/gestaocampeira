import { ehRegistro, requisitar } from "./api";

const chaveDe = (base: string | undefined, rodeio: string) => `gestaocampeira:aparelho:${base ?? ""}:${rodeio}`;
/** O navegador pode negar o armazenamento. Sem ele o aparelho entra como um desconhecido, que é o que acontecia antes. */
function lerPapel(chave: string): string | null { try { return localStorage.getItem(chave); } catch { return null; } }
function guardarPapel(chave: string, papel: string): void { try { localStorage.setItem(chave, papel); } catch { /* navegador sem armazenamento */ } }

/**
 * Entrada com o PIN de seis dígitos. O aparelho guarda o papel que recebeu e se apresenta na próxima vez: os PINs errados de um desconhecido não deixam de fora quem já trabalha neste rodeio.
 * `dePassagem` é a comissão assinando no tablet de outra pessoa, que continua sendo o dono do aparelho.
 */
export async function entrarComPin(rodeio: string, pin: string, { base, sinal, dePassagem = false }: { base?: string; sinal?: AbortSignal; dePassagem?: boolean } = {}): Promise<unknown> {
  const chave = chaveDe(base, rodeio), aparelho = lerPapel(chave);
  const login = await requisitar("/api/v1/auth/login-pin", undefined, { rodeio_id: rodeio, pin, ...(aparelho ? { aparelho } : {}) }, base, sinal);
  if (!dePassagem && ehRegistro(login) && typeof login.aparelho === "string") guardarPapel(chave, login.aparelho);
  return login;
}
