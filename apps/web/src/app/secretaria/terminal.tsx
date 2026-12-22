"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { z } from "zod";
import { ErroHttp, requisitar } from "../../lib/api";
import { enviarAoHub } from "../../lib/balcao-secretaria";
import type { PedidoBalcao, RespostaBalcao } from "../../lib/balcao-secretaria";

export type Sessao = { token: string; hub: string; usuario: string };
type Respondida<T> = Exclude<RespostaBalcao<T>, { tipo: "INCERTO" }>;
type Incerto = { descricao: string; mensagem: string; tentativas: number; repetir: () => void };
export type Terminal = {
  rodeio: string; sessao: Sessao; dispositivo: string;
  /** Há um pedido em curso ou sem resposta. Nada novo pode ser enviado antes de saber o que aconteceu com ele. */
  ocupado: boolean;
  /** O Hub respondeu à última consulta. */
  conectado: boolean;
  consultar: <T>(caminho: string, resposta: z.ZodType<T>, sinal: AbortSignal, dados?: object) => Promise<T>;
  enviar: <T>(pedido: PedidoBalcao<T>, aoResponder: (resposta: Respondida<T>) => void) => boolean;
};
const Contexto = createContext<Terminal | null>(null);
export const TerminalProvider = Contexto.Provider;
export function usarTerminal(): Terminal {
  const terminal = useContext(Contexto);
  if (!terminal) throw new Error("Terminal da secretaria indisponível.");
  return terminal;
}

const TENTATIVAS_SOZINHO = 6;
/**
 * Um pedido por vez em toda a tela. Sem resposta, ele fica guardado e é repetido com o mesmo identificador até o Hub dizer se gravou:
 * esquecer o pedido e começar outro é o que faria a equipe pagar duas vezes.
 */
export function usarEnvio(sessao: Sessao, aoVencer: () => void) {
  const [enviando, setEnviando] = useState<string | null>(null);
  const [incerto, setIncerto] = useState<Incerto | null>(null);
  const atual = useRef(sessao); atual.current = sessao;
  const trava = useRef(false), pendente = useRef<Incerto | null>(null);
  const guardar = (novo: Incerto | null) => { pendente.current = novo; setIncerto(novo); };

  async function tentar<T>(pedido: PedidoBalcao<T>, aoResponder: (resposta: Respondida<T>) => void): Promise<void> {
    if (trava.current) return;
    trava.current = true; setEnviando(pedido.descricao);
    const anterior = pendente.current;
    try {
      const resposta = await enviarAoHub(pedido, atual.current.token, atual.current.hub);
      // Sessão recusada diz só que esta tentativa não entrou. Se já havia dúvida sobre a primeira, a dúvida continua.
      const semSessao = resposta.tipo === "RECUSADO" && (resposta.status === 401 || (anterior !== null && resposta.status === 403));
      if (semSessao) aoVencer();
      if (resposta.tipo === "INCERTO" || (semSessao && anterior)) {
        guardar({ descricao: pedido.descricao, mensagem: resposta.mensagem, tentativas: (anterior?.tentativas ?? 0) + 1, repetir: () => { void tentar(pedido, aoResponder); } });
        return;
      }
      guardar(null);
      if (!semSessao) aoResponder(resposta);
    } finally { trava.current = false; setEnviando(null); }
  }
  function enviar<T>(pedido: PedidoBalcao<T>, aoResponder: (resposta: Respondida<T>) => void): boolean {
    if (trava.current || pendente.current) return false;
    void tentar(pedido, aoResponder);
    return true;
  }
  useEffect(() => {
    if (!incerto || incerto.tentativas > TENTATIVAS_SOZINHO) return;
    const prazo = setTimeout(incerto.repetir, Math.min(10_000, 1000 * 2 ** (incerto.tentativas - 1)));
    return () => clearTimeout(prazo);
  }, [incerto]);
  const emAberto = enviando !== null || incerto !== null;
  useEffect(() => {
    if (!emAberto) return;
    const segurar = (evento: BeforeUnloadEvent) => { evento.preventDefault(); };
    window.addEventListener("beforeunload", segurar);
    return () => window.removeEventListener("beforeunload", segurar);
  }, [emAberto]);
  return { enviar, enviando, incerto, descartar: () => guardar(null) };
}

/**
 * Leituras com a sessão atual. Sessão vencida abre o pedido de PIN sem desmontar a tela, para não perder a equipe digitada.
 * A recusa de uma consulta já cancelada, ou feita com a sessão anterior, não diz nada sobre a sessão que acabou de entrar.
 */
export function usarLeitura({ token, hub }: Sessao, aoVencer: () => void): Terminal["consultar"] {
  const vencer = useRef(aoVencer); vencer.current = aoVencer;
  const atual = useRef(token); atual.current = token;
  return useCallback(async <T,>(caminho: string, resposta: z.ZodType<T>, sinal: AbortSignal, dados?: object) => {
    try { return resposta.parse(await requisitar(caminho, token, dados, hub, sinal)); }
    catch (falha) { if (falha instanceof ErroHttp && falha.status === 401 && !sinal.aborted && atual.current === token) vencer.current(); throw falha; }
  }, [token, hub]);
}
