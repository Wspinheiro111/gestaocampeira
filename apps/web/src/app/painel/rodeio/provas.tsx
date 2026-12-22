"use client";

import { useState } from "react";
import { z } from "zod";
import { porteiraEventoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { PainelRodeio, ProvaPainel, VoltaPainel } from "@gestao-campeira/contracts";
import { identificar } from "../../../lib/balcao-secretaria";
import { acaoDoPasso, aceitaRacha, canchasLivres, equipes, ocupacaoDaCancha, passoDaProva, passoDaVolta, podeFazer, quando, quemFaz, tituloVolta } from "../../../lib/painel";
import type { Passo } from "../../../lib/painel";
import { usarTerminal } from "../../terminal";
import { Assinatura } from "../assinatura";

export type Tela = "conferencia" | "racha" | "premiacao";
type Abrir = (volta: string, tela: Tela) => void;
type Partes = { painel: PainelRodeio; aoAbrir: Abrir; aoMudar: () => void; aoAvisar: (texto: string) => void };
const sorteadaSchema = z.object({ volta_id: uuidV7Schema, quantidade: z.number().int().positive() });

/** O sorteio não volta atrás: por isso a confirmação diz quantas equipes entram e em qual cancha. */
function Sorteio({ prova, volta, painel, aoMudar, aoAvisar }: { prova: ProvaPainel; volta?: VoltaPainel } & Omit<Partes, "aoAbrir">) {
  const { dispositivo, ocupado, conectado, enviar } = usarTerminal();
  const [aberto, setAberto] = useState(false), [recusa, setRecusa] = useState("");
  const livres = volta ? painel.canchas.filter(({ id }) => id === volta.cancha_id) : canchasLivres(painel);
  const [escolhida, setEscolhida] = useState("");
  const cancha = livres.find(({ id }) => id === escolhida) ?? livres.find(({ id }) => id === prova.cancha_padrao_id) ?? livres[0];
  const quantidade = volta?.equipes ?? prova.inscricoes;
  if (!aberto) return <button type="button" className="principal" disabled={ocupado || !conectado} aria-label={`Sortear a ordem de ${prova.nome}`} onClick={() => { setRecusa(""); setAberto(true); }}>Sortear a ordem</button>;
  return <div className="confirmacao" role="group" aria-label={`Confirmar o sorteio de ${prova.nome}`}>
    {livres.length > 1 && <label>Cancha<select autoFocus value={cancha?.id ?? ""} disabled={ocupado} onChange={(evento) => setEscolhida(evento.target.value)}>{livres.map(({ id, nome }) => <option key={id} value={id}>{nome}{id === prova.cancha_padrao_id ? " (padrão da prova)" : ""}</option>)}</select></label>}
    <p>Sortear a ordem de <strong>{equipes(quantidade)}</strong> em <strong>{cancha?.nome}</strong>. O sorteio não pode ser refeito.{!volta && " Depois dele, equipe nova só entra por encaixe, feito na secretaria."}</p>
    {recusa && <p className="alerta" role="alert">{recusa}</p>}
    <div className="botoes"><button type="button" className="principal" autoFocus={livres.length <= 1} disabled={ocupado || !conectado || !cancha} onClick={() => {
      if (!cancha) return;
      setRecusa("");
      enviar({ caminho: `/api/v1/modalidades/${prova.modalidade_id}/voltas/gerar-ordem`, descricao: "ordem sorteada", corpo: { ...identificar(dispositivo), cancha_id: cancha.id, ...(volta ? { volta_id: volta.id } : {}) }, resposta: sorteadaSchema }, (resposta) => {
        aoMudar();
        if (resposta.tipo === "RECUSADO") { setRecusa(resposta.mensagem); return; }
        setAberto(false); aoAvisar(`${prova.nome}: ordem sorteada com ${equipes(resposta.dados.quantidade)} em ${cancha.nome}. A primeira equipe já pode ser chamada.`);
      });
    }}>Sortear agora</button><button type="button" className="link" disabled={ocupado} onClick={() => setAberto(false)}>Voltar</button></div></div>;
}

function Porteira({ prova, andamento, aoMudar, aoAvisar }: { prova: ProvaPainel; andamento: boolean } & Pick<Partes, "aoMudar" | "aoAvisar">) {
  const { sessao, dispositivo, ocupado, enviar } = usarTerminal();
  const [aberto, setAberto] = useState(false), [recusa, setRecusa] = useState("");
  const { porteira_aberta: aberta } = prova, acao = aberta ? "FECHAR" : "REABRIR";
  return <div className="porteira-prova"><p><span className={aberta ? "etiqueta etiqueta-ok" : "etiqueta"}>{aberta ? "Porteira aberta" : "Porteira fechada"}</span>
    {andamento && podeFazer(sessao.papel, "PORTEIRA") && !aberto && <button type="button" className="link" disabled={ocupado} aria-label={`${aberta ? "Fechar" : "Reabrir"} a porteira de ${prova.nome}`} onClick={() => { setRecusa(""); setAberto(true); }}>{aberta ? "Fechar porteira…" : "Reabrir porteira…"}</button>}</p>
    {aberto && <Assinatura semPin focar botao={aberta ? "Fechar a porteira" : "Reabrir a porteira"} exemplo={aberta ? "Prazo de inscrição encerrado" : "Equipe na fila antes do prazo"} recusa={recusa} aoVoltar={() => setAberto(false)}
      aoAssinar={({ motivo }) => { setRecusa(""); enviar({ caminho: `/api/v1/modalidades/${prova.modalidade_id}/porteira`, descricao: "mudança da porteira", corpo: { ...identificar(dispositivo), acao, motivo }, resposta: porteiraEventoSchema }, (resposta) => {
        aoMudar();
        if (resposta.tipo === "RECUSADO") { setRecusa(resposta.mensagem); return; }
        setAberto(false); aoAvisar(`${prova.nome}: porteira ${acao === "FECHAR" ? "fechada. A secretaria não recebe mais inscrição nem recompra desta prova." : "reaberta."}`);
      }); }}><p>{aberta ? "Com a porteira fechada, a secretaria não recebe inscrição nem recompra desta prova. As voltas em andamento seguem normalmente." : "A secretaria volta a receber inscrições e recompras desta prova."}</p></Assinatura>}
  </div>;
}

const BOTAO = { CONFERIR: "Conferir", ACOMPANHAR: "Ver as armadas", PREMIAR: "Assinar a premiação" } as const;
function Volta({ volta, prova, painel, aoAbrir, aoMudar, aoAvisar }: { volta: VoltaPainel; prova: ProvaPainel } & Partes) {
  const { sessao: { papel } } = usarTerminal();
  const passo = passoDaVolta(volta, prova, painel), acao = acaoDoPasso(passo);
  const confere = podeFazer(papel, "CONFERIR"), titulo = tituloVolta(volta), cancha = painel.canchas.find(({ id }) => id === volta.cancha_id)?.nome;
  return <li className={acao ? "volta volta-espera" : "volta"}><div className="volta-texto"><h4>{titulo}{cancha && <span> · {cancha}</span>}</h4><p>{passo.texto}</p>
      {volta.campea && <p>Campeã: <strong>{volta.campea.integrantes.join(" e ")}</strong> ({volta.campea.codigo_formacao})</p>}
      {volta.homologada_em && <p className="dica">Assinada{volta.homologada_por && ` por ${volta.homologada_por}`} em {quando(volta.homologada_em)}.</p>}
      {acao && !podeFazer(papel, acao) && <p className="dica">Quem decide: {quemFaz(acao)}.</p>}</div>
    <div className="botoes">
      {passo.tipo === "SORTEAR" && podeFazer(papel, "SORTEAR") && <Sorteio volta={volta} prova={prova} painel={painel} aoMudar={aoMudar} aoAvisar={aoAvisar} />}
      {(passo.tipo === "CONFERIR" || passo.tipo === "ACOMPANHAR") && confere && <button type="button" className={passo.tipo === "CONFERIR" ? "principal" : ""} aria-label={`${BOTAO[passo.tipo]}: ${prova.nome}, ${titulo}`} onClick={() => aoAbrir(volta.id, "conferencia")}>{BOTAO[passo.tipo]}</button>}
      {passo.tipo === "PREMIAR" && podeFazer(papel, "PREMIAR") && <button type="button" className="principal" aria-label={`Assinar a premiação: ${prova.nome}, ${titulo}`} onClick={() => aoAbrir(volta.id, "premiacao")}>{BOTAO.PREMIAR}</button>}
      {volta.desfecho && passo.tipo !== "PREMIAR" && podeFazer(papel, "PREMIAR") && <button type="button" aria-label={`Colocações premiadas: ${prova.nome}, ${titulo}`} onClick={() => aoAbrir(volta.id, "premiacao")}>Colocações premiadas</button>}
      {aceitaRacha(volta, prova) && podeFazer(papel, "RACHA") && <button type="button" aria-label={`Acordo de racha: ${prova.nome}, ${titulo}`} onClick={() => aoAbrir(volta.id, "racha")}>Acordo de racha</button>}
      {volta.status === "HOMOLOGADA" && confere && <button type="button" className="link" aria-label={`Ver as armadas: ${prova.nome}, ${titulo}`} onClick={() => aoAbrir(volta.id, "conferencia")}>Ver as armadas</button>}
    </div></li>;
}

function Prova({ prova, ...partes }: { prova: ProvaPainel } & Partes) {
  const { sessao: { papel } } = usarTerminal();
  const inicio = prova.voltas.length ? null : passoDaProva(prova, partes.painel);
  // Fica à vista o que está vivo e o desfecho da disputa; as voltas já superadas ficam recolhidas.
  const vivas = prova.voltas.filter(({ status, desfecho }) => status !== "HOMOLOGADA" || desfecho), passadas = prova.voltas.filter((volta) => !vivas.includes(volta));
  return <li className="prova-painel" id={`prova-${prova.modalidade_id}`}><div className="prova-topo"><h3>{prova.nome}</h3><p>{equipes(prova.inscricoes)} na prova</p><Porteira prova={prova} andamento={partes.painel.rodeio.status === "EM_ANDAMENTO"} aoMudar={partes.aoMudar} aoAvisar={partes.aoAvisar} /></div>
    <ul>
      {inicio && <li className={inicio.tipo === "NADA" ? "volta" : "volta volta-espera"}><div className="volta-texto"><h4>Primeira volta</h4><p>{inicio.texto}</p>{inicio.tipo === "SORTEAR" && !podeFazer(papel, "SORTEAR") && <p className="dica">Quem sorteia: {quemFaz("SORTEAR")}.</p>}</div>
        {inicio.tipo === "SORTEAR" && podeFazer(papel, "SORTEAR") && <div className="botoes"><Sorteio prova={prova} {...partes} /></div>}</li>}
      {vivas.map((volta) => <Volta key={volta.id} volta={volta} prova={prova} {...partes} />)}
    </ul>
    {passadas.length > 0 && <details><summary>Voltas já homologadas ({passadas.length})</summary><ul>{passadas.map((volta) => <Volta key={volta.id} volta={volta} prova={prova} {...partes} />)}</ul></details>}
  </li>;
}

export function Provas(partes: Partes) {
  const { painel } = partes;
  const esperam = (passo: Passo) => passo.tipo !== "NADA" && passo.tipo !== "ACOMPANHAR";
  const decisoes = painel.provas.flatMap((prova) => (prova.voltas.length ? prova.voltas.map((volta) => ({ titulo: tituloVolta(volta), passo: passoDaVolta(volta, prova, painel) })) : [{ titulo: "", passo: passoDaProva(prova, painel) }]).filter(({ passo }) => esperam(passo)).map(({ titulo }) => ({ prova, titulo })));
  return <>
    <section aria-label="Canchas"><ul className="canchas">{painel.canchas.map((cancha) => {
      const ocupacao = ocupacaoDaCancha(painel, cancha.id);
      return <li key={cancha.id}><h3>{cancha.nome}</h3>{ocupacao ? <><p><strong>{ocupacao.prova.nome}</strong>, {tituloVolta(ocupacao.volta)}</p><p>{ocupacao.volta.concluidas} de {equipes(ocupacao.volta.equipes)}</p><progress value={ocupacao.volta.concluidas} max={Math.max(1, ocupacao.volta.equipes)} aria-label={`Andamento em ${cancha.nome}`} /></> : <p>{cancha.ativa ? "Livre" : "Desativada"}</p>}</li>;
    })}</ul></section>
    <p className="decisoes" role="status">{decisoes.length === 0 ? "Nenhuma decisão pendente agora." : <><strong>{decisoes.length === 1 ? "1 decisão pendente:" : `${decisoes.length} decisões pendentes:`}</strong> {decisoes.map(({ prova, titulo }, indice) => <span key={`${prova.modalidade_id}${titulo}`}>{indice > 0 && ", "}<a href={`#prova-${prova.modalidade_id}`}>{prova.nome}{titulo && ` (${titulo})`}</a></span>)}</>}</p>
    <ul className="provas">{painel.provas.map((prova) => <Prova key={prova.modalidade_id} prova={prova} {...partes} />)}</ul>
    {painel.provas.length === 0 && <p>Este rodeio não tem provas cadastradas.</p>}
  </>;
}
