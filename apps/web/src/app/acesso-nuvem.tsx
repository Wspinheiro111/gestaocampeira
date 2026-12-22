"use client";

import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { z } from "zod";
import { roleSchema } from "@gestao-campeira/contracts";
import { origem, requisitar } from "../lib/api";
import { lerUsuarioDaNuvem } from "../lib/sessao-jurado";
import type { Sessao } from "./terminal";

export type AcessoNuvem = { papeis: readonly Sessao["papel"][]; recusa: string };
const loginSchema = z.object({ token: z.string().min(1), papel: roleSchema });

async function entrar(email: string, senha: string, entidade: string, { papeis, recusa }: AcessoNuvem): Promise<Sessao> {
  const base = origem(process.env.NEXT_PUBLIC_CLOUD_API_URL);
  const login = loginSchema.safeParse(await requisitar("/api/v1/auth/login", undefined, { email, senha, ...(entidade ? { tenant_slug: entidade } : {}) }, base, AbortSignal.timeout(10_000)));
  const usuario = login.success && papeis.includes(login.data.papel) ? lerUsuarioDaNuvem(login.data.token) : null;
  if (!login.success || !usuario) throw new Error(recusa);
  return { token: login.data.token, base, servico: "NUVEM", usuario, papel: login.data.papel };
}

/** Entrada pela internet, com e-mail e senha. `aoEntrar` devolve o motivo quando a pessoa certa não é esta. */
export function FormularioNuvem({ botao, acesso, aoEntrar }: { botao: string; acesso: AcessoNuvem; aoEntrar: (sessao: Sessao) => string | null }) {
  const [email, setEmail] = useState(""), [senha, setSenha] = useState(""), [entidade, setEntidade] = useState("");
  const [erro, setErro] = useState(""), [ocupado, setOcupado] = useState(false), campo = useRef<HTMLInputElement>(null), campoSenha = useRef<HTMLInputElement>(null);
  useEffect(() => { campo.current?.focus(); }, []);
  async function enviar(evento: FormEvent) {
    evento.preventDefault();
    if (ocupado) return;
    const informada = senha; setSenha(""); setErro(""); setOcupado(true);
    let recusa: string | null = null;
    try { recusa = aoEntrar(await entrar(email.trim(), informada, entidade.trim(), acesso)); }
    catch (falha) { recusa = falha instanceof Error ? falha.message : "Não foi possível entrar."; }
    finally { setOcupado(false); }
    // O e-mail fica: quem erra a senha só digita a senha de novo.
    if (recusa) { setErro(recusa); campoSenha.current?.focus(); }
  }
  return <form className="acesso-nuvem" onSubmit={enviar}>
    <label>E-mail<input ref={campo} type="email" autoComplete="username" value={email} readOnly={ocupado} onChange={(evento) => setEmail(evento.target.value)} required /></label>
    <label>Senha<input ref={campoSenha} type="password" autoComplete="current-password" value={senha} readOnly={ocupado} onChange={(evento) => setSenha(evento.target.value)} required /></label>
    <label>Identificador da entidade (opcional)<input autoComplete="organization" autoCapitalize="none" spellCheck={false} value={entidade} readOnly={ocupado} onChange={(evento) => setEntidade(evento.target.value)} /></label>
    {erro && <p className="alerta" role="alert">{erro}</p>}<button className="principal" disabled={ocupado}>{ocupado ? "Entrando…" : botao}</button></form>;
}
