"use client";

import { useState } from "react";
import { AVISO_PARCIAL, placarPortalSchema } from "@gestao-campeira/contracts";
import type { PlacarPortal, RodeioPublico } from "@gestao-campeira/contracts";
import { buscarMidia } from "../../../../lib/acompanhar-midia";
import { agruparResultados, caminhoPublico, momento, origemDosDados, periodo, procurarEquipe } from "../../../../lib/portal";
import { rotuloVolta, situacaoLinha } from "../../../../lib/telas-midia";
import { Integrantes, Marcas, Patrocinador } from "../../../(midia)/pecas";
import { usarPublico } from "../../usar-publico";

type Cancha = PlacarPortal["canchas"][number];
type Linhas = Cancha["classificacao"];
const LINHAS_ABERTAS = 10;

export function Placar({ slug, base, rodeio }: { slug: string; base: string; rodeio: RodeioPublico }) {
  const endereco = `${base}${caminhoPublico(slug, "/placar")}`;
  const { retrato, estado, recebidoEm } = usarPublico(`placar:${slug}`, async (sinal) => placarPortalSchema.parse(await buscarMidia(endereco, sinal)), { intervaloMs: 15_000, validadeMs: 45_000 });
  if (!retrato) return <p className="cartao" role="status">{estado === "ABRINDO" ? "Abrindo o placar…" : "Sem conexão com o serviço. A página tenta de novo sozinha."}</p>;
  const origemDados = origemDosDados(retrato, Date.now()), grupos = agruparResultados(retrato.resultados);
  const emProva = retrato.canchas.some(({ volta, em_conferencia }) => volta !== null || em_conferencia);
  return <>
    {estado === "ANTIGO" && recebidoEm !== null && <p className="aviso aviso-atencao" role="alert">Sem conexão. Estes números são os recebidos {momento(new Date(recebidoEm).toISOString(), Date.now())} e podem ter mudado.</p>}
    {origemDados && <p className="nota">{origemDados}</p>}
    {!emProva && grupos.length === 0 && <section className="cartao"><h2>As provas ainda não começaram</h2><p>O rodeio vai de {periodo(rodeio.data_inicio, rodeio.data_fim)}. Quando a primeira equipe entrar na cancha, o placar aparece aqui.</p></section>}
    {grupos.length > 0 && <section className="cartao" aria-label="Resultados"><h2>Resultados</h2>{grupos.map(({ chave, titulo, itens }) => <div key={chave} className="resultado"><h3>{titulo}</h3>
      <ol>{itens.map(({ colocacao, equipe, acordo_racha }) => <li key={`${colocacao}:${equipe.inscricao_id}`}><b>{colocacao}º</b><span><Integrantes equipe={equipe} />{equipe.entidade && <small>{equipe.entidade}</small>}{acordo_racha && <small>Prêmio dividido por acordo entre as equipes</small>}</span></li>)}</ol></div>)}</section>}
    {emProva && retrato.canchas.map((cancha) => <CanchaAoVivo key={cancha.cancha.id} dados={cancha} endereco={endereco} />)}
    {retrato.patrocinadores.length > 0 && <section className="patrocinadores" aria-label="Patrocinadores"><h2>Patrocínio</h2><ul>{retrato.patrocinadores.map((item) => <li key={item.id}><Patrocinador item={item} base={base} /></li>)}</ul></section>}
  </>;
}

function CanchaAoVivo({ dados: { cancha, volta, brete, proximas, classificacao, total_na_classificacao, em_conferencia }, endereco }: { dados: Cancha; endereco: string }) {
  if (em_conferencia) return <section className="cartao" aria-label={cancha.nome}><h2>{cancha.nome}</h2><p>Placar em conferência pela mesa. Os números voltam assim que a correção terminar.</p></section>;
  if (!volta) return <section className="cartao" aria-label={cancha.nome}><h2>{cancha.nome}</h2><p>As provas desta cancha ainda não começaram.</p></section>;
  const homologada = volta.situacao === "HOMOLOGADA";
  return <section className="cartao" aria-label={cancha.nome}>
    <h2>{cancha.nome}</h2><p className="volta"><strong>{volta.modalidade}</strong> {rotuloVolta(volta)}. {homologada ? "Resultado homologado." : volta.situacao === "AGUARDANDO_HOMOLOGACAO" ? "Volta encerrada, aguardando homologação." : `${volta.equipes_concluidas} de ${volta.total_equipes} equipes já laçaram.`}</p>
    {brete && <div className="na-brete" role="group" aria-label="Na brete"><h3>Na brete <small>{brete.equipe.codigo}</small></h3>
      <ul>{brete.equipe.integrantes.map((pessoa, indice) => { const situacao = brete.integrantes.find(({ competidor_id }) => competidor_id === pessoa.id); return <li key={pessoa.id} aria-current={brete.membro_atual === indice + 1 || undefined}><span>{pessoa.nomeExibicao}</span>{situacao && <Marcas integrante={situacao} />}</li>; })}</ul>
      {brete.equipe.entidade && <p>{brete.equipe.entidade}</p>}</div>}
    {proximas.length > 0 && <div className="proximas"><h3>Próximas equipes</h3><ol>{proximas.map((equipe) => <li key={equipe.inscricao_id}><small>{equipe.codigo}</small><span><Integrantes equipe={equipe} /></span></li>)}</ol></div>}
    {classificacao.length > 0 && <Classificacao linhas={classificacao} total={total_na_classificacao} endereco={`${endereco}?cancha=${cancha.id}`} canchaId={cancha.id} voltaId={volta.id} />}
    {!homologada && <p className="nota">{AVISO_PARCIAL}</p>}
  </section>;
}

/** A lista inteira pode ter centenas de equipes: só é buscada quando a pessoa procura a dela, e diz de quando é. */
function Classificacao({ linhas, total, endereco, canchaId, voltaId }: { linhas: Linhas; total: number; endereco: string; canchaId: string; voltaId: string }) {
  const [completa, setCompleta] = useState<{ voltaId: string; em: string; linhas: Linhas } | null>(null);
  const [busca, setBusca] = useState(""), [situacao, setSituacao] = useState<"PARADA" | "BUSCANDO" | "FALHOU">("PARADA");
  async function buscarTodas() {
    setSituacao("BUSCANDO");
    try {
      const { gerado_em, canchas } = placarPortalSchema.parse(await buscarMidia(endereco, AbortSignal.timeout(15_000))), atual = canchas.find(({ cancha }) => cancha.id === canchaId);
      if (!atual?.volta) throw new Error("Lista indisponível.");
      setCompleta({ voltaId: atual.volta.id, em: gerado_em, linhas: atual.classificacao }); setSituacao("PARADA");
    } catch { setSituacao("FALHOU"); }
  }
  const aberta = completa?.voltaId === voltaId ? completa : null, mostradas = aberta ? procurarEquipe(aberta.linhas, busca) : linhas.slice(0, LINHAS_ABERTAS);
  const comAcumulado = mostradas.some(({ acumulado }) => acumulado !== null);
  return <div className="classificacao"><h3>Classificação</h3>
    {aberta && <><p className="nota">Lista completa {momento(aberta.em, Date.now())}. <button type="button" className="link" disabled={situacao === "BUSCANDO"} onClick={() => void buscarTodas()}>Atualizar</button> <button type="button" className="link" onClick={() => { setCompleta(null); setBusca(""); }}>Voltar às primeiras</button></p>
      <label>Procurar equipe<input type="search" value={busca} onChange={(evento) => setBusca(evento.target.value)} placeholder="Nome, código ou CTG" /></label></>}
    {mostradas.length > 0 ? <table><thead><tr><th scope="col">Equipe</th><th scope="col">Volta</th>{comAcumulado && <th scope="col">Total</th>}</tr></thead>
      <tbody>{mostradas.map((linha) => { const resultado = situacaoLinha(linha); return <tr key={linha.equipe.inscricao_id}><td><Integrantes equipe={linha.equipe} /><small>{[linha.equipe.codigo, linha.equipe.entidade].filter(Boolean).join(" · ")}</small>{resultado && <small className={`selo selo-${linha.resultado?.toLowerCase()}`}>{resultado}</small>}</td>
        <td>{linha.wo ? "W.O." : <><b>{linha.positivas}</b><small>de {linha.armadas_feitas}</small></>}</td>{comAcumulado && <td><b>{linha.acumulado ?? ""}</b></td>}</tr>; })}</tbody></table>
      : <p>Nenhuma equipe com esse nome ou código nesta volta.</p>}
    {!aberta && total > Math.min(linhas.length, LINHAS_ABERTAS) && <button type="button" className="secundario" disabled={situacao === "BUSCANDO"} onClick={() => void buscarTodas()}>{situacao === "BUSCANDO" ? "Buscando…" : `Ver todas as ${total} equipes`}</button>}
    {situacao === "FALHOU" && <p className="aviso aviso-atencao" role="alert">Não foi possível buscar a lista completa. Tente de novo.</p>}
  </div>;
}
