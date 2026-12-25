"use client";

import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { v7 } from "uuid";
import { z } from "zod";
import { esqueciSenhaRespostaSchema, esqueciSenhaSchema, roleSchema, VALIDADE_PEDIDO_MINUTOS } from "@gestao-campeira/contracts";
import { origem, requisitar } from "../lib/api";
import { lerUsuarioDaNuvem } from "../lib/sessao-jurado";
import { esquecerSessao, sessaoRecente } from "../lib/sessao-recente";
import { QuandoPronta } from "./quando-pronta";
import type { Sessao } from "./terminal";

export type AcessoNuvem = { papeis: readonly Sessao["papel"][]; recusa: string };
const loginSchema = z.object({ token: z.string().min(1), papel: roleSchema });

export async function entrar(email: string, senha: string, entidade: string, { papeis, recusa }: AcessoNuvem): Promise<Sessao> {
  const base = origem(process.env.NEXT_PUBLIC_CLOUD_API_URL);
  const login = loginSchema.safeParse(await requisitar("/api/v1/auth/login", undefined, { email, senha, ...(entidade ? { tenant_slug: entidade } : {}) }, base, AbortSignal.timeout(10_000)));
  const usuario = login.success && papeis.includes(login.data.papel) ? lerUsuarioDaNuvem(login.data.token) : null;
  if (!login.success || !usuario) throw new Error(recusa);
  return { token: login.data.token, base, servico: "NUVEM", usuario, papel: login.data.papel };
}

/** Sessão de um painel. Quem acabou de criar a senha pelo link já chega com a sua. */
export function usarEntrada(papeis: readonly Sessao["papel"][]) {
  const estado = useState<Sessao | null>(() => sessaoRecente(papeis));
  useEffect(esquecerSessao, []);
  return estado;
}

/** A resposta é igual para qualquer e-mail: a tela não diz se a conta existe. */
function EsqueciSenha({ inicial, aoVoltar }: { inicial: string; aoVoltar: () => void }) {
  const [email, setEmail] = useState(inicial), [erro, setErro] = useState(""), [ocupado, setOcupado] = useState(false), [resposta, setResposta] = useState<{ envio: boolean; email: string } | null>(null);
  const pedido = useRef({ email: "", id: "" }), titulo = useRef<HTMLHeadingElement>(null);
  useEffect(() => { titulo.current?.focus(); }, [resposta]);
  async function pedir(evento: FormEvent) {
    evento.preventDefault();
    if (ocupado) return;
    // O mesmo pedido repetido leva o mesmo identificador: sem resposta, tentar de novo não gera outro link.
    if (pedido.current.email !== email) pedido.current = { email, id: v7() };
    const corpo = esqueciSenhaSchema.safeParse({ client_mutation_id: pedido.current.id, email });
    if (!corpo.success) { setErro("Confira o e-mail."); return; }
    setErro(""); setOcupado(true);
    try { setResposta({ ...esqueciSenhaRespostaSchema.parse(await requisitar("/api/v1/acesso/esqueci", undefined, corpo.data, undefined, AbortSignal.timeout(10_000))), email: corpo.data.email }); }
    catch (falha) { setErro(falha instanceof Error ? falha.message : "Não foi possível pedir o link."); }
    finally { setOcupado(false); }
  }
  if (resposta) return <section className="acesso-nuvem" aria-label="Senha nova"><h2 ref={titulo} tabIndex={-1}>{resposta.envio ? "Confira o seu e-mail" : "Peça um link para criar a senha"}</h2>
    {resposta.envio ? <><p>Se <strong>{resposta.email}</strong> tiver acesso ao sistema, o link para criar uma senha nova chega em alguns minutos. Ele vale por {VALIDADE_PEDIDO_MINUTOS} minutos.</p><p>Não chegou? Olhe o lixo eletrônico. Se mesmo assim não vier, peça o link a quem cuida do seu acesso: a equipe pede ao patrão, e o patrão, à administração do sistema.</p></>
      : <p>O envio por e-mail ainda não está ligado neste sistema. Quem é da equipe pede o link ao patrão. O patrão pede à administração do sistema.</p>}
    <button type="button" className="link" onClick={aoVoltar}>Voltar à entrada</button></section>;
  return <form className="acesso-nuvem" aria-label="Senha nova" noValidate onSubmit={pedir}><h2 ref={titulo} tabIndex={-1}>Criar uma senha nova</h2><p>Informe o e-mail da sua conta para receber o link.</p>
    <label>E-mail<input type="email" autoComplete="username" value={email} readOnly={ocupado} onChange={(evento) => setEmail(evento.target.value)} /></label>
    {erro && <p className="alerta" role="alert">{erro}</p>}<button className="principal" disabled={ocupado}>{ocupado ? "Pedindo…" : "Pedir o link"}</button><button type="button" className="link" disabled={ocupado} onClick={aoVoltar}>Voltar à entrada</button></form>;
}

type Entrada = { botao: string; acesso: AcessoNuvem; aoEntrar: (sessao: Sessao) => string | null };

/** Entrada pela internet, com e-mail e senha. `aoEntrar` devolve o motivo quando a pessoa certa não é esta. */
export function FormularioNuvem(entrada: Entrada) { return <QuandoPronta><Preencher {...entrada} /></QuandoPronta>; }

function Preencher({ botao, acesso, aoEntrar }: Entrada) {
  const [email, setEmail] = useState(""), [senha, setSenha] = useState(""), [entidade, setEntidade] = useState("");
  const [erro, setErro] = useState(""), [ocupado, setOcupado] = useState(false), [esqueceu, setEsqueceu] = useState(false), campo = useRef<HTMLInputElement>(null), campoSenha = useRef<HTMLInputElement>(null);
  useEffect(() => { if (!esqueceu) campo.current?.focus(); }, [esqueceu]);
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
  if (esqueceu) return <EsqueciSenha inicial={email.trim()} aoVoltar={() => setEsqueceu(false)} />;
  return <form className="acesso-nuvem" onSubmit={enviar}>
    <label>E-mail<input ref={campo} type="email" autoComplete="username" value={email} readOnly={ocupado} onChange={(evento) => setEmail(evento.target.value)} required /></label>
    <label>Senha<input ref={campoSenha} type="password" autoComplete="current-password" value={senha} readOnly={ocupado} onChange={(evento) => setSenha(evento.target.value)} required /></label>
    <label>Identificador da entidade (opcional)<input autoComplete="organization" autoCapitalize="none" spellCheck={false} value={entidade} readOnly={ocupado} onChange={(evento) => setEntidade(evento.target.value)} /></label>
    {erro && <p className="alerta" role="alert">{erro}</p>}<button className="principal" disabled={ocupado}>{ocupado ? "Entrando…" : botao}</button>
    <button type="button" className="link" disabled={ocupado} onClick={() => { setErro(""); setEsqueceu(true); }}>Esqueci minha senha</button></form>;
}
