"use client";

import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { v7 } from "uuid";
import { ehRegistro, ErroHttp, origem, requisitar } from "../../../../lib/api";
import { montarDesconsideracao } from "../../../../lib/conferencia-jurado";
import type { EstadoJurado, ItemArquivo, ItemOutbox, Julgamento } from "../../../../lib/offline-db";

const RESULTADOS = { POSITIVA: "POSITIVA", NEGATIVA: "NEGATIVA", REPETICAO: "REPETIÇÃO", FALTA: "FALTA", WO: "W.O." } as const;
type Resultado = keyof typeof RESULTADOS;

/** Descreve a armada com os nomes do retrato disponível; sem ele, não inventa a equipe. */
export function descreverArmada(julgamento: Julgamento, retrato: EstadoJurado | null): string {
  const equipe = retrato?.fila.find((item) => item.inscricao_id === julgamento.inscricao_id), nome = equipe?.membros.find((membro) => membro.competidor_id === julgamento.competidor_id)?.nome;
  return `${equipe && nome ? `${equipe.codigo} · ${nome}` : "Equipe fora da ordem atual"} · armada ${julgamento.numero_tentativa} · ${RESULTADOS[julgamento.resultado_binario]} · ${new Date(julgamento.occurred_at).toLocaleTimeString("pt-BR")}`;
}
export function descreverBrete(retrato: EstadoJurado): string {
  const equipe = retrato.fila.find((item) => item.status === "NA_BRETE"), membro = equipe?.membros.find((item) => item.competidor_id === equipe.ponteiro?.competidor_id);
  return equipe?.ponteiro && membro ? `${equipe.codigo} · ${membro.nome} · armada ${equipe.ponteiro.numero_tentativa}` : "nenhuma equipe";
}

type PropsPainel = {
  parada: ItemOutbox | null; divergente: boolean; ausentes: ItemArquivo[] | null; retrato: EstadoJurado | null; noHub: EstadoJurado | null; ocupado: boolean;
  aoConferirHistorico: () => void; aoAdotarHistorico: () => void; aoTentar: (id: string) => void; aoChamarComissao: () => void;
};
/** Explica por que o terminal parou e oferece só saídas que preservam a armada original. */
export function PainelConferencia({ parada, divergente, ausentes, retrato, noHub, ocupado, aoConferirHistorico, aoAdotarHistorico, aoTentar, aoChamarComissao }: PropsPainel) {
  if (divergente) return <section className="jurado-conferencia" role="alert" aria-label="Conferência do histórico">
    <h2>O Hub não é o mesmo de antes</h2>
    <p>Ele não reconhece a última informação que este aparelho já tinha recebido. Isso acontece quando o Hub volta de uma cópia antiga ou é trocado. Os lançamentos ficam parados até a conferência; nada foi perdido neste aparelho.</p>
    {ausentes === null ? <button type="button" disabled={ocupado} onClick={aoConferirHistorico}>Conferir armadas com o Hub</button> : <>
      {ausentes.length ? <><p><strong>{ausentes.length} armada(s) confirmada(s) antes não estão neste Hub:</strong></p><ul>{ausentes.map((item) => <li key={item.client_mutation_id}>{descreverArmada(item.item.julgamento, noHub ?? retrato)}</li>)}</ul></> : <p>Todas as armadas confirmadas por este aparelho estão neste Hub.</p>}
      <p>Avise a comissão antes de continuar. O Hub confere cada armada de novo e recusa a que não couber na ordem atual.</p>
      <button type="button" disabled={ocupado} onClick={aoAdotarHistorico}>{ausentes.length ? `Reenviar ${ausentes.length} armada(s) a este Hub` : "Continuar com este Hub"}</button>
    </>}
  </section>;
  if (!parada) return null;
  const conflito = parada.estado === "CONFLITO";
  return <section className="jurado-conferencia" role="alert" aria-label="Conferência da armada">
    <h2>{conflito ? "Armada em conflito" : "Armada recusada pelo Hub"}</h2>
    <p><strong>{descreverArmada(parada.julgamento, retrato)}</strong>{parada.cancelamento && " · desfeita pelo jurado"}</p>
    <p>{conflito ? "Já existe outra decisão para esta tentativa. A comissão precisa revisar; as duas decisões continuam registradas." : `Motivo informado: ${parada.mensagem ?? "não informado"}`}</p>
    {noHub && <p>No Hub, na brete agora: {descreverBrete(noHub)}.</p>}
    {!conflito && <><p>Se o narrador já chamou a equipe certa, tente de novo com a mesma armada.</p><button type="button" disabled={ocupado} onClick={() => aoTentar(parada.client_mutation_id)}>Tentar novamente</button>{" "}</>}
    <button type="button" disabled={ocupado} onClick={aoChamarComissao}>{conflito ? "Revisar com a comissão" : "Não aproveitar, com a comissão"}</button>
  </section>;
}

type PropsDialogo = { canchaId: string; rodeio: string; fila: ItemOutbox[]; retrato: EstadoJurado | null; aoDecidir: () => void; aoFechar: () => void };
/** A decisão é da comissão: quem assina entra com o próprio PIN, só para este pedido, e a sessão do jurado não muda. */
export function DialogoComissao({ canchaId, rodeio, fila, retrato, aoDecidir, aoFechar }: PropsDialogo) {
  const dialogo = useRef<HTMLDialogElement>(null), pedido = useRef<{ assinatura: string; caminho: string; corpo: object } | null>(null);
  const [parada] = useState(fila[0]);
  const [marcadas, setMarcadas] = useState(() => new Set(fila.filter((item) => item.julgamento.volta_id === parada?.julgamento.volta_id && item.julgamento.inscricao_id === parada.julgamento.inscricao_id).map((item) => item.client_mutation_id)));
  const [pin, setPin] = useState(""), [motivo, setMotivo] = useState(""), [resultado, setResultado] = useState<Resultado | null>(null);
  const [erro, setErro] = useState(""), [enviando, setEnviando] = useState(false);
  useEffect(() => { const elemento = dialogo.current; if (elemento && !elemento.open) elemento.showModal(); return () => elemento?.close(); }, []);
  if (!parada) return null;
  const conflito = parada.estado === "CONFLITO";
  const incluidas = fila.filter((item) => item.client_mutation_id === parada.client_mutation_id || marcadas.has(item.client_mutation_id)).slice(0, 50);
  async function assinar(evento: FormEvent<HTMLFormElement>) {
    evento.preventDefault();
    if (enviando || !parada) return;
    const informado = pin; setPin(""); setErro(""); setEnviando(true);
    try {
      if (conflito && !parada.conflito_detalhes) throw new Error("Faltam os dados deste conflito. Preserve a fila e chame o suporte.");
      const hub = origem(process.env.NEXT_PUBLIC_HUB_API_URL, true), base = `/api/v1/canchas/${encodeURIComponent(canchaId)}`;
      const login = await requisitar("/api/v1/auth/login-pin", undefined, { rodeio_id: rodeio, pin: informado }, hub, AbortSignal.timeout(10_000));
      if (!ehRegistro(login) || typeof login.token !== "string" || !["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"].includes(String(login.papel))) throw new Error("Só o juiz chefe ou a direção campeira podem assinar esta decisão.");
      // Repetir a mesma decisão reaproveita o identificador: se a resposta anterior se perdeu, o Hub não decide duas vezes.
      const assinatura = JSON.stringify([informado, motivo.trim(), resultado, incluidas.map((item) => item.client_mutation_id)]);
      if (pedido.current?.assinatura !== assinatura) pedido.current = conflito && parada.conflito_detalhes
        ? { assinatura, caminho: `${base}/julgamentos/${parada.conflito_detalhes.julgamento_id}/revisar`, corpo: { client_mutation_id: v7(), pin: informado, motivo: motivo.trim(), resultado_binario: resultado, device_id: parada.julgamento.device_id } }
        : { assinatura, caminho: `${base}/armadas-recusadas/desconsiderar`, corpo: montarDesconsideracao(incluidas, informado, motivo) };
      await requisitar(pedido.current.caminho, login.token, pedido.current.corpo, hub, AbortSignal.timeout(15_000));
      aoDecidir();
    } catch (falha) {
      setErro(falha instanceof ErroHttp && falha.status === 429 ? "Muitas tentativas de PIN. Aguarde um minuto." : falha instanceof Error ? falha.message : "Não foi possível registrar a decisão.");
      setEnviando(false);
    }
  }
  return <dialog ref={dialogo} className="jurado-dialogo" aria-labelledby="titulo-comissao" onCancel={(evento) => { evento.preventDefault(); if (!enviando) aoFechar(); }}>
    <h2 id="titulo-comissao">{conflito ? "Revisão da comissão" : "Não aproveitar armada"}</h2>
    <p><strong>{descreverArmada(parada.julgamento, retrato)}</strong></p>
    <form onSubmit={assinar}>
      {conflito ? <fieldset><legend>Resultado que vale para esta tentativa</legend>{(Object.keys(RESULTADOS) as Resultado[]).map((valor) => <label key={valor} className="jurado-opcao"><input type="radio" name="resultado" required checked={resultado === valor} onChange={() => setResultado(valor)} />{RESULTADOS[valor]}</label>)}</fieldset>
        : <><p>As armadas marcadas não contam no resultado. O registro original fica guardado na auditoria com o nome de quem decidiu.</p>
          {fila.length > 1 && <fieldset><legend>Armadas incluídas na decisão</legend>{fila.map((item) => <label key={item.client_mutation_id} className="jurado-opcao"><input type="checkbox" disabled={item.client_mutation_id === parada.client_mutation_id} checked={item.client_mutation_id === parada.client_mutation_id || marcadas.has(item.client_mutation_id)}
            onChange={(evento) => { const novas = new Set(marcadas); if (evento.target.checked) novas.add(item.client_mutation_id); else novas.delete(item.client_mutation_id); setMarcadas(novas); }} />{descreverArmada(item.julgamento, retrato)}</label>)}</fieldset>}</>}
      <label>Motivo da decisão<input value={motivo} onChange={(evento) => setMotivo(evento.target.value)} minLength={10} maxLength={1000} required /></label>
      <label>PIN do juiz chefe ou da direção<input type="password" inputMode="numeric" autoComplete="off" pattern="[0-9]{6}" maxLength={6} value={pin} onChange={(evento) => setPin(evento.target.value.replace(/\D/g, ""))} required /></label>
      <button disabled={enviando || motivo.trim().length < 10}>{enviando ? "Registrando…" : "Assinar decisão"}</button>
    </form>
    {erro && <p className="jurado-erro" role="alert">{erro}</p>}
    <button type="button" disabled={enviando} onClick={aoFechar}>Voltar sem decidir</button>
  </dialog>;
}
