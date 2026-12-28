"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { io } from "socket.io-client";
import { escreverAncora, estadoNarradorSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { EstadoNarrador } from "@gestao-campeira/contracts";
import { acompanharCancha } from "../../../lib/acompanhar-cancha";
import type { Acompanhamento } from "../../../lib/acompanhar-cancha";
import { entrarComPin } from "../../../lib/acesso-pin";
import { ehRegistro, origemDoHub, requisitar } from "../../../lib/api";
import { buscarContingencia, csvDoUltimoRetrato, nomeArquivo, salvarArquivo } from "../../../lib/contingencia-narrador";
import { criarPedido, enviarPedido, idDispositivo, montarPainel } from "../../../lib/fila-narrador";
import type { ItemNarrador, PedidoFila } from "../../../lib/fila-narrador";
import { SoNoParque } from "../../so-no-parque";
import { DialogoFila, nomesDaEquipe } from "./dialogo-fila";

type Sessao = { token: string; hub: string };
type Aviso = { tipo: "ok" | "erro"; texto: string } | null;
const AVISOS_HUB = ["cancha:brete_atualizada", "cancha:julgamento_interno", "cancha:julgamento_desfeito", "cancha:julgamento_revisado", "cancha:conflito_julgamento", "cancha:volta_homologada", "ordem:gerada"];
const RESULTADOS = { POSITIVA: "POSITIVA", NEGATIVA: "NEGATIVA", REPETICAO: "REPETIÇÃO", FALTA: "FALTA", WO: "W.O." } as const;
const SITUACOES = { ATIVO: "", DESFEITO: "Desfeita pelo jurado: não anuncie", SUBSTITUIDO: "Corrigida pela revisão", CONFLITO: "Em conflito: aguarde a comissão" } as const;
const FEITO = { "chamar-proximo": "chamada para a brete.", pular: "pulada. Ela continua pendente na volta.", rechamar: "voltou para a fila." } as const;
const hora = (instante: string | number) => new Date(instante).toLocaleTimeString("pt-BR");
const origemEquipe = (entidade: ItemNarrador["entidade"]) => entidade && `${entidade.nome} · ${entidade.regiao ?? entidade.cidade_uf}`;

function Acesso({ canchaId, rodeio, aviso, aoEntrar }: { canchaId: string; rodeio: string; aviso: string; aoEntrar: (sessao: Sessao) => void }) {
  const [pin, setPin] = useState(""); const [erro, setErro] = useState(aviso); const [ocupado, setOcupado] = useState(false);
  async function entrar(evento: FormEvent<HTMLFormElement>) {
    evento.preventDefault();
    if (ocupado) return;
    const informado = pin; setPin(""); setErro(""); setOcupado(true);
    try {
      if (!uuidV7Schema.safeParse(canchaId).success || !uuidV7Schema.safeParse(rodeio).success) throw new Error("O endereço da cancha está incompleto. Peça outro link à organização.");
      const hub = origemDoHub();
      const login = await entrarComPin(rodeio, informado, { base: hub, sinal: AbortSignal.timeout(10_000) });
      if (!ehRegistro(login) || typeof login.token !== "string" || !["NARRADOR", "DIRETOR_CAMPEIRO"].includes(String(login.papel))) throw new Error("Este PIN não pertence ao narrador nem à direção campeira.");
      aoEntrar({ token: login.token, hub });
    } catch (falha) { setErro(falha instanceof Error ? falha.message : "Não foi possível entrar."); setOcupado(false); }
  }
  return <main className="jurado"><h1>Cockpit do narrador</h1>
    <p className="jurado-aviso">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
    <SoNoParque><form onSubmit={entrar}><label>PIN do narrador<input type="password" inputMode="numeric" autoComplete="off" pattern="[0-9]{6}" maxLength={6} value={pin} onChange={(evento) => setPin(evento.target.value.replace(/\D/g, ""))} required /></label>
      <button disabled={ocupado}>{ocupado ? "Entrando…" : "Abrir cockpit"}</button></form></SoNoParque>
    {erro && <p className="jurado-erro" role="alert">{erro}</p>}
  </main>;
}

function UltimoLancamento({ ultimo, geradoEm, recebidoEm }: { ultimo: NonNullable<EstadoNarrador["ultimo_lancamento"]>; geradoEm: string; recebidoEm: number }) {
  const [agora, setAgora] = useState(recebidoEm);
  useEffect(() => { setAgora(Date.now()); const relogio = setInterval(() => setAgora(Date.now()), 1000); return () => clearInterval(relogio); }, [recebidoEm]);
  // A idade usa o relógio do Hub; o do aparelho serve só para contar o tempo desde a resposta.
  const segundos = Math.max(0, Math.floor((Date.parse(geradoEm) - Date.parse(ultimo.registrado_em) + Math.max(0, agora - recebidoEm)) / 1000));
  const desfazivel = ultimo.situacao === "ATIVO" && segundos < 5;
  return <div className={`narrador-ultimo narrador-ultimo-${ultimo.situacao === "ATIVO" ? ultimo.resultado_binario.toLowerCase() : "alterada"}`}>
    <strong className="narrador-resultado">{RESULTADOS[ultimo.resultado_binario]}</strong>
    <p><b>{ultimo.competidor_nome}</b><br />{ultimo.codigo} · {ultimo.numero_tentativa}ª armada · {ultimo.positivas_equipe} {ultimo.positivas_equipe === 1 ? "positiva" : "positivas"}</p>
    <p className="narrador-situacao">{SITUACOES[ultimo.situacao] || (desfazivel ? "O jurado ainda pode desfazer" : `Há ${segundos < 60 ? `${segundos} s` : `${Math.floor(segundos / 60)} min`}`)}</p>
  </div>;
}

function Cockpit({ canchaId, rodeio, sessao, aoSair }: { canchaId: string; rodeio: string; sessao: Sessao; aoSair: (motivo?: string) => void }) {
  const [situacao, setSituacao] = useState<Acompanhamento>({ estado: null, confirmado: false, recebidoEm: null, mensagem: null, regrediu: false });
  const [aoVivo, setAoVivo] = useState(false);
  const [dialogo, setDialogo] = useState<{ acao: "pular" | "rechamar"; inscricao?: string } | null>(null);
  const [enviando, setEnviando] = useState(false);
  const [incerto, setIncerto] = useState<{ pedido: PedidoFila; mensagem: string; desde: number } | null>(null);
  const [aviso, setAviso] = useState<Aviso>(null);
  const [exportando, setExportando] = useState<"pdf" | "csv" | null>(null);
  const acompanhamento = useRef<ReturnType<typeof acompanharCancha> | null>(null);
  const trava = useRef(false), montado = useRef(true), dispositivo = useRef("");
  const sair = useRef(aoSair); sair.current = aoSair;

  useEffect(() => {
    montado.current = true; dispositivo.current = idDispositivo();
    const caminho = `/api/v1/canchas/${encodeURIComponent(canchaId)}/estado-narrador`;
    const controle = acompanharCancha({
      ler: async (sinal, conhecida) => {
        const retrato = estadoNarradorSchema.parse(await requisitar(`${caminho}${conhecida ? `?ancora=${escreverAncora(conhecida)}` : ""}`, sessao.token, undefined, sessao.hub, sinal));
        if (retrato.cancha_id !== canchaId || retrato.rodeio_id !== rodeio) throw new Error("O Hub respondeu com dados de outra cancha.");
        return retrato;
      },
      aoMudar: setSituacao,
      aoRecusar: (erro) => sair.current(erro.status === 404 ? "A cancha não está disponível para esta sessão." : "A sessão expirou ou foi recusada pelo Hub. Entre novamente."),
    });
    acompanhamento.current = controle;
    void controle.atualizar();
    const socket = io(sessao.hub, { auth: { token: sessao.token }, transports: ["websocket"] });
    const atualizar = () => { void controle.atualizar(); };
    socket.on("connect", () => { void socket.timeout(5000).emitWithAck("cancha:entrar", canchaId).then((resposta: unknown) => { setAoVivo(ehRegistro(resposta) && resposta.ok === true); atualizar(); }).catch(() => setAoVivo(false)); });
    socket.on("disconnect", () => { setAoVivo(false); atualizar(); });
    for (const evento of AVISOS_HUB) socket.on(evento, atualizar);
    const aoVoltar = () => { if (document.visibilityState === "visible") atualizar(); };
    document.addEventListener("visibilitychange", aoVoltar); window.addEventListener("online", atualizar);
    return () => { montado.current = false; document.removeEventListener("visibilitychange", aoVoltar); window.removeEventListener("online", atualizar); socket.disconnect(); controle.encerrar(); acompanhamento.current = null; };
  }, [canchaId, rodeio, sessao]);
  useEffect(() => { if (!aviso) return; const prazo = setTimeout(() => setAviso(null), aviso.tipo === "ok" ? 6000 : 20_000); return () => clearTimeout(prazo); }, [aviso]);
  // Um aviso dado sem o Hub não descreve mais nada quando ele volta a responder.
  useEffect(() => { if (situacao.confirmado) setAviso(null); }, [situacao.confirmado]);

  const enviar = useCallback(async (pedido: PedidoFila) => {
    if (trava.current) return;
    trava.current = true; setEnviando(true); setDialogo(null); setAviso(null);
    try {
      const resposta = await enviarPedido(pedido, canchaId, sessao.token, sessao.hub);
      if (!montado.current) return;
      if (resposta.tipo === "INCERTO") { setIncerto({ pedido, mensagem: resposta.mensagem, desde: Date.now() }); return; }
      setIncerto(null);
      if (resposta.tipo === "RECUSADO" && resposta.status === 401) { sair.current("A sessão expirou. Entre novamente."); return; }
      setAviso(resposta.tipo === "CONFIRMADO" ? { tipo: "ok", texto: `Equipe ${pedido.codigo} ${FEITO[pedido.acao]}` } : { tipo: "erro", texto: `${pedido.codigo}: ${resposta.mensagem}` });
      await acompanhamento.current?.atualizar();
    } finally { trava.current = false; if (montado.current) setEnviando(false); }
  }, [canchaId, sessao]);
  function decidir(acao: PedidoFila["acao"], item: ItemNarrador, motivo?: string) {
    const volta = situacao.estado?.volta;
    if (!volta || !acompanhamento.current?.valido()) { setDialogo(null); setAviso({ tipo: "erro", texto: "O Hub não confirma a fila agora. Aguarde a conexão voltar." }); void acompanhamento.current?.atualizar(); return; }
    try { void enviar(criarPedido(acao, volta.id, item, dispositivo.current, motivo)); }
    catch (falha) { setAviso({ tipo: "erro", texto: falha instanceof Error ? falha.message : "Não foi possível montar o pedido." }); }
  }
  async function exportar(formato: "pdf" | "csv") {
    if (exportando) return;
    setExportando(formato); setAviso(null);
    const cancha = situacao.estado?.cancha_nome ?? "cancha";
    try {
      salvarArquivo(await buscarContingencia(canchaId, formato, sessao.token, sessao.hub), nomeArquivo(cancha, formato, new Date()));
      if (montado.current) setAviso({ tipo: "ok", texto: `Contingência em ${formato.toUpperCase()} gerada pelo Hub.` });
    } catch (falha) { if (montado.current) setAviso({ tipo: "erro", texto: `${falha instanceof Error ? falha.message : "Falha na exportação."}${situacao.confirmado ? "" : " Use a cópia do último retrato."}` }); }
    finally { if (montado.current) setExportando(null); }
  }
  function exportarRetrato() {
    if (!situacao.estado) return;
    salvarArquivo(new Blob([csvDoUltimoRetrato(situacao.estado)], { type: "text/csv;charset=utf-8" }), nomeArquivo(situacao.estado.cancha_nome, "csv", new Date(situacao.estado.gerado_em), true));
  }

  const { estado, confirmado, recebidoEm } = situacao;
  const opcoes = !dialogo || !estado ? [] : estado.fila.filter((item) => dialogo.acao === "rechamar" ? item.status === "PULADO" : item.inscricao_id === dialogo.inscricao && ["NA_BRETE", "AGUARDANDO"].includes(item.status));
  const dialogoVencido = dialogo !== null && estado !== null && opcoes.length === 0;
  useEffect(() => { if (dialogoVencido) { setDialogo(null); setAviso({ tipo: "erro", texto: "A fila mudou enquanto você escolhia o motivo. Nada foi alterado por esta tela." }); } }, [dialogoVencido]);
  if (!estado || recebidoEm === null) return <main className="narrador narrador-abertura"><p role="status">{situacao.mensagem ? `${situacao.mensagem} Tentando novamente…` : "Consultando a cancha no Hub…"}</p><button type="button" onClick={() => aoSair()}>Sair</button></main>;
  const painel = montarPainel(estado);
  const { naBrete, membro, puladas } = painel;
  const bloqueado = !confirmado || enviando || incerto !== null;
  const conflitos = estado.fila.reduce((soma, item) => soma + item.conflitos_pendentes, 0);
  return <main className={`narrador${confirmado ? "" : " narrador-antigo"}`}>
    <header className="narrador-topo">
      <div><h1>{estado.cancha_nome}</h1><p>{estado.volta ? `${estado.volta.modalidade_nome} · Volta ${estado.volta.numero}${estado.volta.forca ? ` · Força ${estado.volta.forca}` : ""} · ${painel.concluidas} de ${painel.total} concluídas` : "Sem volta em andamento"}</p></div>
      <p className={`narrador-conexao ${confirmado ? "narrador-conexao-ok" : "narrador-conexao-falha"}`}>{confirmado ? `${aoVivo ? "Ao vivo" : "Consulta a cada 4 s"} · ${hora(estado.gerado_em)}` : `SEM CONFIRMAÇÃO · retrato das ${hora(estado.gerado_em)}`}</p>
      <button type="button" onClick={() => aoSair()}>Sair</button>
    </header>
    <div className="narrador-avisos">
      {!confirmado && <p className="narrador-alerta" role="alert">{situacao.mensagem} A fila das {hora(estado.gerado_em)} pode ter mudado: ações bloqueadas até o Hub responder.</p>}
      {incerto && <div className="narrador-alerta" role="alert"><p>{incerto.mensagem} Não sabemos se {incerto.pedido.codigo} foi {incerto.pedido.acao === "pular" ? "pulada" : incerto.pedido.acao === "rechamar" ? "rechamada" : "chamada"}. Repetir é seguro: o Hub não aplica duas vezes.</p>
        <button type="button" disabled={enviando} onClick={() => void enviar(incerto.pedido)}>{enviando ? "Confirmando…" : "Confirmar novamente"}</button>
        {confirmado && recebidoEm > incerto.desde && <button type="button" disabled={enviando} onClick={() => setIncerto(null)}>Já conferi a fila</button>}</div>}
      {situacao.regrediu && <p className="narrador-alerta" role="alert">O histórico do Hub voltou no tempo, como ocorre ao restaurar um backup. Confira a fila com o jurado antes de seguir.</p>}
      {conflitos > 0 && <p className="narrador-alerta" role="status">{conflitos === 1 ? "Há 1 conflito" : `Há ${conflitos} conflitos`} de julgamento aguardando a comissão.</p>}
      {aviso && (confirmado || aviso.tipo === "erro") && <p className={aviso.tipo === "ok" ? "narrador-ok" : "narrador-alerta"} role={aviso.tipo === "ok" ? "status" : "alert"}>{aviso.texto}</p>}
    </div>
    <div className="narrador-blocos">
      <section className="narrador-bloco narrador-brete" aria-labelledby="titulo-brete"><h2 id="titulo-brete">Na brete</h2>
        {naBrete && membro ? <>
          <div aria-live="polite"><p className="narrador-apelido">{membro.nome}</p>
            <p className="narrador-equipe">{naBrete.codigo} · Laçador {membro.ordem} de {naBrete.membros.length} · {naBrete.ponteiro?.numero_tentativa}ª armada</p></div>
          <dl className="narrador-ficha"><div><dt>Entidade</dt><dd>{origemEquipe(membro.entidade ?? naBrete.entidade) ?? "Não informada"}</dd></div><div><dt>Cavalo</dt><dd>{membro.cavalo ?? "Não informado"}</dd></div></dl>
          {estado.insight && <p className="narrador-insight">{estado.insight}</p>}
          {naBrete.membros.length > 1 && <ol className="narrador-membros">{naBrete.membros.map((pessoa) => <li key={pessoa.competidor_id} aria-current={pessoa.competidor_id === membro.competidor_id ? "true" : undefined}>{pessoa.nome}<span>{naBrete.armadas.filter((armada) => armada.competidor_id === pessoa.competidor_id).map((armada) => RESULTADOS[armada.resultado_binario].charAt(0)).join(" ") || "–"}</span></li>)}</ol>}
          <button type="button" className="narrador-pular" disabled={bloqueado || !painel.podePularBrete} onClick={() => setDialogo({ acao: "pular", inscricao: naBrete.inscricao_id })}>{painel.podePularBrete ? "PULAR EQUIPE DA BRETE" : "Equipe já laçou: o jurado conclui"}</button>
        </> : <p className="narrador-vazio">{!estado.volta ? "Aguarde a direção gerar a ordem da próxima volta." : painel.proximas.length ? "Brete livre. Chame a primeira da fila." : puladas.length ? `Fila encerrada. ${puladas.length === 1 ? "Falta a comissão decidir a equipe pulada" : `Falta a comissão decidir as ${puladas.length} equipes puladas`}: nova chamada ou W.O. assinado.` : "Todas as equipes concluíram. A volta aguarda homologação."}</p>}
      </section>
      <section className="narrador-bloco narrador-fila" aria-labelledby="titulo-fila"><h2 id="titulo-fila">Fila da mangueira</h2>
        <p className="narrador-dica">{painel.podeChamar ? "Para chamar outra, pule as da frente." : naBrete && painel.proximas.length ? "Ao concluir a brete, a próxima entra sozinha." : "Ninguém aguardando."}{painel.restantes > 0 && ` Mais ${painel.restantes} depois destas.`}</p>
        <ol className="narrador-proximas">{painel.proximas.map((item, indice) => <li key={item.inscricao_id}>
          <div className="narrador-item"><p className="narrador-codigo"><strong>{item.posicao}º · {item.codigo}</strong>{item.descanso?.insuficiente && <em>Descanso curto {item.descanso.equipes_de_intervalo}/{estado.descanso_minimo}</em>}</p>
            <p className="narrador-nomes">{nomesDaEquipe(item)}</p><small>{origemEquipe(item.entidade ?? item.membros[0]?.entidade ?? null) ?? "Entidade não informada"}</small></div>
          <button type="button" className="narrador-chamar" disabled={bloqueado || indice > 0 || !painel.podeChamar} aria-label={`Chamar agora ${item.codigo}`} onClick={() => decidir("chamar-proximo", item)}>CHAMAR AGORA</button>
          <button type="button" disabled={bloqueado} aria-label={`Pular ${item.codigo}`} onClick={() => setDialogo({ acao: "pular", inscricao: item.inscricao_id })}>PULAR</button>
        </li>)}</ol>
        {puladas.length > 0 && <div className="narrador-pendentes"><p><strong>{puladas.length === 1 ? "1 pulada" : `${puladas.length} puladas`}</strong> {puladas.map((item) => `${item.codigo} ${nomesDaEquipe(item)}`).join(" · ")}</p><button type="button" disabled={bloqueado} onClick={() => setDialogo({ acao: "rechamar" })}>RECHAMAR</button></div>}
      </section>
      <section className="narrador-bloco narrador-rodape" aria-labelledby="titulo-ultimo"><h2 id="titulo-ultimo">Último lançamento</h2>
        {estado.ultimo_lancamento ? <UltimoLancamento ultimo={estado.ultimo_lancamento} geradoEm={estado.gerado_em} recebidoEm={recebidoEm} /> : <p className="narrador-vazio">Nenhuma armada nesta volta.</p>}
        <div className="narrador-panico" role="group" aria-label="Contingência">
          <button type="button" disabled={exportando !== null} onClick={() => void exportar("pdf")}>{exportando === "pdf" ? "Gerando…" : "PÂNICO: PDF"}</button>
          <button type="button" disabled={exportando !== null} onClick={() => void exportar("csv")}>{exportando === "csv" ? "Gerando…" : "PÂNICO: CSV"}</button>
          {!confirmado && <button type="button" onClick={exportarRetrato}>Cópia do último retrato</button>}
        </div>
      </section>
    </div>
    {dialogo && opcoes.length > 0 && <DialogoFila key={`${dialogo.acao}:${dialogo.inscricao ?? ""}`} acao={dialogo.acao} opcoes={opcoes} bloqueado={bloqueado} aoFechar={() => setDialogo(null)} aoDecidir={({ acao, item }, motivo) => decidir(acao, item, motivo)} />}
  </main>;
}

function Narrador() {
  const { canchaId } = useParams<{ canchaId: string }>();
  const rodeio = useSearchParams().get("rodeio") ?? "";
  const [sessao, setSessao] = useState<Sessao | null>(null);
  const [aviso, setAviso] = useState("");
  // A sessão fica só na memória desta aba: recarregar ou fechar exige o PIN de novo.
  if (!sessao) return <Acesso key={aviso} canchaId={canchaId} rodeio={rodeio} aviso={aviso} aoEntrar={(nova) => { setAviso(""); setSessao(nova); }} />;
  return <Cockpit key={`${canchaId}:${rodeio}`} canchaId={canchaId} rodeio={rodeio} sessao={sessao} aoSair={(motivo) => { setAviso(motivo ?? ""); setSessao(null); }} />;
}
export default function PaginaNarrador() { return <Suspense fallback={<main className="jurado">Carregando…</main>}><Narrador /></Suspense>; }
