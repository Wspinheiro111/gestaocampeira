"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { z } from "zod";
import { turnoCaixaSchema, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { Balcao } from "@gestao-campeira/contracts";
import { centavosDe, identificar, reais } from "../../lib/balcao-secretaria";
import { Comprovante } from "../comprovante";
import { usarTerminal } from "../terminal";
import { usarConsulta } from "../usar-consulta";

const abertoSchema = z.object({ sessao_id: uuidV7Schema }), fechadoSchema = z.object({ sessao_id: uuidV7Schema, fechado_em: utcTimestampSchema });
const formas = [["DINHEIRO", "Dinheiro"], ["PIX", "Pix"], ["CARTAO_CREDITO", "Cartão de crédito"], ["CARTAO_DEBITO", "Cartão de débito"], ["CREDITO", "Crédito por chuva"]] as const;
const quando = (instante: string) => new Date(instante).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

/** O esperado só aparece depois da contagem gravada: quem vê o número antes tende a contar até chegar nele. */
function Conferencia({ sessaoId }: { sessaoId: string }) {
  const { consultar } = usarTerminal();
  const ler = useMemo(() => (sinal: AbortSignal) => consultar(`/api/v1/financeiro/caixa/${sessaoId}`, turnoCaixaSchema, sinal), [consultar, sessaoId]);
  const { dados, falha, atualizar } = usarConsulta(`turno:${sessaoId}`, ler, { intervaloMs: 3_600_000 });
  if (!dados) return <p className="alerta" role="alert">{falha ? <>O caixa foi fechado, mas a conferência não carregou. {falha} <button type="button" onClick={atualizar}>Tentar de novo</button></> : "Carregando a conferência…"}</p>;
  const diferenca = dados.diferenca_centavos ?? 0;
  return <section className="turno" aria-label="Conferência do caixa"><h3>Caixa fechado{dados.fechado_em && ` em ${quando(dados.fechado_em)}`}</h3>
    <p role="status" className={diferenca === 0 ? "confere" : "alerta"}>{diferenca === 0 ? "A gaveta confere com o sistema." : diferenca > 0 ? `Sobram ${reais(diferenca)} na gaveta.` : `Faltam ${reais(-diferenca)} na gaveta.`}</p>
    <table><tbody><tr><th scope="row">Troco inicial</th><td>{reais(dados.saldo_inicial_centavos)}</td></tr>{formas.map(([forma, rotulo]) => <tr key={forma}><th scope="row">{rotulo}</th><td>{reais(dados.totais_centavos[forma])}</td></tr>)}
      <tr><th scope="row">Dinheiro esperado na gaveta</th><td>{reais(dados.esperado_centavos)}</td></tr><tr><th scope="row">Dinheiro contado</th><td>{reais(dados.declarado_centavos ?? 0)}</td></tr></tbody></table>
    <Comprovante tipo="TURNO_CAIXA" registroId={sessaoId} nome="turno de caixa" /></section>;
}

export function Caixa({ balcao, visivel, aoMudar, aoAbrir }: { balcao: Balcao; visivel: boolean; aoMudar: () => void; aoAbrir: () => void }) {
  const { rodeio, dispositivo, ocupado, conectado, enviar } = usarTerminal();
  const [valor, setValor] = useState("");
  const [conferindo, setConferindo] = useState(false);
  const [recusa, setRecusa] = useState("");
  const [encerrado, setEncerrado] = useState<string | null>(null);
  const campo = useRef<HTMLInputElement>(null), confirmar = useRef<HTMLButtonElement>(null);
  const { turno } = balcao, centavos = centavosDe(valor), parado = ocupado || !conectado, turnoId = turno?.sessao_id;
  useEffect(() => { setValor(""); setConferindo(false); setRecusa(""); }, [turnoId]);
  useEffect(() => { if (visivel) (conferindo ? confirmar.current : campo.current)?.focus(); }, [visivel, conferindo, turnoId]);

  function aoResponder(mensagem: string | null, depois: () => void) { if (mensagem) { setRecusa(mensagem); setConferindo(false); } else depois(); aoMudar(); }
  function prosseguir(evento: FormEvent) {
    evento.preventDefault();
    if (parado) return;
    setRecusa("");
    if (centavos === null) { setRecusa("Digite o valor em reais, como 150 ou 150,50."); return; }
    if (turno) { setConferindo(true); return; }
    enviar({ caminho: "/api/v1/financeiro/caixa/abrir", descricao: "abertura do caixa", corpo: { ...identificar(dispositivo), rodeio_id: rodeio, saldo_inicial_centavos: centavos }, resposta: abertoSchema },
      (resposta) => aoResponder(resposta.tipo === "RECUSADO" ? resposta.mensagem : null, () => { setEncerrado(null); aoAbrir(); }));
  }
  function fechar() {
    if (parado || !turno || centavos === null) return;
    enviar({ caminho: `/api/v1/financeiro/caixa/${turno.sessao_id}/fechar`, descricao: "fechamento do caixa", corpo: { ...identificar(dispositivo), saldo_declarado_centavos: centavos }, resposta: fechadoSchema },
      (resposta) => aoResponder(resposta.tipo === "RECUSADO" ? resposta.mensagem : null, () => { setEncerrado(turno.sessao_id); }));
  }
  return <section aria-label="Caixa" className="caixa">
    {turno && turno.sessao_id !== encerrado ? <><h2>Seu caixa está aberto</h2><p>Aberto em {quando(turno.aberto_em)}, com {reais(turno.saldo_inicial_centavos)} de troco.</p></> : <h2>Seu caixa está fechado</h2>}
    {turno?.sessao_id !== encerrado || !turno ? <form onSubmit={prosseguir}>
      <label>{turno ? "Dinheiro contado na gaveta, com o troco" : "Dinheiro na gaveta para troco"}<input ref={campo} value={valor} inputMode="decimal" autoComplete="off" placeholder="0,00" disabled={ocupado || conferindo} onChange={(evento) => { setValor(evento.target.value); setRecusa(""); }} /></label>
      <p className="dica">{turno ? "Conte só o dinheiro em espécie. O sistema mostra o valor esperado depois de gravar a contagem." : "Sem troco, digite 0. O valor entra na conferência do fechamento."}</p>
      {recusa && <p className="alerta" role="alert">{recusa}</p>}
      {conferindo && centavos !== null ? <div className="botoes" role="group" aria-label="Confirmar o fechamento"><p>Você contou <strong>{reais(centavos)}</strong>. Depois de fechar, a contagem não muda.</p>
        <button ref={confirmar} type="button" className="principal" disabled={parado} onClick={fechar}>Fechar com {reais(centavos)}</button><button type="button" disabled={ocupado} onClick={() => setConferindo(false)}>Contar de novo</button></div>
        : <button className="principal" disabled={parado}>{turno ? "Fechar caixa" : "Abrir caixa"}</button>}
    </form> : <p role="status">Atualizando…</p>}
    {encerrado && <Conferencia sessaoId={encerrado} />}
  </section>;
}
