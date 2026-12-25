/** Quem atende a tela: o Hub do local durante o rodeio, a nuvem antes e depois dele. */
export type Servico = "HUB" | "NUVEM";
export const TEXTO_SERVICO = { HUB: { quem: "O Hub", de: "do Hub", com: "com o Hub" }, NUVEM: { quem: "O serviço", de: "do serviço", com: "com o serviço" } } as const;
export function origem(valor: string | undefined, obrigatoria = false): string {
  if (!valor) { if (obrigatoria) throw new Error("O endereço do Hub não está configurado."); return ""; }
  const url = new URL(valor);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.origin !== valor || url.username || url.password || !(url.protocol === "https:" || (local && url.protocol === "http:"))) throw new Error("Endereço da API não configurado corretamente.");
  return url.origin;
}
/** Valor de `NEXT_PUBLIC_HUB_API_URL` na cópia das telas que o próprio computador do parque serve: ele muda de número conforme a rede, e as telas acompanham. */
const MESMA_ORIGEM = "mesma-origem";
export const COPIA_DO_PARQUE = process.env.NEXT_PUBLIC_HUB_API_URL === MESMA_ORIGEM;
/** Sem Hub configurado, esta é a cópia da internet: ela não alcança a rede do parque, e as telas do dia dizem onde abrir. */
export const TEM_HUB = Boolean(process.env.NEXT_PUBLIC_HUB_API_URL);
export const SO_NO_PARQUE = "Esta tela abre pelo endereço do computador do parque, com o aparelho na mesma rede. Peça o link à organização do rodeio.";
export function origemDoHub(): string {
  if (!TEM_HUB) throw new Error(SO_NO_PARQUE);
  return origem(COPIA_DO_PARQUE ? window.location.origin : process.env.NEXT_PUBLIC_HUB_API_URL, true);
}
/** Onde ficam as páginas abertas a todos. No computador do parque o endereço da própria página só serve dentro da rede, então ele vem da compilação. */
export const origemDoPortal = (): string => origem(process.env.NEXT_PUBLIC_PORTAL_URL) || window.location.origin;
/** A API da nuvem como endereço completo, para links e QR Codes. */
export const origemDaNuvem = (): string => origem(process.env.NEXT_PUBLIC_CLOUD_API_URL) || window.location.origin;
export class ErroHttp extends Error {
  /** `corpo` guarda a resposta inteira da recusa: algumas dizem o que falta conferir. */
  constructor(readonly status: number, mensagem: string, readonly corpo: unknown = null) { super(mensagem); }
}
export async function requisitar(caminho: string, token?: string, dados?: object, base = origem(process.env.NEXT_PUBLIC_CLOUD_API_URL), sinal?: AbortSignal, cabecalhos: Readonly<Record<string, string>> = {}): Promise<unknown> {
  let resposta: Response;
  try {
    resposta = await fetch(`${base}${caminho}`, { method: dados ? "POST" : "GET", headers: { ...cabecalhos, ...(dados ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(dados ? { body: JSON.stringify(dados) } : {}), cache: "no-store", redirect: "error", ...(sinal ? { signal: sinal } : {}) });
  } catch { throw new Error("Não foi possível conectar ao serviço. Confira a rede e tente novamente."); }
  const corpo: unknown = await resposta.json().catch(() => null);
  if (!resposta.ok) throw new ErroHttp(resposta.status, typeof corpo === "object" && corpo !== null && "erro" in corpo && typeof corpo.erro === "string" ? corpo.erro : "Não foi possível completar a solicitação.", corpo);
  return corpo;
}
export function ehRegistro(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v); }
