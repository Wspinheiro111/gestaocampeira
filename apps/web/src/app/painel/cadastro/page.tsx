"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { z } from "zod";
import { statusRodeioSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { cadastroAberto, diaPorExtenso } from "../../../lib/cadastro";
import type { AreaCadastro } from "../../../lib/cadastro";
import { idDispositivo } from "../../../lib/fila-narrador";
import { NOME_PAPEL, podeFazer, quemFaz, SITUACAO_RODEIO } from "../../../lib/painel";
import type { Acao, Papel } from "../../../lib/painel";
import { FormularioNuvem } from "../../acesso-nuvem";
import type { AcessoNuvem } from "../../acesso-nuvem";
import { PedidoSemResposta, Renovar, SinalConexao, TerminalProvider, usarSessao } from "../../terminal";
import type { Sessao } from "../../terminal";
import { usarConsulta } from "../../usar-consulta";
import { Auditoria } from "../auditoria";
import { Fechamento } from "../fechamento";
import { Canchas } from "./canchas";
import { Computador } from "./computador";
import { CadastroProvider } from "./contexto";
import type { Destino, Lugar } from "./contexto";
import { Enderecos } from "./enderecos";
import { Entidades } from "./entidades";
import { Equipe } from "./equipe";
import { EnderecoErp } from "./erp";
import { Patrocinadores } from "./patrocinadores";
import { Preparacao } from "./preparacao";
import { Provas } from "./provas";
import { DadosRodeio, NovoRodeio } from "./rodeio";

const ACESSO: AcessoNuvem = { papeis: ["PATRAO", "DIRETOR_CAMPEIRO", "TESOUREIRO"], recusa: "Este acesso não prepara o rodeio. Entram patrão, diretor campeiro e tesoureiro." };
const AREAS: readonly (readonly [AreaCadastro, string, Acao])[] = [["preparacao", "Preparação", "CADASTRO"], ["dados", "Dados", "CADASTRO"], ["canchas", "Canchas", "CADASTRO"], ["provas", "Provas", "CADASTRO"], ["patrocinadores", "Patrocinadores", "CADASTRO"], ["equipe", "Equipe", "CADASTRO"],
  ["links", "Links e cartaz", "CADASTRO"], ["entidades", "CTGs", "CADASTRO"], ["computador", "Computador do parque", "CADASTRO"], ["fechamento", "Fechamento", "FECHAMENTO"], ["auditoria", "Auditoria", "AUDITORIA"]];
/** Continuam úteis com o rodeio correndo. A equipe vale para os próximos rodeios e tem aviso próprio. */
const SEM_TRAVA: readonly AreaCadastro[] = ["equipe", "computador", "fechamento", "auditoria"];
const areasDe = (papel: Papel) => AREAS.filter(([, , acao]) => podeFazer(papel, acao));
/** Rodeio novo ainda não tem identificador. */
const NOVO = "novo";
const rodeiosSchema = z.object({ rodeios: z.array(z.object({ id: uuidV7Schema, nome: z.string(), status: statusRodeioSchema, data_inicio: z.string() })) });
type Item = z.infer<typeof rodeiosSchema>["rodeios"][number];

const mesmoLugar = (a: Lugar, b: Lugar) => a.rodeio === b.rodeio && a.area === b.area && a.item === b.item && a.modelo === b.modelo;
function enderecoDe({ rodeio, area, item, modelo }: Lugar): string {
  return `?${new URLSearchParams({ ...(rodeio ? { rodeio, area } : {}), ...(item ? { item } : {}), ...(modelo ? { modelo } : {}) })}`;
}

function Lista({ itens, papel, aoAbrir }: { itens: readonly Item[]; papel: Papel; aoAbrir: (rodeio: string) => void }) {
  const cria = podeFazer(papel, "CADASTRO");
  // O próximo rodeio em cima; os que já passaram, no fim.
  const terminou = ({ status }: Item) => status === "ENCERRADO" || status === "CANCELADO_CHUVA" || status === "ARQUIVADO", ordem = [...itens].sort((a, b) => Number(terminou(a)) - Number(terminou(b)) || (terminou(a) ? b.data_inicio.localeCompare(a.data_inicio) : a.data_inicio.localeCompare(b.data_inicio)));
  return <section aria-label="Rodeios"><div className="titulo-acao"><h2>Rodeios da entidade</h2>{cria && <button type="button" className="principal" onClick={() => aoAbrir(NOVO)}>Novo rodeio</button>}</div>
    {itens.length === 0 ? <p>Nenhum rodeio cadastrado.{cria && " Comece pelo nome, as datas e o parque."}</p> : <ul>{ordem.map((item) => <li key={item.id} className="ficha"><div className="ficha-texto"><h3>{item.nome}</h3><p>Começa {diaPorExtenso(item.data_inicio)} <span className={cadastroAberto(item.status) || item.status === "EM_ANDAMENTO" ? "etiqueta etiqueta-ok" : "etiqueta"}>{SITUACAO_RODEIO[item.status]}</span></p></div>
      <button type="button" aria-label={`Abrir ${item.nome}`} onClick={() => aoAbrir(item.id)}>Abrir</button></li>)}</ul>}</section>;
}

/** Pergunta antes de jogar fora o que foi digitado. Vale para os botões da tela e para o voltar do navegador. */
function ConfirmarSaida({ aoFicar, aoDescartar }: { aoFicar: () => void; aoDescartar: () => void }) {
  const dialogo = useRef<HTMLDialogElement>(null);
  useEffect(() => { const atual = dialogo.current; atual?.showModal(); return () => atual?.close(); }, []);
  return <dialog ref={dialogo} className="renovar" aria-labelledby="sair-titulo" onCancel={(evento) => { evento.preventDefault(); aoFicar(); }}><h2 id="sair-titulo">Há mudanças que não foram salvas</h2><p>Se sair agora, o que você digitou se perde.</p>
    <div className="acoes-linha"><button type="button" autoFocus onClick={aoFicar}>Continuar editando</button><button type="button" className="link" onClick={aoDescartar}>Sair sem salvar</button></div></dialog>;
}

function Painel({ sessao, aoTrocarSessao, aoSair }: { sessao: Sessao; aoTrocarSessao: (sessao: Sessao) => void; aoSair: () => void }) {
  const endereco = useSearchParams(), [dispositivo] = useState(idDispositivo), [recado, setRecado] = useState("");
  const [alterado, setAlterado] = useState(false), [saindo, setSaindo] = useState(false), [recente, setRecente] = useState("");
  const envio = usarSessao(sessao, aoTrocarSessao), { enviar, consultar, ocupado } = envio;
  const ler = useMemo(() => (sinal: AbortSignal) => consultar("/api/v1/rodeios", rodeiosSchema, sinal), [consultar]);
  const { dados: lista, falha, atualizar } = usarConsulta("rodeios", ler, { intervaloMs: 15_000, servico: "NUVEM" });
  const conectado = lista !== null && falha === null, areas = useMemo(() => areasDe(sessao.papel), [sessao.papel]);
  const pedido: Lugar = { rodeio: endereco.get("rodeio") ?? "", area: areas.find(([id]) => id === endereco.get("area"))?.[0] ?? areas[0]?.[0] ?? "preparacao", item: endereco.get("item") ?? "", modelo: endereco.get("modelo") ?? "" };
  // A tela mostra `lugar`, que só acompanha o endereço quando não há mudança por salvar nem pedido em curso.
  const [lugar, setLugar] = useState(pedido), mudou = !mesmoLugar(lugar, pedido);
  if (mudou && !alterado && !ocupado) setLugar(pedido);
  const { rodeio, area } = lugar;

  const irPara = useCallback(({ rodeio: destino = rodeio, area: qual, item = "", modelo = "" }: Destino) => { setRecado(""); window.history.pushState(null, "", enderecoDe({ rodeio: destino, area: qual, item, modelo })); }, [rodeio]);
  const cadastro = useMemo(() => ({
    irPara, avisar: setRecado, marcarAlterado: setAlterado,
    concluir: ({ rodeio: destino = rodeio, area: qual, item = "", modelo = "" }: Destino) => { setAlterado(false); setRecente(destino); window.history.pushState(null, "", enderecoDe({ rodeio: destino, area: qual, item, modelo })); atualizar(); },
  }), [irPara, atualizar, rodeio]);
  useEffect(() => {
    if (!alterado) return;
    const segurar = (evento: BeforeUnloadEvent) => { evento.preventDefault(); };
    window.addEventListener("beforeunload", segurar);
    return () => window.removeEventListener("beforeunload", segurar);
  }, [alterado]);

  const atual = lista?.rodeios.find(({ id }) => id === rodeio), aberto = atual ? cadastroAberto(atual.status) : false;
  const terminal = useMemo(() => ({ rodeio, sessao, dispositivo, ocupado, conectado, consultar, enviar }), [rodeio, sessao, dispositivo, ocupado, conectado, consultar, enviar]);
  const contexto = useMemo(() => ({ ...cadastro, aberto }), [cadastro, aberto]);
  const aLista = () => irPara({ rodeio: "", area: "preparacao" });

  function conteudo() {
    if (!lista) return <p role="status">{falha ? "Tentando de novo…" : "Carregando os rodeios…"}</p>;
    if (!rodeio) return <Lista itens={lista.rodeios} papel={sessao.papel} aoAbrir={(id) => irPara({ rodeio: id, area: areas[0]?.[0] ?? "preparacao" })} />;
    if (rodeio === NOVO) return podeFazer(sessao.papel, "CADASTRO") ? <NovoRodeio aoVoltar={aLista} /> : <p className="alerta">Quem cadastra rodeio: {quemFaz("CADASTRO")}.</p>;
    // Logo depois de criar, a lista ainda não trouxe o rodeio novo.
    if (!atual && rodeio === recente) return <p role="status">Carregando…</p>;
    if (!atual) return <><p>Este rodeio não está na lista da sua entidade.</p><p><button type="button" onClick={aLista}>Ver os rodeios</button></p></>;
    if (area === "dados") return <DadosRodeio />;
    if (area === "canchas") return <Canchas />;
    if (area === "provas") return <Provas item={lugar.item} modelo={lugar.modelo} />;
    if (area === "patrocinadores") return <Patrocinadores item={lugar.item} />;
    if (area === "equipe") return <Equipe />;
    if (area === "links") return <Enderecos />;
    if (area === "entidades") return <Entidades />;
    if (area === "computador") return <Computador situacao={atual.status} />;
    if (area === "fechamento") return <><Fechamento aoAvisar={setRecado} />{podeFazer(sessao.papel, "EQUIPE") && <EnderecoErp />}</>;
    if (area === "auditoria") return <Auditoria />;
    return <Preparacao aoMudar={atualizar} />;
  }

  return <TerminalProvider value={terminal}><CadastroProvider value={contexto}>
    <header className="topo terminal-topo"><div className="marca"><strong>Preparar o rodeio</strong><span>{atual ? `${atual.nome} · ${SITUACAO_RODEIO[atual.status]} · ${NOME_PAPEL[sessao.papel]}` : `Gestão Campeira · ${NOME_PAPEL[sessao.papel]}`}</span></div>
      <div className="sinais" role="status"><SinalConexao servico="NUVEM" conectado={conectado} falhou={falha !== null} /></div>
      {rodeio && <button type="button" className="sair" disabled={ocupado} onClick={aLista}>Outro rodeio</button>}
      <button type="button" className="sair" disabled={ocupado} title={ocupado ? "Aguarde a resposta do serviço antes de sair" : undefined} onClick={() => { if (alterado) setSaindo(true); else aoSair(); }}>Sair</button></header>
    {atual && <nav className="abas" aria-label="Áreas do cadastro">{areas.map(([id, nome]) => <button key={id} type="button" disabled={ocupado} aria-current={area === id ? "page" : undefined} onClick={() => irPara({ area: id })}>{nome}</button>)}</nav>}
    <main className="terminal painel cadastro">
      <p className="desenvolvimento">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
      <PedidoSemResposta servico="NUVEM" envio={envio} orientacao="Não envie outra vez. Repetir é seguro: o serviço reconhece o pedido e não grava em dobro." />
      <div role="status">{recado && <div className="recado"><p>{recado}</p><button type="button" className="link" onClick={() => setRecado("")}>Fechar</button></div>}</div>
      {falha && <p className="alerta" role="alert">{falha}{lista && " Nada pode ser salvo até a conexão voltar."}</p>}
      {atual && !aberto && !SEM_TRAVA.includes(area) && <p className="aviso-comissao">{atual.status === "EM_ANDAMENTO" ? <>O rodeio já começou e quem manda agora é o Hub do parque. Aqui o cadastro fica só para leitura. <a href={`/painel/rodeio?rodeio=${rodeio}`}>Abrir o painel do rodeio</a></> : `Rodeio ${SITUACAO_RODEIO[atual.status].toLowerCase()}: o cadastro não muda mais.`}</p>}
      <div key={rodeio} className="area">{conteudo()}</div>
    </main>
    {alterado && !ocupado && (mudou || saindo) && <ConfirmarSaida aoFicar={() => { setSaindo(false); if (mudou) window.history.pushState(null, "", enderecoDe(lugar)); }} aoDescartar={() => { setAlterado(false); if (saindo) aoSair(); }} />}
    {envio.vencida && <Renovar texto="Entre de novo para continuar de onde parou. Nada do que está na tela se perde." sair="Sair e trocar de pessoa" aoSair={aoSair}>
      <FormularioNuvem botao="Continuar" acesso={ACESSO} aoEntrar={(nova) => { if (nova.usuario !== sessao.usuario) return "Este acesso é de outra pessoa. Saia do painel para trocar."; envio.renovar(nova); return null; }} /></Renovar>}
  </CadastroProvider></TerminalProvider>;
}

function Pagina() {
  // A sessão fica só na memória: recarregar pede a senha de novo, e o endereço traz de volta ao mesmo lugar.
  const [sessao, setSessao] = useState<Sessao | null>(null);
  if (sessao) return <Painel sessao={sessao} aoTrocarSessao={setSessao} aoSair={() => setSessao(null)} />;
  return <main className="terminal painel terminal-acesso"><h1>Preparar o rodeio</h1><p className="desenvolvimento">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
    <p>Entrada de patrão, diretor campeiro e tesoureiro, pela internet.</p><FormularioNuvem botao="Entrar" acesso={ACESSO} aoEntrar={(nova) => { setSessao(nova); return null; }} /></main>;
}
export default function PaginaCadastro() { return <Suspense fallback={<main className="terminal painel"><p>Carregando…</p></main>}><Pagina /></Suspense>; }
