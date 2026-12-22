"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { io } from "socket.io-client";
import { z } from "zod";
import { balcaoSchema, modalidadeRodeioSchema, pendenciaOnlineSchema, syncStatusSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { SyncStatus } from "@gestao-campeira/contracts";
import { ehRegistro, origem, requisitar } from "../../lib/api";
import { idDispositivo } from "../../lib/fila-narrador";
import { rascunhoEmUso, rascunhoVazio } from "../../lib/rascunho-balcao";
import type { Rascunho } from "../../lib/rascunho-balcao";
import { lerClaims } from "../../lib/sessao-jurado";
import { Caixa } from "./caixa";
import { Inscricoes } from "./inscricoes";
import { Online } from "./online";
import { TerminalProvider, usarEnvio, usarLeitura } from "./terminal";
import type { Sessao } from "./terminal";
import { Turbo } from "./turbo";
import { usarConsulta } from "./usar-consulta";

const modalidadesSchema = z.object({ modalidades: z.array(modalidadeRodeioSchema) }), pendentesSchema = z.object({ pendentes: z.array(pendenciaOnlineSchema) });

async function entrar(rodeio: string, pin: string): Promise<Sessao> {
  if (!uuidV7Schema.safeParse(rodeio).success) throw new Error("O endereço da secretaria está incompleto. Peça outro link à organização.");
  const hub = origem(process.env.NEXT_PUBLIC_HUB_API_URL, true);
  const login = await requisitar("/api/v1/auth/login-pin", undefined, { rodeio_id: rodeio, pin }, hub, AbortSignal.timeout(10_000));
  const claims = ehRegistro(login) && login.papel === "SECRETARIA" && typeof login.token === "string" ? lerClaims(login.token) : null;
  if (!claims || !ehRegistro(login) || typeof login.token !== "string") throw new Error("Este PIN não pertence à secretaria.");
  return { token: login.token, hub, usuario: claims.sub };
}

function FormularioPin({ rodeio, botao, aoEntrar }: { rodeio: string; botao: string; aoEntrar: (sessao: Sessao) => string | null }) {
  const [pin, setPin] = useState(""); const [erro, setErro] = useState(""); const [ocupado, setOcupado] = useState(false);
  const campo = useRef<HTMLInputElement>(null);
  useEffect(() => { if (!ocupado) campo.current?.focus(); }, [ocupado]);
  async function enviar(evento: FormEvent) {
    evento.preventDefault();
    if (ocupado) return;
    const informado = pin; setPin(""); setErro(""); setOcupado(true);
    try { setErro(aoEntrar(await entrar(rodeio, informado)) ?? ""); }
    catch (falha) { setErro(falha instanceof Error ? falha.message : "Não foi possível entrar."); }
    finally { setOcupado(false); }
  }
  return <form onSubmit={enviar}><label>PIN da secretaria<input ref={campo} type="password" inputMode="numeric" autoComplete="off" pattern="[0-9]{6}" maxLength={6} value={pin} disabled={ocupado} onChange={(evento) => setPin(evento.target.value.replace(/\D/g, ""))} required /></label>
    {erro && <p className="alerta" role="alert">{erro}</p>}<button className="principal" disabled={ocupado}>{ocupado ? "Entrando…" : botao}</button></form>;
}

/** Sessão vencida no meio do atendimento: pede o PIN por cima da tela, sem perder a equipe digitada nem o pedido sem resposta. */
function Renovar({ rodeio, usuario, aoRenovar, aoSair }: { rodeio: string; usuario: string; aoRenovar: (sessao: Sessao) => void; aoSair: () => void }) {
  const dialogo = useRef<HTMLDialogElement>(null);
  useEffect(() => { const atual = dialogo.current; atual?.showModal(); return () => atual?.close(); }, []);
  return <dialog ref={dialogo} className="renovar" aria-labelledby="renovar-titulo" onCancel={(evento) => evento.preventDefault()}><h2 id="renovar-titulo">Sua sessão terminou</h2>
    <p>Digite o PIN para continuar de onde parou. Nada do que está na tela se perde.</p>
    <FormularioPin rodeio={rodeio} botao="Continuar" aoEntrar={(sessao) => { if (sessao.usuario !== usuario) return "Este PIN é de outro operador. O caixa aberto pertence a quem estava aqui."; aoRenovar(sessao); return null; }} />
    <button type="button" className="link" onClick={aoSair}>Sair e trocar de operador</button></dialog>;
}

function EstadoNuvem({ rodeio, sessao }: { rodeio: string; sessao: Sessao }) {
  const [estado, setEstado] = useState<SyncStatus | null>(null);
  useEffect(() => {
    const socket = io(sessao.hub, { auth: { token: sessao.token }, transports: ["websocket"] });
    socket.on("connect", () => { socket.emit("rodeio:entrar", rodeio); });
    socket.on("sistema:sync_status", (dados: unknown) => { const lido = syncStatusSchema.safeParse(dados); if (lido.success) setEstado(lido.data); });
    // Sem o Hub não se sabe como está a nuvem: o último estado não é apresentado como atual.
    socket.on("disconnect", () => setEstado(null));
    return () => { socket.disconnect(); };
  }, [rodeio, sessao]);
  if (!estado) return null;
  const { modo, pendingEventsCount: pendentes } = estado, envios = `${pendentes} ${pendentes === 1 ? "registro" : "registros"} para enviar`;
  const texto = { ONLINE: pendentes ? `Nuvem: ${envios}` : "Nuvem em dia", OFFLINE: `Sem internet: o balcão segue normal (${envios})`, RECUSADO: `A nuvem recusou envios. Avise a organização (${envios})`, LOCAL: "Hub sem nuvem configurada" }[modo];
  return <span className={modo === "RECUSADO" ? "sinal sinal-falha" : "sinal"}>{texto}</span>;
}

const ABAS = [["turbo", "Modo turbo"], ["inscricoes", "Inscrições"], ["online", "Pagamentos online"], ["caixa", "Caixa"]] as const;
type Aba = (typeof ABAS)[number][0];

function Secretaria({ rodeio, sessao, aoTrocarSessao, aoSair }: { rodeio: string; sessao: Sessao; aoTrocarSessao: (sessao: Sessao) => void; aoSair: () => void }) {
  const [vencida, setVencida] = useState(false);
  const [escolhida, setAba] = useState<Aba | null>(null);
  const [rascunho, setRascunho] = useState<Rascunho>(() => rascunhoVazio());
  const [dispositivo] = useState(idDispositivo);
  const vencer = useCallback(() => setVencida(true), []);
  const { enviar, enviando, incerto, descartar } = usarEnvio(sessao, vencer);
  const consultar = usarLeitura(sessao, vencer);
  const caminho = `/api/v1/rodeios/${rodeio}`;
  const lerBalcao = useMemo(() => (sinal: AbortSignal) => consultar(`${caminho}/balcao`, balcaoSchema, sinal), [consultar, caminho]);
  const lerModalidades = useMemo(() => (sinal: AbortSignal) => consultar(`${caminho}/modalidades`, modalidadesSchema, sinal), [consultar, caminho]);
  const lerPendentes = useMemo(() => (sinal: AbortSignal) => consultar(`${caminho}/inscricoes/online-pendentes`, pendentesSchema, sinal), [consultar, caminho]);
  const balcao = usarConsulta("balcao", lerBalcao, { intervaloMs: 5000 }), modalidades = usarConsulta("modalidades", lerModalidades, { intervaloMs: 15_000 }), pendentes = usarConsulta("pendentes", lerPendentes, { intervaloMs: 10_000 });
  // Sem caixa aberto não se recebe nada: quem acabou de entrar já cai no campo do troco.
  const aba = escolhida ?? (balcao.dados && !balcao.dados.turno ? "caixa" : "turbo");
  const ocupado = enviando !== null || incerto !== null, conectado = balcao.dados !== null && balcao.falha === null, aguardam = pendentes.dados?.pendentes.length ?? 0;
  const terminal = useMemo(() => ({ rodeio, sessao, dispositivo, ocupado, conectado, consultar, enviar }), [rodeio, sessao, dispositivo, ocupado, conectado, consultar, enviar]);

  // O pedido que ficou sem resposta é repetido assim que a sessão nova entra em vigor.
  const repetirDepois = useRef(false), repetir = incerto?.repetir;
  useEffect(() => { if (repetirDepois.current) { repetirDepois.current = false; repetir?.(); } }, [sessao, repetir]);
  function renovar(nova: Sessao) { repetirDepois.current = incerto !== null; aoTrocarSessao(nova); setVencida(false); }

  return <TerminalProvider value={terminal}>
    <header className="topo secretaria-topo"><div className="marca"><strong>Secretaria</strong><span>{balcao.dados ? `${balcao.dados.rodeio.nome} · ${balcao.dados.operador}` : "Gestão Campeira"}</span></div>
      <div className="sinais" role="status"><span className={conectado ? "sinal sinal-ok" : "sinal sinal-falha"}>{conectado ? "Hub conectado" : balcao.falha ? "Sem conexão com o Hub" : "Consultando o Hub…"}</span><EstadoNuvem rodeio={rodeio} sessao={sessao} /></div>
      <button type="button" className="sair" disabled={ocupado} title={ocupado ? "Aguarde a resposta do Hub antes de sair" : undefined} onClick={aoSair}>Sair</button></header>
    <nav className="abas" aria-label="Áreas da secretaria">{ABAS.map(([id, nome]) => <button key={id} type="button" aria-current={aba === id ? "page" : undefined} onClick={() => setAba(id)}>{nome}{id === "online" && aguardam > 0 && <b> ({aguardam})</b>}{id === "caixa" && balcao.dados && !balcao.dados.turno && <b> (fechado)</b>}</button>)}</nav>
    <main className="secretaria">
      <p className="desenvolvimento">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
      {incerto && <section className="incerto" role="alert" aria-label="Pedido sem resposta"><h2>Não sabemos se a {incerto.descricao} foi gravada</h2>
        <p>{incerto.mensagem} Não receba outra vez. Repetir é seguro: o Hub reconhece o pedido e não cobra em dobro.</p>
        <div className="botoes"><button type="button" className="principal" disabled={enviando !== null} onClick={incerto.repetir}>{enviando ? "Perguntando ao Hub…" : "Confirmar novamente"}</button><button type="button" onClick={() => setAba("inscricoes")}>Ver últimas inscrições</button>
          {incerto.tentativas >= 2 && <button type="button" className="link" disabled={enviando !== null} onClick={descartar}>Já conferi e quero descartar este pedido</button>}</div></section>}
      {balcao.falha && <p className="alerta" role="alert">{balcao.falha}{balcao.dados ? " O que você digitou continua aqui." : " Tentando de novo…"}</p>}
      {!balcao.dados || !modalidades.dados ? <p role="status">{modalidades.falha && !balcao.falha ? `${modalidades.falha} Tentando de novo…` : "Carregando o balcão…"}</p> : <>
        <div hidden={aba !== "turbo"}><Turbo balcao={balcao.dados} modalidades={modalidades.dados.modalidades} rascunho={rascunho} aoMudar={setRascunho} visivel={aba === "turbo"} aoIrAoCaixa={() => setAba("caixa")} /></div>
        <div hidden={aba !== "inscricoes"}><Inscricoes visivel={aba === "inscricoes"} podeRecomprar={!ocupado && !rascunhoEmUso(rascunho)}
          aoRecomprar={({ inscricao_id, codigo_formacao }) => { setRascunho((atual) => ({ ...rascunhoVazio(), modalidadeId: atual.modalidadeId, origem: { tipo: "RECOMPRA", inscricao_id, codigo: codigo_formacao } })); setAba("turbo"); }} /></div>
        <div hidden={aba !== "online"}><Online pendentes={pendentes} /></div>
        <div hidden={aba !== "caixa"}><Caixa balcao={balcao.dados} visivel={aba === "caixa"} aoMudar={balcao.atualizar} aoAbrir={() => setAba("turbo")} /></div></>}
    </main>
    {vencida && <Renovar rodeio={rodeio} usuario={sessao.usuario} aoRenovar={renovar} aoSair={aoSair} />}
  </TerminalProvider>;
}

function Pagina() {
  const rodeio = useSearchParams().get("rodeio") ?? "";
  // A sessão fica só na memória: recarregar a página pede o PIN de novo, porque o balcão é um computador compartilhado.
  const [sessao, setSessao] = useState<Sessao | null>(null);
  if (sessao) return <Secretaria rodeio={rodeio} sessao={sessao} aoTrocarSessao={setSessao} aoSair={() => setSessao(null)} />;
  return <main className="secretaria secretaria-acesso"><h1>Secretaria</h1><p className="desenvolvimento">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
    <FormularioPin rodeio={rodeio} botao="Abrir o balcão" aoEntrar={(nova) => { setSessao(nova); return null; }} /></main>;
}
export default function PaginaSecretaria() { return <Suspense fallback={<main className="secretaria"><p>Carregando…</p></main>}><Pagina /></Suspense>; }
