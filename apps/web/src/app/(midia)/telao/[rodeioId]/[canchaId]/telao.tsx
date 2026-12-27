"use client";

import { useEffect, useMemo } from "react";
import { AVISO_PARCIAL, retratoTelaoSchema } from "@gestao-campeira/contracts";
import type { RetratoTelao } from "@gestao-campeira/contracts";
import { nomeForca, paginar, RESULTADOS, rotuloVolta, situacaoLinha } from "../../../../../lib/telas-midia";
import { Integrantes, Marcas, RodizioPatrocinadores, usarArmadaNova } from "../../../pecas";
import { usarMidia } from "../../../usar-midia";
import { usarVez } from "../../../usar-relogio";
import type { Endereco } from "../../../usar-midia";

const LINHAS_POR_PAGINA = 8, SEGUNDOS_POR_PAGINA = 10, DESTAQUE_MS = 4000;
const hora = (instante: string | number) => new Date(instante).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });

type Volta = NonNullable<RetratoTelao["volta"]>;
function NaBrete({ brete, volta }: { brete: RetratoTelao["brete"]; volta: Volta }) {
  if (!brete) return <div className="telao-espera">{volta.situacao === "AGUARDANDO_HOMOLOGACAO" ? <><h2>Volta encerrada na cancha</h2><p>Aguardando a assinatura da Comissão Julgadora.</p></> : <><h2>Brete livre</h2><p>A próxima equipe já vai ser chamada.</p></>}</div>;
  const { equipe, integrantes, membro_atual } = brete;
  return <>
    <div className="telao-equipe"><h2>Na brete</h2><p><b>{equipe.codigo}</b>{[equipe.nome_equipe, equipe.entidade].filter(Boolean).map((texto) => <span key={texto}>{texto}</span>)}</p></div>
    <ol className={`telao-integrantes ${equipe.integrantes.length > 4 ? "telao-integrantes-muitos" : equipe.integrantes.length > 2 ? "telao-integrantes-4" : ""}`}>{equipe.integrantes.map((pessoa, indice) => {
      const casas = integrantes.find(({ competidor_id }) => competidor_id === pessoa.id), atual = membro_atual === indice + 1;
      return <li key={pessoa.id} aria-current={atual ? "true" : undefined}><span className="telao-nome">{pessoa.nomeExibicao}{atual && <small>laçando</small>}</span>{casas && <Marcas integrante={casas} />}</li>;
    })}</ol>
    <p className="telao-placar"><strong>{brete.positivas}</strong><span>{brete.positivas === 1 ? "positiva" : "positivas"} em {brete.armadas_feitas} de {brete.armadas_total} armadas</span></p>
  </>;
}

function Campeas({ campeas, volta }: { campeas: RetratoTelao["campeas"]; volta: Volta }) {
  return <div className="telao-campeas"><h2>{volta.acordo_racha ? "Racha homologado" : "Campeã"}{volta.forca && ` · ${nomeForca(volta.forca)}`}</h2>
    <ul className={campeas.length > 3 ? "telao-campeas-muitas" : undefined}>{campeas.map((equipe) => <li key={equipe.inscricao_id}><strong><Integrantes equipe={equipe} /></strong><span>{[equipe.codigo, equipe.nome_equipe, equipe.entidade].filter(Boolean).join(" · ")}</span></li>)}</ul>
    {volta.homologada_em && <p>Homologado pela Comissão Julgadora às {hora(volta.homologada_em)}</p>}</div>;
}

function Classificacao({ linhas, total, volta }: { linhas: RetratoTelao["classificacao"]; total: number; volta: Volta }) {
  const paginas = paginar(linhas, LINHAS_POR_PAGINA), vez = usarVez(paginas.length, SEGUNDOS_POR_PAGINA), pagina = vez === null ? [] : paginas[vez] ?? [];
  const homologada = volta.situacao === "HOMOLOGADA", acumulado = linhas.some((linha) => linha.acumulado !== null);
  return <section className="telao-classificacao" aria-label="Classificação"><h2>Classificação <small>{homologada ? "homologada" : "parcial"}</small></h2>
    {pagina.length ? <table><thead><tr><th>Equipe</th><th>Volta</th>{acumulado && <th>Soma</th>}{homologada && <th className="telao-situacao">Situação</th>}</tr></thead>
      <tbody>{pagina.map((linha) => <tr key={linha.equipe.inscricao_id} className={linha.resultado ? `telao-${linha.resultado.toLowerCase()}` : undefined}>
        <td><span className="telao-nomes"><Integrantes equipe={linha.equipe} /></span><small>{[linha.equipe.codigo, linha.equipe.entidade].filter(Boolean).join(" · ")}</small></td>
        <td>{linha.wo ? "W.O." : <>{linha.positivas}<small>/{linha.armadas_feitas}</small></>}</td>{acumulado && <td>{linha.acumulado}</td>}{homologada && <td className="telao-situacao">{situacaoLinha(linha)}</td>}</tr>)}</tbody></table>
      : <p className="telao-sem-linhas">{vez === null && linhas.length ? "" : "Nenhuma armada publicada nesta volta."}</p>}
    <p className="telao-paginas">{paginas.length > 1 && vez !== null && `Parte ${vez + 1} de ${paginas.length}`}{total > linhas.length && ` · as ${linhas.length} primeiras de ${total} equipes`}</p>
  </section>;
}

export function Telao(endereco: Endereco) {
  const { situacao, revisado, base, falha } = usarMidia("telao", retratoTelaoSchema, endereco);
  const { retrato, estado, recebidoEm } = situacao;
  const nova = usarArmadaNova(retrato, DESTAQUE_MS);
  const patrocinadores = useMemo(() => retrato?.patrocinadores ?? [], [retrato]);
  // Com o cabo no notebook, a tela apagaria sozinha no meio da prova. Onde o navegador não permite, vale a configuração do aparelho.
  useEffect(() => {
    let trava: WakeLockSentinel | null = null, encerrado = false;
    const manter = () => { if (document.visibilityState === "visible" && "wakeLock" in navigator) void navigator.wakeLock.request("screen").then((obtida) => { if (encerrado) void obtida.release(); else trava = obtida; }).catch(() => undefined); };
    manter(); document.addEventListener("visibilitychange", manter);
    return () => { encerrado = true; document.removeEventListener("visibilitychange", manter); void trava?.release(); };
  }, []);
  if (falha) return <main className="telao telao-recado"><h1>Telão sem configuração</h1><p>{falha}</p></main>;
  if (!retrato) return <main className="telao telao-recado"><div role="status"><h1>{estado === "CONFERENCIA" ? "Placar em conferência" : estado === "NAO_ENCONTRADA" ? "Cancha não encontrada" : estado === "ANTIGO" ? "Sem conexão com o Hub" : "Conectando ao Hub…"}</h1>
    <p>{estado === "CONFERENCIA" ? "Os resultados voltam assim que a mesa conferir a volta." : estado === "NAO_ENCONTRADA" ? "Confira se o rodeio já foi recebido neste Hub e copie o link do telão novamente no painel." : estado === "ANTIGO" ? "Tentando novamente. A tela volta sozinha." : ""}</p></div></main>;
  const { rodeio, cancha, volta, brete, campeas, proximas, classificacao, total_na_classificacao, intervalo_rotacao_segundos } = retrato;
  return <main className={estado === "VIVO" ? "telao" : "telao telao-parado"}>
    <header className="telao-topo"><div><h1>{cancha.nome}</h1>{volta && <p>{volta.modalidade} · {rotuloVolta(volta)}</p>}</div><div className="telao-rodeio"><strong>{rodeio.nome}</strong><span>{rodeio.entidade} · {rodeio.cidade_uf}</span></div></header>
    {estado !== "VIVO" ? <p className="telao-faixa telao-faixa-alerta" role="alert">Sem conexão com o Hub{recebidoEm !== null && ` desde ${hora(recebidoEm)}`}. Estes números podem ter mudado.</p>
      : revisado ? <p className="telao-faixa" role="status">Resultado revisado pela Comissão Julgadora</p> : null}
    {!volta ? <div className="telao-espera"><h2>As provas desta cancha ainda não começaram</h2></div> : <div className="telao-corpo">
      <section className="telao-brete" aria-label="Na brete">{campeas.length ? <Campeas campeas={campeas} volta={volta} /> : volta.situacao === "HOMOLOGADA" ? <div className="telao-espera"><h2>Resultado homologado</h2><p>{rotuloVolta(volta)}{volta.homologada_em && `, às ${hora(volta.homologada_em)}`}</p></div> : <NaBrete brete={brete} volta={volta} />}
        {nova && estado === "VIVO" && <div key={nova.julgamento_id} className={`telao-destaque telao-destaque-${nova.resultado.toLowerCase()}`} role="status"><strong>{RESULTADOS[nova.resultado]}</strong><span>{nova.competidor.nomeExibicao}</span></div>}</section>
      <section className="telao-proximas" aria-label="Próximas equipes"><h2>Próximas</h2>{proximas.length ? <ol>{proximas.map((equipe) => <li key={equipe.inscricao_id}><b>{equipe.codigo}</b><span className="telao-nomes"><Integrantes equipe={equipe} /></span></li>)}</ol> : <p className="telao-sem-linhas">Nenhuma equipe aguardando.</p>}</section>
      <Classificacao linhas={classificacao} total={total_na_classificacao} volta={volta} />
    </div>}
    <footer className="telao-rodape"><RodizioPatrocinadores itens={patrocinadores} base={base} segundos={intervalo_rotacao_segundos} usarBanner /><p>{volta && volta.situacao !== "HOMOLOGADA" ? AVISO_PARCIAL : ""}</p></footer>
  </main>;
}
