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
export class ErroHttp extends Error {
  /** `corpo` guarda a resposta inteira da recusa: algumas dizem o que falta conferir. */
  constructor(readonly status: number, mensagem: string, readonly corpo: unknown = null) { super(mensagem); }
}
export async function requisitar(caminho: string, token?: string, dados?: object, base = origem(process.env.NEXT_PUBLIC_CLOUD_API_URL), sinal?: AbortSignal): Promise<unknown> {
  let resposta: Response;
  try {
    resposta = await fetch(`${base}${caminho}`, { method: dados ? "POST" : "GET", headers: { ...(dados ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(dados ? { body: JSON.stringify(dados) } : {}), cache: "no-store", redirect: "error", ...(sinal ? { signal: sinal } : {}) });
  } catch { throw new Error("Não foi possível conectar ao serviço. Confira a rede e tente novamente."); }
  const corpo: unknown = await resposta.json().catch(() => null);
  if (!resposta.ok) throw new ErroHttp(resposta.status, typeof corpo === "object" && corpo !== null && "erro" in corpo && typeof corpo.erro === "string" ? corpo.erro : "Não foi possível completar a solicitação.", corpo);
  return corpo;
}
export function ehRegistro(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v); }
