"use client";

import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { FormularioNuvem } from "./acesso-nuvem";
import type { AcessoNuvem } from "./acesso-nuvem";
import { ConfirmarSaida, RascunhoProvider } from "./rascunho";
import { PedidoSemResposta, Renovar, SinalConexao } from "./terminal";
import type { Sessao, usarSessao } from "./terminal";

type Lugar = Readonly<Record<string, string>>;
const igual = (a: Lugar, b: Lugar) => Object.keys(a).every((chave) => a[chave] === b[chave]);
const NENHUM: ReadonlySet<string> = new Set();

/**
 * Onde a pessoa está fica todo no endereço, para o botão voltar do navegador funcionar e um link levar direto ao ponto.
 * A tela mostra `lugar`, que só acompanha o endereço (`pedido`) quando não há mudança por salvar nem pedido em curso.
 */
export function usarNavegacao<L extends Lugar>(pedido: L, enderecoDe: (lugar: L) => string, ocupado: boolean) {
  const [abertos, setAbertos] = useState(NENHUM), alterado = abertos.size > 0;
  const [lugar, setLugar] = useState(pedido), mudou = !igual(lugar, pedido);
  if (mudou && !alterado && !ocupado) setLugar(pedido);
  const ir = useCallback((destino: L) => { window.history.pushState(null, "", enderecoDe(destino)); }, [enderecoDe]);
  const marcar = useCallback((id: string, comMudanca: boolean) => setAbertos((antes) => {
    if (antes.has(id) === comMudanca) return antes;
    const depois = new Set(antes);
    if (comMudanca) depois.add(id); else depois.delete(id);
    return depois;
  }), []);
  const descartar = useCallback(() => setAbertos(NENHUM), []);
  useEffect(() => {
    if (!alterado) return;
    const segurar = (evento: BeforeUnloadEvent) => { evento.preventDefault(); };
    window.addEventListener("beforeunload", segurar);
    return () => window.removeEventListener("beforeunload", segurar);
  }, [alterado]);
  return { lugar, mudou, alterado, ir, marcar, descartar, ficar: () => ir(lugar) };
}

/** Moldura dos painéis que falam com a nuvem: conexão, pedido sem resposta, recado, mudança por salvar e sessão vencida. */
export function PainelNuvem({ titulo, detalhe, acesso, sessao, envio, falha, carregado, navegacao, recado, aoFecharRecado, voltar, abas, avisos, aoSair, children }: {
  titulo: string; detalhe: string; acesso: AcessoNuvem; sessao: Sessao; envio: ReturnType<typeof usarSessao>; falha: string | null; carregado: boolean;
  navegacao: Pick<ReturnType<typeof usarNavegacao>, "mudou" | "alterado" | "marcar" | "descartar" | "ficar">; recado: string; aoFecharRecado: () => void;
  voltar?: { texto: string; ir: () => void } | null; abas?: ReactNode; avisos?: ReactNode; aoSair: () => void; children: ReactNode;
}) {
  const [saindo, setSaindo] = useState(false), { ocupado } = envio, { mudou, alterado, descartar, ficar } = navegacao;
  return <RascunhoProvider value={navegacao.marcar}>
    <header className="topo terminal-topo"><div className="marca"><strong>{titulo}</strong><span>{detalhe}</span></div>
      <div className="sinais" role="status"><SinalConexao servico="NUVEM" conectado={carregado && falha === null} falhou={falha !== null} /></div>
      {voltar && <button type="button" className="sair" disabled={ocupado} onClick={voltar.ir}>{voltar.texto}</button>}
      <button type="button" className="sair" disabled={ocupado} title={ocupado ? "Aguarde a resposta do serviço antes de sair" : undefined} onClick={() => { if (alterado) setSaindo(true); else aoSair(); }}>Sair</button></header>
    {abas}
    <main className="terminal painel cadastro">
      <p className="desenvolvimento">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
      <PedidoSemResposta servico="NUVEM" envio={envio} orientacao="Não envie outra vez. Repetir é seguro: o serviço reconhece o pedido e não grava em dobro." />
      <div role="status">{recado && <div className="recado"><p>{recado}</p><button type="button" className="link" onClick={aoFecharRecado}>Fechar</button></div>}</div>
      {falha && <p className="alerta" role="alert">{falha}{carregado && " Nada pode ser salvo até a conexão voltar."}</p>}
      {avisos}
      {children}
    </main>
    {alterado && !ocupado && (mudou || saindo) && <ConfirmarSaida aoFicar={() => { setSaindo(false); if (mudou) ficar(); }} aoDescartar={() => { descartar(); if (saindo) aoSair(); }} />}
    {envio.vencida && <Renovar texto="Entre de novo para continuar de onde parou. Nada do que está na tela se perde." sair="Sair e trocar de pessoa" aoSair={aoSair}>
      <FormularioNuvem botao="Continuar" acesso={acesso} aoEntrar={(nova) => { if (nova.usuario !== sessao.usuario) return "Este acesso é de outra pessoa. Saia do painel para trocar."; envio.renovar(nova); return null; }} /></Renovar>}
  </RascunhoProvider>;
}
