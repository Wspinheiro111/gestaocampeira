"use client";

import { useEffect, useRef, useState } from "react";
import { MOTIVOS } from "../../../lib/fila-narrador";
import type { ItemNarrador } from "../../../lib/fila-narrador";

export const nomesDaEquipe = (item: ItemNarrador) => item.membros.map((membro) => membro.nome).join(" / ");
export type Decisao = { acao: "pular" | "rechamar"; item: ItemNarrador };
type Propriedades = {
  acao: "pular" | "rechamar"; opcoes: readonly ItemNarrador[]; bloqueado: boolean;
  aoDecidir: (decisao: Decisao, motivo: string) => void; aoFechar: () => void;
};

/** Pular e rechamar pedem um motivo: o toque no motivo é a confirmação. */
export function DialogoFila({ acao, opcoes, bloqueado, aoDecidir, aoFechar }: Propriedades) {
  const dialogo = useRef<HTMLDialogElement>(null);
  const [escolhida, setEscolhida] = useState<string | null>(opcoes.length === 1 ? opcoes[0]?.inscricao_id ?? null : null);
  const [outro, setOutro] = useState(false);
  const [texto, setTexto] = useState("");
  useEffect(() => { const elemento = dialogo.current; if (elemento && !elemento.open) elemento.showModal(); return () => elemento?.close(); }, []);
  const item = opcoes.find((opcao) => opcao.inscricao_id === escolhida);
  const verbo = acao === "pular" ? "Pular" : "Rechamar";
  return <dialog ref={dialogo} className="narrador-dialogo" aria-labelledby="titulo-dialogo-fila" onCancel={(evento) => { evento.preventDefault(); aoFechar(); }}>
    {!item ? <>
      <h2 id="titulo-dialogo-fila">Qual equipe se apresentou?</h2>
      <ul className="narrador-puladas">{opcoes.map((opcao) => <li key={opcao.inscricao_id}>
        <button type="button" onClick={() => setEscolhida(opcao.inscricao_id)}><strong>{opcao.codigo}</strong> {nomesDaEquipe(opcao)}{opcao.pulo && <small>Pulada: {opcao.pulo.motivo}</small>}</button>
      </li>)}</ul>
      {!opcoes.length && <p>Nenhuma equipe está pulada agora.</p>}
    </> : <>
      <h2 id="titulo-dialogo-fila">{verbo} {item.codigo}</h2>
      <p className="narrador-dialogo-equipe">{nomesDaEquipe(item)}</p>
      <p>{acao === "pular" ? "Pular não é W.O. A equipe fica pendente e a volta só pode ser homologada depois que ela voltar e concluir." : "A equipe volta para a posição do sorteio, à frente de quem foi sorteado depois dela."}</p>
      <p id="ajuda-motivo"><strong>Toque no motivo para confirmar:</strong></p>
      <div className="narrador-motivos" role="group" aria-labelledby="ajuda-motivo">
        {MOTIVOS[acao].map((motivo) => <button key={motivo} type="button" disabled={bloqueado} onClick={() => aoDecidir({ acao, item }, motivo)}>{motivo}</button>)}
        {!outro && <button type="button" disabled={bloqueado} onClick={() => setOutro(true)}>Outro motivo…</button>}
      </div>
      {outro && <form onSubmit={(evento) => { evento.preventDefault(); if (texto.trim().length >= 3) aoDecidir({ acao, item }, texto); }}>
        <label>Descreva o motivo<input autoFocus value={texto} onChange={(evento) => setTexto(evento.target.value)} minLength={3} maxLength={300} required /></label>
        <button type="submit" disabled={bloqueado || texto.trim().length < 3}>{verbo} com este motivo</button>
      </form>}
    </>}
    <button type="button" className="narrador-cancelar" onClick={aoFechar}>Voltar sem alterar</button>
  </dialog>;
}
