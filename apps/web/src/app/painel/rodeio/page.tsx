"use client";

import { Suspense, useCallback, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { painelRodeioSchema } from "@gestao-campeira/contracts";
import { idDispositivo } from "../../../lib/fila-narrador";
import { NOME_PAPEL, PAPEIS_PAINEL, podeFazer, quemFaz, SITUACAO_RODEIO } from "../../../lib/painel";
import type { Acao, Papel } from "../../../lib/painel";
import { FormularioPin } from "../../acesso-pin";
import type { AcessoPin } from "../../acesso-pin";
import { EstadoNuvem, PedidoSemResposta, Renovar, SinalConexao, TerminalProvider, usarSessao } from "../../terminal";
import type { Sessao } from "../../terminal";
import { usarConsulta } from "../../usar-consulta";
import { Auditoria } from "../auditoria";
import { Fechamento } from "../fechamento";
import { Acessos } from "./acessos";
import { Conferencia } from "./conferencia";
import { Encerrar } from "./encerrar";
import { Premiacao } from "./premiacao";
import { Premios } from "./premios";
import { Provas } from "./provas";
import type { Tela } from "./provas";
import { Racha } from "./racha";

const ACESSO: AcessoPin = { papeis: PAPEIS_PAINEL, rotulo: "Seu PIN", recusa: "Este PIN não tem acesso ao painel. Entram patrão, diretor campeiro, juiz chefe e tesoureiro.", enderecoIncompleto: "O endereço do painel está incompleto. Peça outro link à organização." };
/** Cada área aparece para quem pode fazer ao menos uma das ações. Lista vazia: todos do painel. */
const AREAS = [["provas", "Provas", []], ["jurados", "Jurados", ["ACESSOS"]], ["premios", "Prêmios", []], ["fechamento", "Fechamento", ["FECHAMENTO"]], ["auditoria", "Auditoria", ["AUDITORIA"]], ["encerrar", "Encerrar", ["ENCERRAR", "CHUVA"]]] as const satisfies readonly (readonly [string, string, readonly Acao[]])[];
type Area = (typeof AREAS)[number][0];
const TELAS: Record<Tela, Acao> = { conferencia: "CONFERIR", racha: "RACHA", premiacao: "PREMIAR" };
const areasDe = (papel: Papel) => AREAS.filter(([, , acoes]) => acoes.length === 0 || acoes.some((acao) => podeFazer(papel, acao)));
const lerTela = (valor: string | null): Tela | null => valor === "conferencia" || valor === "racha" || valor === "premiacao" ? valor : null;

function Painel({ rodeio, sessao, aoTrocarSessao, aoSair }: { rodeio: string; sessao: Sessao; aoTrocarSessao: (sessao: Sessao) => void; aoSair: () => void }) {
  const endereco = useSearchParams(), [dispositivo] = useState(idDispositivo), [recado, setRecado] = useState("");
  const envio = usarSessao(sessao, aoTrocarSessao), { enviar, consultar, ocupado } = envio;
  const ler = useMemo(() => (sinal: AbortSignal) => consultar(`/api/v1/rodeios/${rodeio}/painel`, painelRodeioSchema, sinal), [consultar, rodeio]);
  const { dados: painel, falha, atualizar } = usarConsulta("painel", ler, { intervaloMs: 4000 });
  const conectado = painel !== null && falha === null;
  const terminal = useMemo(() => ({ rodeio, sessao, dispositivo, ocupado, conectado, consultar, enviar }), [rodeio, sessao, dispositivo, ocupado, conectado, consultar, enviar]);
  const areas = areasDe(sessao.papel), area: Area = areas.find(([id]) => id === endereco.get("area"))?.[0] ?? "provas";
  // O lugar fica no endereço: o botão voltar do navegador funciona e um link leva direto à volta que espera decisão.
  const irPara = useCallback((destino: { area: Area; volta?: string; tela?: Tela }) => { window.history.pushState(null, "", `?${new URLSearchParams({ rodeio, ...destino })}`); }, [rodeio]);
  // Abrir outro lugar aposenta o recado anterior; a volta automática depois de assinar leva o recado junto.
  const abrir = (destino: Parameters<typeof irPara>[0]) => { setRecado(""); irPara(destino); }, aoProvas = () => irPara({ area: "provas" });
  const tela = area === "provas" ? lerTela(endereco.get("tela")) : null, voltaId = endereco.get("volta");
  const prova = painel?.provas.find(({ voltas }) => voltas.some(({ id }) => id === voltaId)), volta = prova?.voltas.find(({ id }) => id === voltaId);

  function conteudo() {
    if (!painel) return <p role="status">{falha ? "Tentando de novo…" : "Carregando o rodeio…"}</p>;
    if (area === "jurados") return <Acessos emAndamento={painel.rodeio.status === "EM_ANDAMENTO"} aoAvisar={setRecado} />;
    if (area === "premios") return <Premios />;
    if (area === "fechamento") return <Fechamento aoAvisar={setRecado} />;
    if (area === "auditoria") return <Auditoria />;
    if (area === "encerrar") return <Encerrar rodeio={painel.rodeio} aoMudar={atualizar} aoAvisar={setRecado} />;
    if (!tela || !prova || !volta) return <Provas painel={painel} aoAbrir={(id, qual) => abrir({ area: "provas", volta: id, tela: qual })} aoMudar={atualizar} aoAvisar={setRecado} />;
    if (!podeFazer(sessao.papel, TELAS[tela])) return <><p className="alerta">Esta tela é de {quemFaz(TELAS[tela])}.</p><p><button type="button" onClick={aoProvas}>Voltar às provas</button></p></>;
    const comum = { volta, prova, aoMudar: atualizar, aoVoltar: aoProvas }, aoAssinado = (texto: string) => { setRecado(texto); aoProvas(); };
    if (tela === "racha") return <Racha key={volta.id} {...comum} aoAssinado={aoAssinado} />;
    if (tela === "premiacao") return <Premiacao key={volta.id} {...comum} aoAssinado={aoAssinado} />;
    return <Conferencia key={volta.id} {...comum} aoAvisar={setRecado} aoRacha={() => abrir({ area: "provas", volta: volta.id, tela: "racha" })} />;
  }

  return <TerminalProvider value={terminal}>
    <header className="topo terminal-topo"><div className="marca"><strong>Painel do rodeio</strong><span>{painel ? `${painel.rodeio.nome} · ${SITUACAO_RODEIO[painel.rodeio.status]} · ${NOME_PAPEL[sessao.papel]}` : "Gestão Campeira"}</span></div>
      <div className="sinais" role="status"><SinalConexao servico="HUB" conectado={conectado} falhou={falha !== null} /><EstadoNuvem rodeio={rodeio} sessao={sessao} semInternet="Sem internet: o rodeio segue normal" /></div>
      <button type="button" className="sair" disabled={ocupado} title={ocupado ? "Aguarde a resposta do Hub antes de sair" : undefined} onClick={aoSair}>Sair</button></header>
    <nav className="abas" aria-label="Áreas do painel">{areas.map(([id, nome]) => <button key={id} type="button" aria-current={area === id ? "page" : undefined} onClick={() => abrir({ area: id })}>{nome}</button>)}</nav>
    <main className="terminal painel">
      <p className="desenvolvimento">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
      <PedidoSemResposta servico="HUB" envio={envio} orientacao="Não assine outra vez. Repetir é seguro: o Hub reconhece o pedido e não grava em dobro." />
      <div role="status">{recado && <div className="recado"><p>{recado}</p><button type="button" className="link" onClick={() => setRecado("")}>Fechar</button></div>}</div>
      {falha && <p className="alerta" role="alert">{falha}{painel && " O que está na tela pode estar desatualizado e nada pode ser assinado até a conexão voltar."}</p>}
      {painel && painel.rodeio.status !== "EM_ANDAMENTO" && area === "provas" && <p className="aviso-comissao">Situação do rodeio: {SITUACAO_RODEIO[painel.rodeio.status].toLowerCase()}. Sorteio e homologação só funcionam com o rodeio em andamento.</p>}
      {conteudo()}
    </main>
    {envio.vencida && <Renovar texto="Digite o PIN para continuar de onde parou. Nada do que está na tela se perde." sair="Sair e trocar de pessoa" aoSair={aoSair}>
      <FormularioPin rodeio={rodeio} botao="Continuar" acesso={ACESSO} aoEntrar={(nova) => { if (nova.usuario !== sessao.usuario) return "Este PIN é de outra pessoa. Saia do painel para trocar."; envio.renovar(nova); return null; }} /></Renovar>}
  </TerminalProvider>;
}

function Pagina() {
  const rodeio = useSearchParams().get("rodeio") ?? "";
  // A sessão fica só na memória: recarregar pede o PIN de novo, e o endereço traz de volta ao mesmo lugar.
  const [sessao, setSessao] = useState<Sessao | null>(null);
  if (sessao) return <Painel rodeio={rodeio} sessao={sessao} aoTrocarSessao={setSessao} aoSair={() => setSessao(null)} />;
  return <main className="terminal painel terminal-acesso"><h1>Painel do rodeio</h1><p className="desenvolvimento">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
    <p>Entrada de patrão, diretor campeiro, juiz chefe e tesoureiro.</p><FormularioPin rodeio={rodeio} botao="Abrir o painel" acesso={ACESSO} aoEntrar={(nova) => { setSessao(nova); return null; }} /></main>;
}
export default function PaginaPainelRodeio() { return <Suspense fallback={<main className="terminal painel"><p>Carregando…</p></main>}><Pagina /></Suspense>; }
