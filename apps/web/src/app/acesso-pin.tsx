"use client";

import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { z } from "zod";
import { roleSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { origemDoHub, requisitar } from "../lib/api";
import { lerClaims } from "../lib/sessao-jurado";
import { SoNoParque } from "./so-no-parque";
import type { Sessao } from "./terminal";

export type AcessoPin = { papeis: readonly Sessao["papel"][]; rotulo: string; recusa: string; enderecoIncompleto: string };
const loginSchema = z.object({ token: z.string().min(1), papel: roleSchema });

async function entrar(rodeio: string, pin: string, { papeis, recusa, enderecoIncompleto }: AcessoPin): Promise<Sessao> {
  if (!uuidV7Schema.safeParse(rodeio).success) throw new Error(enderecoIncompleto);
  const base = origemDoHub();
  const login = loginSchema.safeParse(await requisitar("/api/v1/auth/login-pin", undefined, { rodeio_id: rodeio, pin }, base, AbortSignal.timeout(10_000)));
  const claims = login.success && papeis.includes(login.data.papel) ? lerClaims(login.data.token) : null;
  if (!login.success || !claims) throw new Error(recusa);
  return { token: login.data.token, base, servico: "HUB", usuario: claims.sub, papel: login.data.papel };
}

/** Entrada pelo Hub com o PIN de seis dígitos. `aoEntrar` devolve o motivo quando a pessoa certa não é esta. */
export function FormularioPin({ rodeio, botao, acesso, aoEntrar }: { rodeio: string; botao: string; acesso: AcessoPin; aoEntrar: (sessao: Sessao) => string | null }) {
  const [pin, setPin] = useState(""); const [erro, setErro] = useState(""); const [ocupado, setOcupado] = useState(false);
  const campo = useRef<HTMLInputElement>(null);
  useEffect(() => { if (!ocupado) campo.current?.focus(); }, [ocupado]);
  async function enviar(evento: FormEvent) {
    evento.preventDefault();
    if (ocupado) return;
    const informado = pin; setPin(""); setErro(""); setOcupado(true);
    try { setErro(aoEntrar(await entrar(rodeio, informado, acesso)) ?? ""); }
    catch (falha) { setErro(falha instanceof Error ? falha.message : "Não foi possível entrar."); }
    finally { setOcupado(false); }
  }
  return <SoNoParque><form onSubmit={enviar}><label>{acesso.rotulo}<input ref={campo} type="password" inputMode="numeric" autoComplete="off" pattern="[0-9]{6}" maxLength={6} value={pin} disabled={ocupado} onChange={(evento) => setPin(evento.target.value.replace(/\D/g, ""))} required /></label>
    {erro && <p className="alerta" role="alert">{erro}</p>}<button className="principal" disabled={ocupado}>{ocupado ? "Entrando…" : botao}</button></form></SoNoParque>;
}
