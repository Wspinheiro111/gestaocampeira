"use client";

import { Suspense } from "react";
import { FormularioNuvem, usarEntrada } from "../../acesso-nuvem";
import { ACESSO, Painel } from "./painel";

function Pagina() {
  const [sessao, setSessao] = usarEntrada(ACESSO.papeis);
  if (sessao) return <Painel sessao={sessao} aoTrocarSessao={setSessao} aoSair={() => setSessao(null)} />;
  return <main className="terminal painel terminal-acesso"><h1>Meu CTG</h1><p className="desenvolvimento">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
    <p>Entrada do patrão, pela internet.</p><FormularioNuvem botao="Entrar" acesso={ACESSO} aoEntrar={(nova) => { setSessao(nova); return null; }} /></main>;
}
export default function PaginaCtg() { return <Suspense fallback={<main className="terminal painel"><p>Carregando…</p></main>}><Pagina /></Suspense>; }
