"use client";

import { inicioParqueSchema } from "@gestao-campeira/contracts";
import { origemDoHub, requisitar } from "../lib/api";
import { linksDoDia } from "../lib/cadastro";
import { SITUACAO_RODEIO } from "../lib/painel";
import { usarConsulta } from "./usar-consulta";

const ler = async (sinal: AbortSignal) => inicioParqueSchema.parse(await requisitar("/api/v1/parque/inicio", undefined, undefined, origemDoHub(), sinal));

/** Quem abre só o endereço do computador do parque escolhe aqui a tela do aparelho. Funciona sem internet, e cada tela ainda pede o PIN de quem trabalha nela. */
export function InicioDoParque() {
  const { dados, falha } = usarConsulta("inicio", ler, { intervaloMs: 15_000 });
  return <><header className="topo terminal-topo"><div className="marca"><strong>Gestão Campeira</strong><span>Computador do parque</span></div></header>
    <main className="terminal painel cadastro"><h1>Qual tela é a deste aparelho?</h1>
      {falha && <p className="alerta" role="alert">{falha}</p>}
      {!dados && !falha && <p role="status">Procurando o rodeio…</p>}
      {dados?.rodeios.map(({ id, nome, status, canchas }) => <section key={id} aria-label={nome}><h2>{nome}</h2><p>{SITUACAO_RODEIO[status]}.</p>
        {linksDoDia("", id, canchas.map((cancha) => ({ ...cancha, ativa: 1 }))).map(({ grupo, links }) => <section key={grupo} className="grupo-links" aria-label={grupo}><h3>{grupo}</h3>
          <ul>{links.map(({ nome: tela, para, url }) => <li key={url} className="ficha"><div className="ficha-texto"><h4><a href={url}>{tela}</a></h4><p>{para}.</p></div></li>)}</ul></section>)}</section>)}
      <p className="dica">É da patronagem e quer mexer no cadastro? <a href="/painel">Abrir o painel</a>, com internet.</p></main></>;
}
