"use client";

import { useMemo } from "react";
import { retratoOverlaySchema } from "@gestao-campeira/contracts";
import type { RetratoOverlay } from "@gestao-campeira/contracts";
import { nomeForca, nomesEquipe, RESULTADOS, rotuloVolta } from "../../../../../lib/telas-midia";
import { Marcas, RodizioPatrocinadores, usarArmadaNova } from "../../../pecas";
import { usarMidia } from "../../../usar-midia";
import type { Endereco } from "../../../usar-midia";

const DESTAQUE_MS = 4000;
const RECADOS = { ABRINDO: "Conectando ao Hub…", VIVO: "", ANTIGO: "Sem conexão com o Hub. A faixa some do ar até ele responder.", CONFERENCIA: "Placar em conferência. A faixa volta quando a mesa conferir a volta.", NAO_ENCONTRADA: "Cancha não encontrada. Confira se o rodeio já foi recebido neste Hub e copie o link novamente no painel." } as const;

function Faixa({ retrato: { cancha, volta, brete, campeas } }: { retrato: RetratoOverlay }) {
  if (!volta) return null;
  const recado = volta.situacao === "HOMOLOGADA" ? "Resultado homologado pela Comissão Julgadora" : volta.situacao === "AGUARDANDO_HOMOLOGACAO" ? "Volta encerrada na cancha. Aguardando homologação" : "Próxima equipe a caminho da brete";
  return <section className="faixa-base" aria-label="Na brete">
    <div className="faixa-prova"><strong>{cancha.nome}</strong><span>{volta.modalidade}</span><span>{rotuloVolta(volta)}</span></div>
    {campeas.length ? <div className="faixa-equipe"><p>{volta.acordo_racha ? "Racha homologado" : "Campeã"}{volta.forca && ` · ${nomeForca(volta.forca)}`}</p><strong className={campeas.length > 2 ? "faixa-campeas faixa-campeas-muitas" : "faixa-campeas"}>{campeas.map(nomesEquipe).join("  |  ")}</strong></div>
      : !brete ? <div className="faixa-equipe"><strong className="faixa-campeas faixa-campeas-muitas">{recado}</strong></div>
      : <><div className="faixa-equipe"><p><b>{brete.equipe.codigo}</b> {[brete.equipe.nome_equipe, brete.equipe.entidade].filter(Boolean).join(" · ")}</p>
          <ol className={brete.equipe.integrantes.length > 4 ? "faixa-integrantes faixa-integrantes-muitos" : "faixa-integrantes"}>{brete.equipe.integrantes.map((pessoa, indice) => {
            const casas = brete.integrantes.find(({ competidor_id }) => competidor_id === pessoa.id);
            return <li key={pessoa.id} aria-current={brete.membro_atual === indice + 1 ? "true" : undefined}><span>{pessoa.nomeExibicao}</span>{casas && <Marcas integrante={casas} />}</li>;
          })}</ol></div>
        <div className="faixa-placar"><strong>{brete.positivas}<small>/{brete.armadas_feitas}</small></strong><span>parcial</span></div></>}
  </section>;
}

/**
 * Faixa para OBS. Sem confirmação do Hub nada esportivo fica no ar: transmissão não tem como avisar que o número ficou velho.
 * `ensaio` mostra o fundo e o recado de conexão, para montar a cena; no ar ele não deve ser usado.
 */
export function Overlay({ verde, ensaio, ...endereco }: Endereco & { verde: boolean; ensaio: boolean }) {
  const { situacao: { retrato, estado }, revisado, base, falha } = usarMidia("overlay", retratoOverlaySchema, endereco);
  const nova = usarArmadaNova(retrato, DESTAQUE_MS);
  const patrocinadores = useMemo(() => retrato?.patrocinadores ?? [], [retrato]);
  const noAr = estado === "VIVO" && retrato !== null, recado = falha ?? RECADOS[estado];
  return <main className={["faixa", verde && "faixa-verde", ensaio && "faixa-ensaio"].filter(Boolean).join(" ")} data-estado={estado}>
    {ensaio && recado && <p className="faixa-recado" role="status">{recado}</p>}
    {retrato && patrocinadores.length > 0 && <aside className="faixa-patrocinio" aria-label="Patrocínio"><RodizioPatrocinadores itens={patrocinadores} base={base} segundos={retrato.intervalo_rotacao_segundos} /></aside>}
    {noAr && <div className="faixa-area">
      <div className="faixa-janela">{nova ? <p key={nova.julgamento_id} className={`faixa-armada faixa-armada-${nova.resultado.toLowerCase()}`} role="status"><strong>{RESULTADOS[nova.resultado]}</strong><span>{nova.competidor.nomeExibicao}</span></p>
        : revisado ? <p className="faixa-armada faixa-armada-revisada" role="status"><span>Resultado revisado pela Comissão Julgadora</span></p> : null}</div>
      <Faixa retrato={retrato} /></div>}
  </main>;
}
