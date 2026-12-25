"use client";

import { Suspense, useMemo, useState } from "react";
import { minhaEntidadeSchema } from "@gestao-campeira/contracts";
import { idDispositivo } from "../../../lib/fila-narrador";
import { NOME_PAPEL } from "../../../lib/painel";
import { ritmo } from "../../../lib/recebimento";
import { FormularioNuvem, usarEntrada } from "../../acesso-nuvem";
import type { AcessoNuvem } from "../../acesso-nuvem";
import { PainelNuvem, usarNavegacao } from "../../painel-nuvem";
import { TerminalProvider, usarSessao } from "../../terminal";
import type { Sessao } from "../../terminal";
import { usarConsulta } from "../../usar-consulta";
import { Lacadores } from "./lacadores";
import { Recebimento } from "./recebimento";

const ACESSO: AcessoNuvem = { papeis: ["PATRAO"], recusa: "Quem cuida do cadastro do CTG é o patrão." };
/** Uma página só: não há para onde navegar dentro dela. */
const AQUI = {}, semEndereco = () => "?";
const INTERVALO = { AGORA: 2_000, LOGO: 4_000, NORMAL: 15_000 } as const;

function Painel({ sessao, aoTrocarSessao, aoSair }: { sessao: Sessao; aoTrocarSessao: (sessao: Sessao) => void; aoSair: () => void }) {
  const [dispositivo] = useState(idDispositivo), [recado, setRecado] = useState(""), [passo, setPasso] = useState<keyof typeof INTERVALO>("NORMAL");
  const envio = usarSessao(sessao, aoTrocarSessao), { enviar, consultar, ocupado } = envio, navegacao = usarNavegacao(AQUI, semEndereco, ocupado);
  const ler = useMemo(() => async (sinal: AbortSignal) => { const lido = await consultar("/api/v1/entidade", minhaEntidadeSchema, sinal); setPasso(lido.gestaoctg.ligacao?.lacadores?.buscando ? "AGORA" : ritmo(lido.recebimento)); return lido; }, [consultar]);
  // Enquanto o outro sistema não responde, a tela pergunta mais vezes.
  const { dados, falha, atualizar } = usarConsulta("meu-ctg", ler, { intervaloMs: INTERVALO[passo], servico: "NUVEM" }), conectado = dados !== null && falha === null;
  const terminal = useMemo(() => ({ rodeio: "", sessao, dispositivo, ocupado, conectado, consultar, enviar }), [sessao, dispositivo, ocupado, conectado, consultar, enviar]);
  return <TerminalProvider value={terminal}>
    <PainelNuvem titulo="Meu CTG" detalhe={dados ? `${dados.nome_entidade} · ${NOME_PAPEL[sessao.papel]}` : `Gestão Campeira · ${NOME_PAPEL[sessao.papel]}`} acesso={ACESSO} sessao={sessao} envio={envio} falha={falha} carregado={dados !== null} navegacao={navegacao} recado={recado} aoFecharRecado={() => setRecado("")} aoSair={aoSair}>
      <div className="area">{!dados ? <p role="status">{falha ? "Tentando de novo…" : "Carregando…"}</p> : <><h2>{dados.nome_entidade}</h2><p>{dados.cidade} ({dados.uf}). O que está aqui vale para todos os rodeios do CTG. <a href="/painel/cadastro">Preparar um rodeio</a></p>
        <Recebimento dados={dados.recebimento} aoMudar={() => { setRecado(""); atualizar(); }} aoAvisar={setRecado} />
        <Lacadores gestaoctg={dados.gestaoctg} aoMudar={() => { setRecado(""); atualizar(); }} aoAvisar={setRecado} /></>}</div></PainelNuvem>
  </TerminalProvider>;
}

function Pagina() {
  const [sessao, setSessao] = usarEntrada(ACESSO.papeis);
  if (sessao) return <Painel sessao={sessao} aoTrocarSessao={setSessao} aoSair={() => setSessao(null)} />;
  return <main className="terminal painel terminal-acesso"><h1>Meu CTG</h1><p className="desenvolvimento">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
    <p>Entrada do patrão, pela internet.</p><FormularioNuvem botao="Entrar" acesso={ACESSO} aoEntrar={(nova) => { setSessao(nova); return null; }} /></main>;
}
export default function PaginaCtg() { return <Suspense fallback={<main className="terminal painel"><p>Carregando…</p></main>}><Pagina /></Suspense>; }
