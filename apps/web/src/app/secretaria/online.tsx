"use client";

import { useState } from "react";
import { z } from "zod";
import { metodoBalcaoSchema, statusPagamentoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { MetodoBalcao, PendenciaOnline } from "@gestao-campeira/contracts";
import { METODOS, identificar, reais } from "../../lib/balcao-secretaria";
import { Comprovante } from "../comprovante";
import { usarTerminal } from "../terminal";
import type { Consulta } from "../usar-consulta";

const decididaSchema = z.object({ inscricao_id: uuidV7Schema, codigo_formacao: z.string(), status_pagamento: statusPagamentoSchema, posicao: z.number().int().positive().nullable() });
type Decisao = { acao: "INCLUIR"; aceitar_descanso_reduzido?: true } | { acao: "COMPLETAR"; sessao_caixa_id: string; metodo: MetodoBalcao; valor_previsto_centavos: number; aceitar_descanso_reduzido?: true } | { acao: "DEVOLVER"; motivo: string };
const DESCRICAO = { INCLUIR: "inclusão", COMPLETAR: "recebimento da diferença", DEVOLVER: "devolução" } as const;
type Decidida = { inscricao_id: string; codigo: string; incluida: boolean; texto: string };

function Pendencia({ pendencia, turno, aoDecidir }: { pendencia: PendenciaOnline; turno: string | null; aoDecidir: (decidida: Decidida) => void }) {
  const { rodeio, dispositivo, ocupado, conectado, enviar } = usarTerminal();
  const [aceitou, setAceitou] = useState(false);
  const [devolvendo, setDevolvendo] = useState(false), [recebendo, setRecebendo] = useState(false), [metodo, setMetodo] = useState<MetodoBalcao>("DINHEIRO");
  const [motivo, setMotivo] = useState("");
  const [recusa, setRecusa] = useState("");
  const { inscricao_id, transacao_id, codigo_formacao: codigo, encaixe, acoes, outras_inscricoes: outras, falta_centavos: falta, partes } = pendencia, parado = ocupado || !conectado;
  function decidir(decisao: Decisao) {
    setRecusa("");
    enviar({ caminho: `/api/v1/rodeios/${rodeio}/inscricoes/${inscricao_id}/decisao-online`, descricao: `${DESCRICAO[decisao.acao]} de ${codigo}`, corpo: { ...identificar(dispositivo), transacao_id, ...decisao }, resposta: decididaSchema }, (resposta) => {
      if (resposta.tipo === "RECUSADO") { setRecusa(resposta.mensagem); return; }
      const { posicao } = resposta.dados;
      aoDecidir({ inscricao_id, codigo, incluida: decisao.acao !== "DEVOLVER", texto: decisao.acao === "DEVOLVER" ? "marcada para devolução. O dinheiro volta pelo painel do provedor de pagamento." : posicao === null ? "incluída. A posição sai no sorteio." : `incluída na posição ${posicao}.` });
    });
  }
  const reduzido = encaixe?.descanso_reduzido === true;
  return <li className="ficha ficha-alta"><div className="ficha-texto"><h3><span>{codigo}</span> {pendencia.integrantes.join(" e ")}</h3>
      <p>{pendencia.modalidade}{pendencia.categoria && `, ${pendencia.categoria}`} · {reais(pendencia.valor_pago_centavos)} no {pendencia.metodo === "PIX" ? "Pix" : "cartão"}</p>
      <p>{pendencia.situacao === "ESTORNO" ? "O pagamento foi estornado com a equipe na prova." : pendencia.situacao === "PAGAMENTO_EM_PARTE" ? `Pagou ${partes.pagas} de ${partes.total} partes antes de o rodeio começar. Falta receber ${reais(falta)}.` : "O pagamento chegou depois de o rodeio começar."}{encaixe && ` Se entrar agora, fica na ${encaixe.numero_volta}ª volta, posição ${encaixe.posicao}.`}</p>
      {outras.length > 0 && <p className="alerta">Esta equipe já tem inscrição paga na mesma modalidade: {outras.join(", ")}. Pode ser pagamento em dobro. Confirme com ela antes de incluir.</p>}
      {pendencia.impedimento && <p className="alerta">{pendencia.impedimento}</p>}
      {recusa && <p className="alerta" role="alert">{recusa}</p>}
      {(acoes.includes("INCLUIR") || acoes.includes("COMPLETAR")) && reduzido && <label className="marcar"><input type="checkbox" checked={aceitou} disabled={ocupado} onChange={(evento) => setAceitou(evento.target.checked)} />Não há posição com o descanso configurado. Encaixar mesmo assim; a decisão fica registrada em seu nome.</label>}
      {recebendo && <form className="devolver" onSubmit={(evento) => { evento.preventDefault(); if (!parado && turno && !(reduzido && !aceitou)) decidir({ acao: "COMPLETAR", sessao_caixa_id: turno, metodo, valor_previsto_centavos: falta, ...(reduzido ? { aceitar_descanso_reduzido: true } : {}) }); }}>
        <label>Como a equipe pagou {reais(falta)}<select autoFocus value={metodo} disabled={ocupado} onChange={(evento) => setMetodo(metodoBalcaoSchema.parse(evento.target.value))}>{METODOS.map(({ metodo: valor, rotulo }) => <option key={valor} value={valor}>{rotulo}</option>)}</select></label>
        <p className="dica">Receba antes de confirmar. Peça à equipe para não pagar mais nenhum código do portal: o que entrar depois disso é pagamento a mais e terá de ser devolvido.</p>
        <div className="botoes"><button className="principal" disabled={parado || !turno || (reduzido && !aceitou)}>Recebi e quero incluir</button><button type="button" className="link" onClick={() => setRecebendo(false)}>Voltar</button></div></form>}
      {acoes.includes("COMPLETAR") && !turno && <p className="dica">Para receber a diferença, abra o turno de caixa primeiro.</p>}
      {devolvendo && <form className="devolver" onSubmit={(evento) => { evento.preventDefault(); if (!parado && motivo.trim().length >= 10) decidir({ acao: "DEVOLVER", motivo: motivo.trim() }); }}>
        <label>Motivo da devolução<input autoFocus value={motivo} maxLength={1000} disabled={ocupado} autoComplete="off" onChange={(evento) => setMotivo(evento.target.value)} /></label>
        <p className="dica">Pelo menos 10 letras. A equipe não entra na prova. Quem devolve o dinheiro é a organização, no painel do provedor de pagamento.</p>
        <div className="botoes"><button disabled={parado || motivo.trim().length < 10}>Confirmar devolução</button><button type="button" className="link" onClick={() => setDevolvendo(false)}>Voltar</button></div></form>}
      {!acoes.includes("INCLUIR") && !acoes.includes("COMPLETAR") && !acoes.includes("DEVOLVER") && <p className="dica">Quem decide se a equipe fica ou sai é a direção campeira.</p>}</div>
    {!devolvendo && !recebendo && <div className="botoes">{acoes.includes("COMPLETAR") && <button type="button" className="principal" disabled={parado || !turno} aria-label={`Receber a diferença de ${codigo}`} onClick={() => setRecebendo(true)}>Receber {reais(falta)} e incluir…</button>}{acoes.includes("INCLUIR") && <button type="button" className="principal" disabled={parado || (reduzido && !aceitou)} aria-label={`Incluir ${codigo} na prova`} onClick={() => decidir({ acao: "INCLUIR", ...(reduzido ? { aceitar_descanso_reduzido: true } : {}) })}>Incluir na prova</button>}
      {acoes.includes("DEVOLVER") && <button type="button" disabled={parado} aria-label={`Devolver o pagamento de ${codigo}`} onClick={() => setDevolvendo(true)}>Devolver…</button>}</div>}
  </li>;
}

/** Dinheiro que chegou pela internet com a prova correndo. O sistema não inclui nem devolve sozinho: cada caso é uma decisão de quem está no balcão. */
export function Online({ pendentes, turno }: { pendentes: Consulta<{ pendentes: PendenciaOnline[] }>; turno: string | null }) {
  const [decididas, setDecididas] = useState<Decidida[]>([]);
  const { dados, falha, atualizar } = pendentes;
  return <section aria-label="Pagamentos online">
    <p>Pagamentos feitos pelo portal que chegaram com o rodeio em andamento, ou que ficaram pela metade. A equipe só entra na prova se você incluir.</p>
    {falha && <p className="alerta" role="alert">{falha}{dados && " A lista abaixo pode estar desatualizada."}</p>}
    {decididas.length > 0 && <ul className="fichas">{decididas.map(({ inscricao_id, codigo, incluida, texto }) => <li key={inscricao_id} className="ficha decidida"><p role="status" className="ficha-texto"><strong>{codigo}</strong> {texto}</p>{incluida && <Comprovante tipo="INSCRICAO" registroId={inscricao_id} nome={codigo} />}</li>)}</ul>}
    {dados?.pendentes.length === 0 && <p role="status" className="dica">Nenhum pagamento aguarda decisão.</p>}
    <ul className="fichas">{dados?.pendentes.map((pendencia) => <Pendencia key={pendencia.transacao_id} pendencia={pendencia} turno={turno} aoDecidir={(decidida) => { setDecididas((atuais) => [decidida, ...atuais].slice(0, 5)); atualizar(); }} />)}</ul>
  </section>;
}
