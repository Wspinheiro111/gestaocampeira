"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { io } from "socket.io-client";
import type { z } from "zod";
import { syncStatusSchema } from "@gestao-campeira/contracts";
import type { SyncStatus, roleSchema } from "@gestao-campeira/contracts";
import { ErroHttp, requisitar, TEXTO_SERVICO } from "../lib/api";
import type { Servico } from "../lib/api";
import { enviarAoHub } from "../lib/balcao-secretaria";
import type { PedidoBalcao, RespostaBalcao } from "../lib/balcao-secretaria";

/** `base`: endereço do serviço que atende esta sessão. */
export type Sessao = { token: string; base: string; servico: Servico; usuario: string; papel: z.infer<typeof roleSchema> };
type Respondida<T> = Exclude<RespostaBalcao<T>, { tipo: "INCERTO" }>;
type Incerto = { descricao: string; mensagem: string; tentativas: number; repetir: () => void };
export type Terminal = {
  rodeio: string; sessao: Sessao; dispositivo: string;
  /** Há um pedido em curso ou sem resposta. Nada novo pode ser enviado antes de saber o que aconteceu com ele. */
  ocupado: boolean;
  /** O serviço respondeu à última consulta. */
  conectado: boolean;
  consultar: <T>(caminho: string, resposta: z.ZodType<T>, sinal: AbortSignal, dados?: object) => Promise<T>;
  enviar: <T>(pedido: PedidoBalcao<T>, aoResponder: (resposta: Respondida<T>) => void) => boolean;
};
const Contexto = createContext<Terminal | null>(null);
export const TerminalProvider = Contexto.Provider;
export function usarTerminal(): Terminal {
  const terminal = useContext(Contexto);
  if (!terminal) throw new Error("Terminal indisponível.");
  return terminal;
}

const TENTATIVAS_SOZINHO = 6;
/**
 * Um pedido por vez em toda a tela. Sem resposta, ele fica guardado e é repetido com o mesmo identificador até o serviço dizer se gravou:
 * esquecer o pedido e começar outro é o que faria a equipe pagar duas vezes.
 */
function usarEnvio(sessao: Sessao, aoVencer: () => void) {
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
      const { token, base, servico } = atual.current;
      const resposta = await enviarAoHub(pedido, token, base, undefined, servico);
      const status = resposta.tipo === "RECUSADO" ? resposta.status : null;
      // Sessão recusada diz só que esta tentativa não entrou. Se já havia dúvida sobre a primeira, a dúvida continua.
      const semSessao = status === 401 || (status === 403 && anterior !== null && !pedido.comPin);
      if (semSessao) aoVencer();
      if (resposta.tipo === "INCERTO" || (anterior && (semSessao || status === 429))) {
        guardar({ descricao: pedido.descricao, mensagem: resposta.tipo === "CONFIRMADO" ? "" : resposta.mensagem, tentativas: (anterior?.tentativas ?? 0) + 1, repetir: () => { void tentar(pedido, aoResponder); } });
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
 * Leituras com a sessão atual. Sessão vencida abre o pedido de acesso sem desmontar a tela, para não perder o que foi digitado.
 * A recusa de uma consulta já cancelada, ou feita com a sessão anterior, não diz nada sobre a sessão que acabou de entrar.
 */
function usarLeitura({ token, base }: Sessao, aoVencer: () => void): Terminal["consultar"] {
  const vencer = useRef(aoVencer); vencer.current = aoVencer;
  const atual = useRef(token); atual.current = token;
  return useCallback(async <T,>(caminho: string, resposta: z.ZodType<T>, sinal: AbortSignal, dados?: object) => {
    try { return resposta.parse(await requisitar(caminho, token, dados, base, sinal)); }
    catch (falha) { if (falha instanceof ErroHttp && falha.status === 401 && !sinal.aborted && atual.current === token) vencer.current(); throw falha; }
  }, [token, base]);
}

/** Leitura, envio e renovação da sessão de um terminal. Quem volta é a mesma pessoa, então a tela segue de onde estava. */
export function usarSessao(sessao: Sessao, aoTrocar: (sessao: Sessao) => void) {
  const [vencida, setVencida] = useState(false);
  const vencer = useCallback(() => setVencida(true), []);
  const envio = usarEnvio(sessao, vencer), consultar = usarLeitura(sessao, vencer);
  // O pedido que ficou sem resposta é repetido assim que a sessão nova entra em vigor.
  const repetirDepois = useRef(false), repetir = envio.incerto?.repetir;
  useEffect(() => { if (repetirDepois.current) { repetirDepois.current = false; repetir?.(); } }, [sessao, repetir]);
  function renovar(nova: Sessao) { repetirDepois.current = envio.incerto !== null; aoTrocar(nova); setVencida(false); }
  return { ...envio, consultar, vencida, renovar, ocupado: envio.enviando !== null || envio.incerto !== null };
}

/** Pede o acesso por cima da tela, sem perder o que está digitado nem o pedido sem resposta. */
export function Renovar({ texto, sair, aoSair, children }: { texto: string; sair: string; aoSair: () => void; children: ReactNode }) {
  const dialogo = useRef<HTMLDialogElement>(null);
  useEffect(() => { const atual = dialogo.current; atual?.showModal(); return () => atual?.close(); }, []);
  return <dialog ref={dialogo} className="renovar" aria-labelledby="renovar-titulo" onCancel={(evento) => evento.preventDefault()}><h2 id="renovar-titulo">Sua sessão terminou</h2>
    <p>{texto}</p>{children}<button type="button" className="link" onClick={aoSair}>{sair}</button></dialog>;
}

/** O pedido saiu e ninguém sabe se foi gravado. `orientacao` diz o que não fazer enquanto a dúvida existe. */
export function PedidoSemResposta({ servico, envio: { incerto, enviando, descartar }, orientacao, children }: { servico: Servico; envio: Pick<ReturnType<typeof usarSessao>, "incerto" | "enviando" | "descartar">; orientacao: string; children?: ReactNode }) {
  if (!incerto) return null;
  return <section className="incerto" role="alert" aria-label="Pedido sem resposta"><h2>Não sabemos se a {incerto.descricao} foi gravada</h2>
    <p>{incerto.mensagem} {orientacao}</p>
    <div className="botoes"><button type="button" className="principal" disabled={enviando !== null} onClick={incerto.repetir}>{enviando ? `Perguntando ${servico === "HUB" ? "ao Hub" : "ao serviço"}…` : "Confirmar novamente"}</button>{children}
      {incerto.tentativas >= 2 && <button type="button" className="link" disabled={enviando !== null} onClick={descartar}>Já conferi e quero descartar este pedido</button>}</div></section>;
}

export function EstadoNuvem({ rodeio, sessao, semInternet }: { rodeio: string; sessao: Sessao; semInternet: string }) {
  const [estado, setEstado] = useState<SyncStatus | null>(null);
  useEffect(() => {
    const socket = io(sessao.base, { auth: { token: sessao.token }, transports: ["websocket"] });
    socket.on("connect", () => { socket.emit("rodeio:entrar", rodeio); });
    socket.on("sistema:sync_status", (dados: unknown) => { const lido = syncStatusSchema.safeParse(dados); if (lido.success) setEstado(lido.data); });
    // Sem o Hub não se sabe como está a nuvem: o último estado não é apresentado como atual.
    socket.on("disconnect", () => setEstado(null));
    return () => { socket.disconnect(); };
  }, [rodeio, sessao]);
  if (!estado) return null;
  const { modo, pendingEventsCount: pendentes } = estado, envios = `${pendentes} ${pendentes === 1 ? "registro" : "registros"} para enviar`;
  const texto = { ONLINE: pendentes ? `Nuvem: ${envios}` : "Nuvem em dia", OFFLINE: `${semInternet} (${envios})`, RECUSADO: `A nuvem recusou envios. Avise a organização (${envios})`, LOCAL: "Hub sem nuvem configurada",
    SUBSTITUIDO: `Este computador foi trocado por outro. Desligue-o e use o novo${pendentes ? ` (${pendentes} ${pendentes === 1 ? "registro não chegou" : "registros não chegaram"} à nuvem)` : ""}` }[modo];
  return <span className={modo === "RECUSADO" || modo === "SUBSTITUIDO" ? "sinal sinal-falha" : "sinal"}>{texto}</span>;
}

/** O que a tela sabe sobre o serviço que a atende. */
export function SinalConexao({ servico, conectado, falhou }: { servico: Servico; conectado: boolean; falhou: boolean }) {
  const nome = servico === "HUB" ? "Hub" : "Serviço";
  return <span className={conectado ? "sinal sinal-ok" : "sinal sinal-falha"}>{conectado ? `${nome} conectado` : falhou ? `Sem conexão ${TEXTO_SERVICO[servico].com}` : `Consultando ${servico === "HUB" ? "o Hub" : "o serviço"}…`}</span>;
}
