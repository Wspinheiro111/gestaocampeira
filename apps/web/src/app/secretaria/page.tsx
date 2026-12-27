"use client";

import { Suspense, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { z } from "zod";
import { balcaoSchema, modalidadeRodeioSchema, pendenciaOnlineSchema } from "@gestao-campeira/contracts";
import { idDispositivo } from "../../lib/fila-narrador";
import { rascunhoEmUso, rascunhoVazio } from "../../lib/rascunho-balcao";
import type { Rascunho } from "../../lib/rascunho-balcao";
import { FormularioPin } from "../acesso-pin";
import type { AcessoPin } from "../acesso-pin";
import { EstadoNuvem, PedidoSemResposta, Renovar, SinalConexao, TerminalProvider, usarSessao } from "../terminal";
import type { Sessao } from "../terminal";
import { usarConsulta } from "../usar-consulta";
import { Caixa } from "./caixa";
import { Inscricoes } from "./inscricoes";
import { Online } from "./online";
import { premiacoesSchema, premioAPagar, Premios } from "./premios";
import { Turbo } from "./turbo";

const modalidadesSchema = z.object({ modalidades: z.array(modalidadeRodeioSchema) }), pendentesSchema = z.object({ pendentes: z.array(pendenciaOnlineSchema) });

const ACESSO: AcessoPin = { papeis: ["SECRETARIA"], rotulo: "PIN da secretaria", recusa: "Este PIN não pertence à secretaria.", enderecoIncompleto: "O endereço da secretaria está incompleto. Peça outro link à organização." };

const ABAS = [["turbo", "Modo turbo"], ["inscricoes", "Inscrições"], ["online", "Pagamentos online"], ["premios", "Prêmios"], ["caixa", "Caixa"]] as const;
type Aba = (typeof ABAS)[number][0];

function Secretaria({ rodeio, sessao, aoTrocarSessao, aoSair }: { rodeio: string; sessao: Sessao; aoTrocarSessao: (sessao: Sessao) => void; aoSair: () => void }) {
  const [escolhida, setAba] = useState<Aba | null>(null);
  const [rascunho, setRascunho] = useState<Rascunho>(() => rascunhoVazio());
  const [dispositivo] = useState(idDispositivo);
  const envio = usarSessao(sessao, aoTrocarSessao), { enviar, consultar, ocupado } = envio;
  const caminho = `/api/v1/rodeios/${rodeio}`;
  const lerBalcao = useMemo(() => (sinal: AbortSignal) => consultar(`${caminho}/balcao`, balcaoSchema, sinal), [consultar, caminho]);
  const lerModalidades = useMemo(() => (sinal: AbortSignal) => consultar(`${caminho}/modalidades`, modalidadesSchema, sinal), [consultar, caminho]);
  const lerPendentes = useMemo(() => (sinal: AbortSignal) => consultar(`${caminho}/inscricoes/online-pendentes`, pendentesSchema, sinal), [consultar, caminho]);
  const lerPremiacoes = useMemo(() => (sinal: AbortSignal) => consultar(`${caminho}/premiacoes`, premiacoesSchema, sinal), [consultar, caminho]);
  const premiacoes = usarConsulta("premiacoes", lerPremiacoes, { intervaloMs: 10_000 }), aPagar = premiacoes.dados?.premiacoes.filter(premioAPagar).length ?? 0;
  const balcao = usarConsulta("balcao", lerBalcao, { intervaloMs: 5000 }), modalidades = usarConsulta("modalidades", lerModalidades, { intervaloMs: 15_000 }), pendentes = usarConsulta("pendentes", lerPendentes, { intervaloMs: 10_000 });
  // Sem caixa aberto não se recebe nada: quem acabou de entrar já cai no campo do troco.
  const aba = escolhida ?? (balcao.dados && !balcao.dados.turno ? "caixa" : "turbo");
  const conectado = balcao.dados !== null && balcao.falha === null, aguardam = pendentes.dados?.pendentes.length ?? 0;
  const terminal = useMemo(() => ({ rodeio, sessao, dispositivo, ocupado, conectado, consultar, enviar }), [rodeio, sessao, dispositivo, ocupado, conectado, consultar, enviar]);

  return <TerminalProvider value={terminal}>
    <header className="topo terminal-topo"><div className="marca"><strong>Secretaria</strong><span>{balcao.dados ? `${balcao.dados.rodeio.nome} · ${balcao.dados.operador}` : "Gestão Campeira"}</span></div>
      <div className="sinais" role="status"><SinalConexao servico="HUB" conectado={conectado} falhou={balcao.falha !== null} /><EstadoNuvem rodeio={rodeio} sessao={sessao} semInternet="Sem internet: o balcão segue normal" /></div>
      <button type="button" className="sair" disabled={ocupado} title={ocupado ? "Aguarde a resposta do Hub antes de sair" : undefined} onClick={aoSair}>Sair</button></header>
    <nav className="abas" aria-label="Áreas da secretaria">{ABAS.map(([id, nome]) => <button key={id} type="button" aria-current={aba === id ? "page" : undefined} onClick={() => setAba(id)}>{nome}{id === "online" && aguardam > 0 && <b> ({aguardam})</b>}{id === "premios" && aPagar > 0 && <b> ({aPagar})</b>}{id === "caixa" && balcao.dados && !balcao.dados.turno && <b> (fechado)</b>}</button>)}</nav>
    <main className="terminal secretaria">
      <p className="desenvolvimento">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
      <PedidoSemResposta servico="HUB" envio={envio} orientacao="Não receba outra vez. Repetir é seguro: o Hub reconhece o pedido e não cobra em dobro."><button type="button" onClick={() => setAba("inscricoes")}>Ver últimas inscrições</button></PedidoSemResposta>
      {balcao.falha && <p className="alerta" role="alert">{balcao.falha}{balcao.dados ? " O que você digitou continua aqui." : " Tentando de novo…"}</p>}
      {!balcao.dados || !modalidades.dados ? <p role="status">{modalidades.falha && !balcao.falha ? `${modalidades.falha} Tentando de novo…` : "Carregando o balcão…"}</p> : <>
        <div hidden={aba !== "turbo"}><Turbo balcao={balcao.dados} modalidades={modalidades.dados.modalidades} rascunho={rascunho} aoMudar={setRascunho} visivel={aba === "turbo"} aoIrAoCaixa={() => setAba("caixa")} /></div>
        <div hidden={aba !== "inscricoes"}><Inscricoes visivel={aba === "inscricoes"} podeRecomprar={!ocupado && !rascunhoEmUso(rascunho)}
          aoRecomprar={({ inscricao_id, codigo_formacao }) => { setRascunho((atual) => ({ ...rascunhoVazio(), modalidadeId: atual.modalidadeId, origem: { tipo: "RECOMPRA", inscricao_id, codigo: codigo_formacao } })); setAba("turbo"); }} /></div>
        <div hidden={aba !== "online"}><Online pendentes={pendentes} turno={balcao.dados?.turno?.sessao_id ?? null} /></div>
        <div hidden={aba !== "premios"}><Premios premiacoes={premiacoes} balcao={balcao.dados} aoMudar={balcao.atualizar} aoIrAoCaixa={() => setAba("caixa")} /></div>
        {/* Aberto o caixa, o próximo passo é inscrever. Quem já foi para outra área enquanto o Hub respondia fica onde está. */}
        <div hidden={aba !== "caixa"}><Caixa balcao={balcao.dados} visivel={aba === "caixa"} aoMudar={balcao.atualizar} aoAbrir={() => setAba((atual) => (atual === null || atual === "caixa" ? "turbo" : atual))} /></div></>}
    </main>
    {envio.vencida && <Renovar texto="Digite o PIN para continuar de onde parou. Nada do que está na tela se perde." sair="Sair e trocar de operador" aoSair={aoSair}>
      <FormularioPin rodeio={rodeio} botao="Continuar" acesso={ACESSO} aoEntrar={(nova) => { if (nova.usuario !== sessao.usuario) return "Este PIN é de outro operador. O caixa aberto pertence a quem estava aqui."; envio.renovar(nova); return null; }} /></Renovar>}
  </TerminalProvider>;
}

function Pagina() {
  const rodeio = useSearchParams().get("rodeio") ?? "";
  // A sessão fica só na memória: recarregar a página pede o PIN de novo, porque o balcão é um computador compartilhado.
  const [sessao, setSessao] = useState<Sessao | null>(null);
  if (sessao) return <Secretaria rodeio={rodeio} sessao={sessao} aoTrocarSessao={setSessao} aoSair={() => setSessao(null)} />;
  return <main className="terminal secretaria terminal-acesso"><h1>Secretaria</h1><p className="desenvolvimento">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
    <FormularioPin rodeio={rodeio} botao="Abrir o balcão" acesso={ACESSO} aoEntrar={(nova) => { setSessao(nova); return null; }} /></main>;
}
export default function PaginaSecretaria() { return <Suspense fallback={<main className="terminal secretaria"><p>Carregando…</p></main>}><Pagina /></Suspense>; }
