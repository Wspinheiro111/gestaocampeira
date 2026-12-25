"use client";

import { useState } from "react";
import type { ReactNode } from "react";
import { usarTerminal } from "../terminal";

/** Toda decisão que fica registrada em nome de alguém pede pelo menos isto. */
export const MOTIVO_MINIMO = 10;

/**
 * Motivo e PIN de quem decide. O PIN é da própria pessoa que entrou e sai da tela a cada tentativa; o motivo fica, para não ser digitado de novo se algo for recusado.
 * Sem `aoAssinar` com PIN (`semPin`), serve às decisões que só pedem o motivo.
 */
export function Assinatura({ botao, exemplo, semPin = false, pronto = true, falta, recusa, focar = false, aoAssinar, aoVoltar, children }: {
  botao: string; exemplo: string; semPin?: boolean; pronto?: boolean; falta?: string; recusa: string; focar?: boolean;
  aoAssinar: (assinatura: { pin: string; motivo: string }) => void; aoVoltar?: () => void; children?: ReactNode;
}) {
  const { ocupado, conectado } = usarTerminal();
  const [motivo, setMotivo] = useState(""), [pin, setPin] = useState("");
  const curto = motivo.trim().length < MOTIVO_MINIMO, semSenha = !semPin && !/^\d{6}$/.test(pin);
  return <form className="assinatura" onSubmit={(evento) => { evento.preventDefault(); if (ocupado || !conectado || !pronto || curto || semSenha) return; setPin(""); aoAssinar({ pin, motivo: motivo.trim() }); }}>
    {children}
    <label>Motivo<input autoFocus={focar} value={motivo} maxLength={1000} autoComplete="off" disabled={ocupado} placeholder={exemplo} onChange={(evento) => setMotivo(evento.target.value)} /></label>
    {!semPin && <label className="assinatura-pin">Seu PIN<input type="password" inputMode="numeric" autoComplete="off" maxLength={6} value={pin} disabled={ocupado} onChange={(evento) => setPin(evento.target.value.replace(/\D/g, ""))} /></label>}
    <p className="dica">Pelo menos {MOTIVO_MINIMO} letras no motivo. A decisão fica na auditoria com o seu nome.</p>
    {falta && !pronto && <p className="dica">{falta}</p>}
    {recusa && <p className="alerta" role="alert">{recusa}</p>}
    <div className="botoes"><button className="principal" disabled={ocupado || !conectado || !pronto || curto || semSenha}>{botao}</button>{aoVoltar && <button type="button" className="link" disabled={ocupado} onClick={aoVoltar}>Voltar</button>}</div>
  </form>;
}
