"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { estadoJuradoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { BancoJurado, listarFilaLocal } from "../../../../lib/offline-db";
import type { EstadoJurado, ItemOutbox } from "../../../../lib/offline-db";
import { ehRegistro, origem, requisitar } from "../../../../lib/api";

function ConsultaJurado() {
  const { canchaId } = useParams<{ canchaId: string }>();
  const rodeio = useSearchParams().get("rodeio") ?? "";
  const [pin, setPin] = useState("");
  const [estado, setEstado] = useState<EstadoJurado | null>(null);
  const [erro, setErro] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const [filaLocal, setFilaLocal] = useState<ItemOutbox[] | null>(null);
  const [erroFila, setErroFila] = useState("");
  const token = useRef<string | null>(null);
  const ativa = useRef(true);
  useEffect(() => { ativa.current = true; return () => { ativa.current = false; token.current = null; }; }, []);

  async function ler(tokenAtual: string): Promise<EstadoJurado> {
    const hub = origem(process.env.NEXT_PUBLIC_HUB_API_URL, true);
    const resposta = await requisitar(`/api/v1/canchas/${encodeURIComponent(canchaId)}/estado-jurado`, tokenAtual, undefined, hub);
    const retrato = estadoJuradoSchema.parse(resposta);
    if (retrato.cancha_id !== canchaId || retrato.rodeio_id !== rodeio) throw new Error("O Hub respondeu com dados de outra cancha ou rodeio.");
    return retrato;
  }
  async function verificarFila(retrato: EstadoJurado) {
    const banco = new BancoJurado();
    try {
      const itens = await listarFilaLocal(banco, { tenant_id: retrato.tenant_id, rodeio_id: retrato.rodeio_id, cancha_id: retrato.cancha_id, usuario_id: retrato.usuario_id });
      if (ativa.current) { setFilaLocal(itens); setErroFila(""); }
    } catch {
      if (ativa.current) { setFilaLocal(null); setErroFila("Não foi possível consultar a fila deste aparelho. Preserve os dados e solicite conferência."); }
    } finally { banco.close(); }
  }
  async function entrar(evento: FormEvent<HTMLFormElement>) {
    evento.preventDefault();
    if (ocupado) return;
    const pinInformado = pin; setPin("");
    setErro(""); setOcupado(true); token.current = null; setEstado(null);
    try {
      if (!uuidV7Schema.safeParse(canchaId).success || !uuidV7Schema.safeParse(rodeio).success) throw new Error("O endereço da cancha está incompleto. Peça outro link à organização.");
      const hub = origem(process.env.NEXT_PUBLIC_HUB_API_URL, true);
      const login = await requisitar("/api/v1/auth/login-pin", undefined, { rodeio_id: rodeio, pin: pinInformado }, hub);
      if (!ehRegistro(login) || typeof login.token !== "string" || !["JUIZ", "JUIZ_CHEFE"].includes(String(login.papel))) throw new Error("Este PIN não pertence a um jurado autorizado.");
      const retrato = await ler(login.token);
      if (ativa.current) { token.current = login.token; setEstado(retrato); await verificarFila(retrato); }
    } catch (falha) {
      if (ativa.current) setErro(falha instanceof Error ? falha.message : "Não foi possível consultar a cancha.");
    } finally { if (ativa.current) { setPin(""); setOcupado(false); } }
  }
  async function atualizar() {
    if (!token.current || ocupado) return;
    setOcupado(true); setErro("");
    try { const retrato = await ler(token.current); if (ativa.current) { setEstado(retrato); await verificarFila(retrato); } }
    catch (falha) { if (ativa.current) setErro(falha instanceof Error ? falha.message : "Não foi possível atualizar a cancha."); }
    finally { if (ativa.current) setOcupado(false); }
  }
  const equipe = estado?.fila.find((item) => item.status === "NA_BRETE");
  const membro = equipe?.membros.find((item) => item.competidor_id === equipe.ponteiro?.competidor_id);
  return <main className="jurado consulta-jurado">
    <h1>Cancha do jurado</h1>
    <p className="jurado-aviso">Consulta em desenvolvimento. Esta tela ainda não registra armadas e exige conexão com o Hub.</p>
    {!estado ? <form onSubmit={entrar}><label>PIN do jurado<input type="password" inputMode="numeric" autoComplete="off" pattern="[0-9]{6}" maxLength={6} value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, ""))} required /></label><button disabled={ocupado}>{ocupado ? "Consultando…" : "Consultar cancha"}</button></form> : <>
      <section aria-live="polite" className="consulta-brete"><h2>Na brete</h2>
        {equipe && membro && equipe.ponteiro ? <><p className="consulta-nome">{membro.nome}</p><p>Equipe {equipe.codigo} · Laçador {equipe.ponteiro.ordem_membro} de {equipe.membros.length} · Armada {equipe.ponteiro.numero_tentativa}</p></> : <p>Não há equipe na brete.</p>}
        {estado.volta && <p>{estado.volta.modalidade_nome} · Volta {estado.volta.numero}</p>}
      </section>
      <section><h2>Ordem da cancha</h2><ol>{estado.fila.map((item) => <li key={item.inscricao_id}><strong>{item.codigo}</strong> — {item.membros.map((pessoa) => pessoa.nome).join(" / ")} ({item.status === "NA_BRETE" ? "na brete" : item.status === "AGUARDANDO" ? "aguardando" : item.status === "CONCLUIDO" ? "concluída" : "pulada"}){item.conflitos_pendentes > 0 && ` · ${item.conflitos_pendentes} conflito(s) para revisão`}</li>)}</ol></section>
      <section className="consulta-brete" aria-live="polite"><h2>Fila deste aparelho</h2>
        {erroFila ? <p role="alert">{erroFila}</p> : filaLocal === null ? <p>Consultando a fila local…</p> : filaLocal.length === 0 ? <p>Não há armadas pendentes nesta cancha.</p> : <>
          <p>{filaLocal.length} armada(s) preservada(s) neste aparelho.</p>
          {filaLocal.some(item => item.usuario_id !== estado.usuario_id) ? <p>A fila pertence a outro usuário. Somente o responsável poderá sincronizá-la.</p> : <p>{filaLocal.some(item => item.estado === "CONFLITO") ? "Há conflito registrado que precisa de revisão." : filaLocal.some(item => item.estado === "BLOQUEADO") ? "Há armada recusada pelo Hub que precisa de conferência." : "As armadas aguardam sincronização."}</p>}
          <p>A ordem acima vem do Hub e pode não incluir estas armadas. Esta consulta ainda não envia a fila. Não limpe os dados do navegador.</p>
        </>}
      </section>
      <p>Estado recebido em {new Date(estado.gerado_em).toLocaleString("pt-BR")}.</p>
      <button type="button" onClick={() => void atualizar()} disabled={ocupado}>{ocupado ? "Atualizando…" : "Atualizar cancha"}</button>{" "}
      <button type="button" onClick={() => { token.current = null; setEstado(null); setFilaLocal(null); setErroFila(""); setErro(""); }} disabled={ocupado}>Sair</button>
    </>}
    {erro && <p className="jurado-erro" role="alert">{erro}</p>}
  </main>;
}
function ConsultaPorEscopo() {
  const { canchaId } = useParams<{ canchaId: string }>();
  const rodeio = useSearchParams().get("rodeio") ?? "";
  return <ConsultaJurado key={`${canchaId}:${rodeio}`} />;
}
export default function OperacaoJurado() { return <Suspense fallback={<main className="jurado">Carregando…</main>}><ConsultaPorEscopo /></Suspense>; }
