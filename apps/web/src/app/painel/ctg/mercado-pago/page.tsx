"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { v7 } from "uuid";
import { recebimentoSalvoSchema } from "@gestao-campeira/contracts";
import { ErroHttp, requisitar } from "../../../../lib/api";
import { voltaDoMercadoPago } from "../../../../lib/recebimento";
import { FormularioNuvem, usarEntrada } from "../../../acesso-nuvem";
import type { Sessao } from "../../../terminal";
import { ACESSO, Painel } from "../painel";

type Etapa = { tipo: "LIGANDO" } | { tipo: "LIGADA" } | { tipo: "RECUSADA" | "INCERTA"; mensagem: string };
/** O serviço espera o Mercado Pago por até quinze segundos em cada pergunta. */
const ESPERA_MS = 45_000;

/** Volta da página do Mercado Pago. O código do endereço vale uma vez e poucos minutos, e só para o patrão que começou a ligação. */
function Pagina() {
  const busca = useSearchParams(), [volta] = useState(() => voltaDoMercadoPago(busca)), [sessao, setSessao] = usarEntrada(ACESSO.papeis), [etapa, setEtapa] = useState<Etapa>({ tipo: "LIGANDO" }), pedido = useRef(v7()), enviado = useRef(false);
  // O código não fica no endereço nem no histórico do navegador.
  useEffect(() => { window.history.replaceState(null, "", window.location.pathname); }, []);
  const ligar = useCallback(async ({ token, base }: Sessao) => {
    if (!volta) return;
    setEtapa({ tipo: "LIGANDO" });
    try { recebimentoSalvoSchema.parse(await requisitar("/api/v1/entidade/recebimento/mercado-pago/concluir", token, { client_mutation_id: pedido.current, ...volta }, base, AbortSignal.timeout(ESPERA_MS))); setEtapa({ tipo: "LIGADA" }); }
    catch (falha) {
      const recusada = falha instanceof ErroHttp && falha.status < 500 && falha.status !== 408 && falha.status !== 429;
      setEtapa({ tipo: recusada ? "RECUSADA" : "INCERTA", mensagem: recusada ? falha.message : "Não sabemos se a conta foi ligada. Tentar de novo confere isso, sem ligar duas vezes." });
    }
  }, [volta]);
  useEffect(() => { if (sessao && !enviado.current) { enviado.current = true; void ligar(sessao); } }, [sessao, ligar]);
  useEffect(() => { if (etapa.tipo === "LIGADA") window.history.replaceState(null, "", "/painel/ctg"); }, [etapa]);
  if (sessao && etapa.tipo === "LIGADA") return <Painel sessao={sessao} recadoInicial="Conta do Mercado Pago ligada. Agora faça a cobrança de teste." aoTrocarSessao={setSessao} aoSair={() => setSessao(null)} />;
  return <main className="terminal painel terminal-acesso"><h1>Ligar o Mercado Pago</h1><p className="desenvolvimento">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
    {!volta ? <><p role="alert">O Mercado Pago não autorizou a ligação, e nada mudou na conta do CTG.</p><p><a href="/painel/ctg">Voltar ao Meu CTG</a></p></>
      : !sessao ? <><p>Falta um passo: entre de novo aqui para a conta do CTG ficar ligada. O pedido vale por poucos minutos.</p><FormularioNuvem botao="Entrar e ligar a conta" acesso={ACESSO} aoEntrar={(nova) => { setSessao(nova); return null; }} /></>
        : etapa.tipo === "RECUSADA" ? <><p className="alerta" role="alert">{etapa.mensagem}</p><p><a href="/painel/ctg">Voltar ao Meu CTG</a></p></>
          : etapa.tipo === "INCERTA" ? <><p className="alerta" role="alert">{etapa.mensagem}</p><div className="botoes"><button type="button" className="principal" onClick={() => void ligar(sessao)}>Tentar de novo</button></div></>
            : <p role="status">Ligando a conta do CTG…</p>}</main>;
}
export default function PaginaMercadoPago() { return <Suspense fallback={<main className="terminal painel"><p>Carregando…</p></main>}><Pagina /></Suspense>; }
