import type { Sessao } from "../app/terminal";

/**
 * Quem acabou de criar a senha pelo link entra direto na próxima tela. A sessão passa só pela memória desta aba:
 * não fica no endereço nem guardada no aparelho, e some quando a página é recarregada.
 */
let recente: Sessao | null = null;
export const passarSessao = (sessao: Sessao): void => { recente = sessao; };
export const sessaoRecente = (papeis: readonly Sessao["papel"][]): Sessao | null => recente && papeis.includes(recente.papel) ? recente : null;
export const esquecerSessao = (): void => { recente = null; };
