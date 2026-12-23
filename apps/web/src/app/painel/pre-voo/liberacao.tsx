"use client";

import { useRef, useState } from "react";
import type { FormEvent } from "react";
import { v7 } from "uuid";
import { ehRegistro, requisitar } from "../../../lib/api";

type Props = { rodeio: string; situacao: string; token: string; aprovado: boolean | null; completo: boolean; comTestes: boolean; aoMudar: (mensagem: string) => void };

/** Liberar e iniciar são decisões separadas: a primeira aceita os testes, a segunda põe o rodeio em andamento. */
export function Liberacao({ rodeio, situacao, token, aprovado, completo, comTestes, aoMudar }: Props) {
  const [conferiu, setConferiu] = useState(false); const [motivo, setMotivo] = useState("");
  const [ocupado, setOcupado] = useState(false); const [erro, setErro] = useState("");
  const emAndamento = useRef(false);
  // O identificador só é trocado depois de uma resposta: repetir após uma queda de rede recupera o mesmo recibo.
  const pedidos = useRef(new Map<string, string>());
  const emPreparacao = situacao === "RASCUNHO" || situacao === "INSCRICOES_ABERTAS";
  async function enviar(acao: string, corpo: object, conferir: (resposta: Record<string, unknown>) => boolean, mensagem: string) {
    if (emAndamento.current) return;
    const chave = JSON.stringify([acao, corpo]), id = pedidos.current.get(chave) ?? v7();
    pedidos.current.set(chave, id); emAndamento.current = true; setErro(""); setOcupado(true);
    try {
      const resposta = await requisitar(`/api/v1/rodeios/${encodeURIComponent(rodeio)}/${acao}`, token, { client_mutation_id: id, ...corpo });
      if (!ehRegistro(resposta) || !conferir(resposta)) throw new Error("A resposta não confirmou a mudança. Atualize o checklist antes de repetir.");
      pedidos.current.delete(chave); setConferiu(false); setMotivo(""); aoMudar(mensagem);
    } catch (e) { setErro(e instanceof Error ? e.message : "Não foi possível concluir. Tente novamente."); }
    finally { emAndamento.current = false; setOcupado(false); }
  }
  const liberar = () => enviar("preflight", {}, (r) => r.rodeio_id === rodeio && r.aprovado === true, "Rodeio liberado para operação. Falta iniciar a operação quando a organização decidir.");
  const iniciar = () => enviar("iniciar-operacao", {}, (r) => r.status === "EM_ANDAMENTO", "Operação iniciada. Falta carregar o rodeio no computador do parque.");
  const reabrir = (evento: FormEvent<HTMLFormElement>) => {
    evento.preventDefault();
    void enviar("preflight/reabrir", { motivo: motivo.trim() }, (r) => r.rodeio_id === rodeio && r.aprovado === false, "Pré-voo reaberto. Repita os seis testes com os equipamentos que serão usados.");
  };
  const titulo = situacao === "EM_ANDAMENTO" ? "Rodeio em andamento" : aprovado === null ? "Aguardando consulta do pré-voo" : aprovado ? "Rodeio liberado para operação" : "Pré-voo ainda não aprovado";
  const explicacao = !emPreparacao ? "O pré-voo deste rodeio está encerrado." : aprovado
    ? situacao === "INSCRICOES_ABERTAS" ? "Iniciar a operação coloca o rodeio em andamento. Depois disso o pré-voo não pode mais ser reaberto." : "Abra as inscrições do rodeio antes de iniciar a operação."
    : completo ? "Os seis itens estão registrados. A liberação é uma decisão do patrão ou do diretor campeiro." : "A liberação depende da conferência dos seis itens e da aprovação responsável.";
  return <section className="rodape" aria-label="Liberação do rodeio"><div className="rodape-texto"><h2>{titulo}</h2><p>{explicacao}</p>{situacao === "EM_ANDAMENTO" && <p>Quem comanda agora é o computador do parque, depois que o rodeio for carregado nele. <a href={`/painel/cadastro?rodeio=${encodeURIComponent(rodeio)}&area=computador`}>Ver o comando e se ele já assumiu</a></p>}
    {emPreparacao && (aprovado ? situacao === "INSCRICOES_ABERTAS" : completo) && <label className="conferencia"><input type="checkbox" checked={conferiu} disabled={ocupado} onChange={(e) => setConferiu(e.target.checked)} />
      {aprovado ? "Confirmo o início da operação deste rodeio." : "Conferi os seis itens no local, com os equipamentos que serão usados."}</label>}
    {emPreparacao && comTestes && <details><summary>Trocou o Hub, a impressora ou o tablet?</summary><form onSubmit={reabrir} className="confirmar"><label>Motivo da reabertura<input value={motivo} onChange={(e) => setMotivo(e.target.value)} minLength={10} maxLength={1000} required /></label><button className="secundario" disabled={ocupado || motivo.trim().length < 10}>Reabrir pré-voo</button></form>
      <p>Reabrir zera os seis itens e guarda o registro anterior na auditoria.</p></details>}
    {erro && <p className="erro" role="alert">{erro}</p>}</div>
    {emPreparacao && (aprovado
      ? <button className="liberar" type="button" disabled={!conferiu || ocupado || situacao !== "INSCRICOES_ABERTAS"} onClick={() => void iniciar()}>Iniciar operação</button>
      : <button className="liberar" type="button" disabled={!completo || !conferiu || ocupado} onClick={() => void liberar()}>Liberar rodeio para operação</button>)}
  </section>;
}
