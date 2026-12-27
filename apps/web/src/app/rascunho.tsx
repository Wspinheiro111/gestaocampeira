"use client";

import { createContext, useContext, useEffect, useId, useRef } from "react";

export type MarcarRascunho = (id: string, alterado: boolean) => void;
const Contexto = createContext<MarcarRascunho | null>(null);
export const RascunhoProvider = Contexto.Provider;

/** Enquanto houver mudança não salva, sair daqui pede confirmação. Cada formulário responde por si: um em branco não libera a saída do outro. */
export function usarRascunho(alterado: boolean): void {
  const marcar = useContext(Contexto), id = useId();
  if (!marcar) throw new Error("Rascunho indisponível.");
  useEffect(() => { marcar(id, alterado); return () => marcar(id, false); }, [id, alterado, marcar]);
}

/** Pergunta antes de jogar fora o que foi digitado. Vale para os botões da tela e para o voltar do navegador. */
export function ConfirmarSaida({ aoFicar, aoDescartar }: { aoFicar: () => void; aoDescartar: () => void }) {
  const dialogo = useRef<HTMLDialogElement>(null);
  useEffect(() => { const atual = dialogo.current; atual?.showModal(); return () => atual?.close(); }, []);
  return <dialog ref={dialogo} className="renovar" aria-labelledby="sair-titulo" onCancel={(evento) => { evento.preventDefault(); aoFicar(); }}><h2 id="sair-titulo">Há mudanças que não foram salvas</h2><p>Se sair agora, o que você digitou se perde.</p>
    <div className="acoes-linha"><button type="button" autoFocus onClick={aoFicar}>Continuar editando</button><button type="button" className="link" onClick={aoDescartar}>Sair sem salvar</button></div></dialog>;
}
