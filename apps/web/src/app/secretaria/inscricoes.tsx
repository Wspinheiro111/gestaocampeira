"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { inscricaoEncontradaSchema } from "@gestao-campeira/contracts";
import type { InscricaoEncontrada } from "@gestao-campeira/contracts";
import { reais } from "../../lib/balcao-secretaria";
import { Comprovante } from "../comprovante";
import { usarTerminal } from "../terminal";
import { usarConsulta } from "../usar-consulta";

const encontradas = z.object({ inscricoes: z.array(inscricaoEncontradaSchema) });
const pagamentos: Record<InscricaoEncontrada["status_pagamento"], string> = { PENDENTE: "Pagamento pendente", PARCIAL: "Paga em parte", PAGO: "Paga", CANCELADO: "Cancelada", ESTORNADO: "Estornada", CONVERTIDO_CREDITO: "Virou crédito por chuva" };
const chamadas = new Map([["AGUARDANDO", "aguardando a vez"], ["NA_BRETE", "na brete"], ["CONCLUIDO", "já laçou"], ["PULADO", "pulada, aguarda a direção"]]);
const hora = (instante: string) => new Date(instante).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

/** Segunda via, recompra e a resposta para "a minha inscrição entrou?". Sem busca, mostra o que este operador recebeu por último. */
export function Inscricoes({ visivel, podeRecomprar, aoRecomprar }: { visivel: boolean; podeRecomprar: boolean; aoRecomprar: (inscricao: InscricaoEncontrada) => void }) {
  const { rodeio, consultar } = usarTerminal();
  const [texto, setTexto] = useState("");
  const campo = useRef<HTMLInputElement>(null);
  useEffect(() => { if (visivel) campo.current?.focus(); }, [visivel]);
  const digitado = texto.trim();
  const busca = !digitado || /\d/.test(digitado) || /\p{L}.*\p{L}.*\p{L}/u.test(digitado) ? digitado : null;
  const ler = useMemo(() => busca === null ? null : (sinal: AbortSignal) => consultar(`/api/v1/rodeios/${rodeio}/inscricoes/busca`, encontradas, sinal, busca ? { busca } : {}), [busca, consultar, rodeio]);
  const { dados, falha } = usarConsulta(`inscricoes:${busca ?? "?"}`, visivel ? ler : null, { intervaloMs: 10_000, atrasoMs: busca ? 250 : 0 });
  return <section aria-label="Inscrições">
    <div className="busca busca-larga"><label htmlFor="busca-inscricao">Código, CPF ou nome</label>
      <input id="busca-inscricao" ref={campo} value={texto} maxLength={120} autoComplete="off" spellCheck={false} aria-describedby="busca-inscricao-dica" onChange={(evento) => setTexto(evento.target.value)} />
      <p id="busca-inscricao-dica" className="dica">{busca === null ? "Digite pelo menos três letras do nome." : digitado ? "Vale o código (SEC-0012 ou só 12), o CPF completo ou parte do nome." : "Sem busca, aparecem as últimas inscrições recebidas por você."}</p></div>
    {falha && <p className="alerta" role="alert">{falha}{dados && " A lista abaixo pode estar desatualizada."}</p>}
    {dados && <p role="status" className="dica">{dados.inscricoes.length === 0 ? (digitado ? "Nenhuma inscrição encontrada." : "Você ainda não recebeu inscrições neste rodeio.") : `${dados.inscricoes.length} ${dados.inscricoes.length === 1 ? "inscrição" : "inscrições"}${dados.inscricoes.length === 20 ? ". Só as 20 mais recentes aparecem: refine a busca" : ""}`}</p>}
    <ul className="fichas">{dados?.inscricoes.map((inscricao) => <li key={inscricao.inscricao_id} className="ficha">
      <div className="ficha-texto"><h3><span>{inscricao.codigo_formacao}</span> {inscricao.integrantes.join(" e ")}</h3>
        <p>{inscricao.modalidade}{inscricao.categoria && `, ${inscricao.categoria}`}{inscricao.is_recompra && " · Recompra"} · {pagamentos[inscricao.status_pagamento]} ({reais(inscricao.valor_pago_centavos)}) · {hora(inscricao.criada_em)}</p>
        <p><strong>{inscricao.eliminada ? "Eliminada" : inscricao.fila ? `${inscricao.fila.numero_volta}ª volta, posição ${inscricao.fila.posicao}: ${chamadas.get(inscricao.fila.status) ?? inscricao.fila.status}` : inscricao.status_pagamento === "PAGO" ? "Fora da fila até o próximo sorteio" : "Fora da fila"}</strong></p></div>
      {inscricao.status_pagamento === "PAGO" && <Comprovante tipo="INSCRICAO" registroId={inscricao.inscricao_id} nome={inscricao.codigo_formacao} />}
      {inscricao.eliminada && <button type="button" disabled={!podeRecomprar} title={podeRecomprar ? undefined : "Termine ou descarte a inscrição aberta no modo turbo"} aria-label={`Vender recompra de ${inscricao.codigo_formacao}`} onClick={() => aoRecomprar(inscricao)}>Vender recompra</button>}
    </li>)}</ul>
    {!podeRecomprar && dados?.inscricoes.some(({ eliminada }) => eliminada) && <p className="dica">Para vender uma recompra, termine ou descarte a inscrição aberta no modo turbo.</p>}
  </section>;
}
