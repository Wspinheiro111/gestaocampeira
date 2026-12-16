"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { estadoJuradoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { BancoJurado, drenarFilaLocal, guardarRetrato, lerRetrato, listarFilaLocal } from "../../../../lib/offline-db";
import type { EstadoJurado, ItemOutbox } from "../../../../lib/offline-db";
import { ehRegistro, ErroHttp, origem, requisitar } from "../../../../lib/api";
import { prepararShellJurado } from "../../../../lib/shell-jurado";
import { apagarSessaoJurado, guardarSessaoJurado, lerSessaoJurado } from "../../../../lib/sessao-jurado";

function ConsultaJurado() {
  const { canchaId } = useParams<{ canchaId: string }>();
  const rodeio = useSearchParams().get("rodeio") ?? "";
  const [pin, setPin] = useState("");
  const [estado, setEstado] = useState<EstadoJurado | null>(null);
  const [erro, setErro] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const [filaLocal, setFilaLocal] = useState<ItemOutbox[] | null>(null);
  const [erroFila, setErroFila] = useState("");
  const [situacaoSync, setSituacaoSync] = useState("");
  const [situacaoTela, setSituacaoTela] = useState("");
  const [origemRetrato, setOrigemRetrato] = useState<"HUB" | "LOCAL">("HUB");
  const [expiraEm, setExpiraEm] = useState<number | null>(null);
  const sincronizando = useRef(false);
  const token = useRef<string | null>(null);
  const ativa = useRef(true);
  useEffect(() => {
    ativa.current = true;
    const sessao = lerSessaoJurado(canchaId, rodeio);
    if (sessao) {
      setOcupado(true);
      void (async () => {
        const banco = new BancoJurado();
        try {
          const guardado = await lerRetrato(banco, sessao.escopo);
          if (!guardado || guardado.precisa_reconciliar) throw new Error("O retrato local precisa ser atualizado pelo Hub.");
          if (ativa.current && lerSessaoJurado(canchaId, rodeio)) {
            token.current = sessao.token; setEstado(guardado.retrato); setOrigemRetrato("LOCAL"); setExpiraEm(sessao.expiraEm);
            await verificarFila(guardado.retrato, false);
          }
        } catch { if (ativa.current) setErro("Não foi possível recuperar o retrato local. Conecte ao Hub para entrar novamente."); }
        finally { banco.close(); if (ativa.current) setOcupado(false); }
      })();
    }
    return () => { ativa.current = false; token.current = null; };
  }, [canchaId, rodeio]);
  useEffect(() => {
    if (!expiraEm) return;
    const temporizador = setTimeout(() => {
      token.current = null; apagarSessaoJurado(canchaId, rodeio); setEstado(null); setFilaLocal(null); setExpiraEm(null);
      setErro("A sessão expirou. Conecte ao Hub e entre novamente; a fila permanece guardada.");
    }, Math.max(0, expiraEm - Date.now()));
    return () => clearTimeout(temporizador);
  }, [expiraEm, canchaId, rodeio]);

  async function ler(tokenAtual: string): Promise<EstadoJurado> {
    const hub = origem(process.env.NEXT_PUBLIC_HUB_API_URL, true);
    const resposta = await requisitar(`/api/v1/canchas/${encodeURIComponent(canchaId)}/estado-jurado`, tokenAtual, undefined, hub);
    const retrato = estadoJuradoSchema.parse(resposta);
    if (retrato.cancha_id !== canchaId || retrato.rodeio_id !== rodeio) throw new Error("O Hub respondeu com dados de outra cancha ou rodeio.");
    return retrato;
  }
  async function verificarFila(retrato: EstadoJurado, atualizarRetrato = true) {
    const banco = new BancoJurado();
    try {
      const escopo = { tenant_id: retrato.tenant_id, rodeio_id: retrato.rodeio_id, cancha_id: retrato.cancha_id, usuario_id: retrato.usuario_id };
      const itens = await listarFilaLocal(banco, escopo);
      if (atualizarRetrato && !itens.length && (await lerRetrato(banco, escopo))?.precisa_reconciliar) await guardarRetrato(banco, retrato);
      if (ativa.current) { setFilaLocal(itens); setErroFila(""); }
    } catch {
      if (ativa.current) { setFilaLocal(null); setErroFila("Não foi possível consultar a fila deste aparelho. Preserve os dados e solicite conferência."); }
    } finally { banco.close(); }
  }
  async function guardarConsultaLocal(retrato: EstadoJurado, credencial: string) {
    const banco = new BancoJurado();
    const escopo = { tenant_id: retrato.tenant_id, rodeio_id: retrato.rodeio_id, cancha_id: retrato.cancha_id, usuario_id: retrato.usuario_id };
    try {
      const itens = await listarFilaLocal(banco, escopo);
      if (!itens.length) await guardarRetrato(banco, retrato);
      else if (itens.some(item => item.usuario_id !== escopo.usuario_id) || !(await lerRetrato(banco, escopo))) return;
      if (guardarSessaoJurado(credencial, escopo)) setExpiraEm(lerSessaoJurado(canchaId, rodeio)?.expiraEm ?? null);
      else if (ativa.current) setSituacaoTela("Não foi possível guardar a sessão nesta aba. A consulta continua online.");
    } catch { if (ativa.current) setSituacaoTela("Não foi possível guardar a sessão e o retrato nesta aba. A consulta continua online."); }
    finally { banco.close(); }
  }
  async function prepararTela() {
    if (ocupado) return;
    setOcupado(true); setSituacaoTela("");
    try {
      await prepararShellJurado();
      if (ativa.current) setSituacaoTela("Tela básica guardada. A sessão deve ser iniciada no Hub antes da desconexão; lançamentos offline ainda não estão disponíveis.");
    } catch (falha) { if (ativa.current) setSituacaoTela(falha instanceof Error ? falha.message : "Não foi possível preparar a tela offline."); }
    finally { if (ativa.current) setOcupado(false); }
  }
  async function entrar(evento: FormEvent<HTMLFormElement>) {
    evento.preventDefault();
    if (ocupado) return;
    const pinInformado = pin; setPin("");
    apagarSessaoJurado(canchaId, rodeio); setExpiraEm(null);
    setErro(""); setSituacaoSync(""); setOcupado(true); token.current = null; setEstado(null);
    try {
      if (!uuidV7Schema.safeParse(canchaId).success || !uuidV7Schema.safeParse(rodeio).success) throw new Error("O endereço da cancha está incompleto. Peça outro link à organização.");
      const hub = origem(process.env.NEXT_PUBLIC_HUB_API_URL, true);
      const login = await requisitar("/api/v1/auth/login-pin", undefined, { rodeio_id: rodeio, pin: pinInformado }, hub);
      if (!ehRegistro(login) || typeof login.token !== "string" || !["JUIZ", "JUIZ_CHEFE"].includes(String(login.papel))) throw new Error("Este PIN não pertence a um jurado autorizado.");
      const retrato = await ler(login.token);
      if (ativa.current) { token.current = login.token; setEstado(retrato); setOrigemRetrato("HUB"); await verificarFila(retrato); await guardarConsultaLocal(retrato, login.token); }
    } catch (falha) {
      if (ativa.current) setErro(falha instanceof Error ? falha.message : "Não foi possível consultar a cancha.");
    } finally { if (ativa.current) { setPin(""); setOcupado(false); } }
  }
  async function atualizar() {
    if (!token.current || ocupado) return;
    setOcupado(true); setErro("");
    try { const retrato = await ler(token.current); if (ativa.current) { setEstado(retrato); setOrigemRetrato("HUB"); await verificarFila(retrato); await guardarConsultaLocal(retrato, token.current ?? ""); } }
    catch (falha) { if (ativa.current) {
      if (falha instanceof ErroHttp && (falha.status === 401 || falha.status === 403 || falha.status === 404)) {
        token.current = null; apagarSessaoJurado(canchaId, rodeio); setExpiraEm(null); setEstado(null); setFilaLocal(null);
        setErro(falha.status === 404 ? "A cancha não foi encontrada ou não está disponível para esta sessão. As armadas permanecem guardadas." : "A sessão foi recusada pelo Hub. Entre novamente; as armadas permanecem guardadas.");
      } else setErro(falha instanceof Error ? falha.message : "Não foi possível atualizar a cancha.");
    } }
    finally { if (ativa.current) setOcupado(false); }
  }
  async function sincronizar() {
    if (!estado || !token.current || ocupado || sincronizando.current) return;
    sincronizando.current = true; setOcupado(true); setSituacaoSync("");
    const banco = new BancoJurado();
    const credencial = token.current;
    let filaEsvaziada = false;
    const escopo = { tenant_id: estado.tenant_id, rodeio_id: estado.rodeio_id, cancha_id: estado.cancha_id, usuario_id: estado.usuario_id };
    try {
      const hub = origem(process.env.NEXT_PUBLIC_HUB_API_URL, true);
      const resultado = await drenarFilaLocal(banco, escopo, async item => {
        const caminho = item.cancelamento ? "julgamentos-desfeitos-offline" : "julgamentos";
        const resposta = await fetch(`${hub}/api/v1/canchas/${encodeURIComponent(canchaId)}/${caminho}`, {
          method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${credencial}` },
          body: JSON.stringify(item.cancelamento ? { julgamento: item.julgamento, cancelamento: item.cancelamento } : item.julgamento), credentials: "omit", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15000),
        });
        const corpo: unknown = await resposta.json().catch(() => null);
        return { status: resposta.status, corpo };
      });
      const mensagens = {
        VAZIA: "Fila enviada. Conferindo o estado da cancha no Hub…",
        OCUPADA: "Outra aba está sincronizando esta cancha. Aguarde e confira novamente.",
        AGUARDAR: "Aguardando conexão ou confirmação do Hub. As armadas permanecem guardadas.",
        AUTENTICACAO: "A sessão foi recusada. Entre novamente com o PIN do responsável pela fila.",
        OUTRO_USUARIO: "A fila pertence a outro usuário. Entre com o PIN do responsável.",
        BLOQUEADA: "O Hub recusou uma armada. A fila foi preservada para conferência.",
        CONFLITO: "O Hub registrou um conflito. A fila foi preservada para revisão.",
      } as const;
      if (ativa.current) setSituacaoSync(mensagens[resultado.estado]);
      if (resultado.estado === "AUTENTICACAO" && ativa.current) {
        token.current = null; apagarSessaoJurado(canchaId, rodeio); setExpiraEm(null); setEstado(null); setFilaLocal(null);
        setErro("A sessão foi recusada pelo Hub. Entre novamente; as armadas permanecem guardadas.");
      }
      if (resultado.estado === "VAZIA") {
        filaEsvaziada = true;
        const atualizado = await ler(credencial);
        if (atualizado.tenant_id !== escopo.tenant_id || atualizado.usuario_id !== escopo.usuario_id) throw new Error("A sessão não corresponde ao responsável pela fila.");
        await guardarRetrato(banco, atualizado);
        if (ativa.current) { setEstado(atualizado); setOrigemRetrato("HUB"); setSituacaoSync(`Sincronização confirmada. ${resultado.enviados} armada(s) enviada(s) e cancha atualizada.`); }
      }
    } catch (falha) {
      if (ativa.current) setSituacaoSync(filaEsvaziada ? "A fila foi esvaziada, mas não foi possível confirmar o retrato atualizado. Consulte o Hub novamente antes de novos lançamentos." : falha instanceof Error ? falha.message : "Não foi possível sincronizar. Preserve a fila para conferência.");
    } finally {
      banco.close();
      await verificarFila(estado);
      sincronizando.current = false;
      if (ativa.current) setOcupado(false);
    }
  }
  const equipe = estado?.fila.find((item) => item.status === "NA_BRETE");
  const membro = equipe?.membros.find((item) => item.competidor_id === equipe.ponteiro?.competidor_id);
  return <main className="jurado consulta-jurado">
    <h1>Cancha do jurado</h1>
    <p className="jurado-aviso">Consulta em desenvolvimento. Esta tela ainda não registra armadas. A autenticação inicial exige conexão com o Hub.</p>
    <button type="button" disabled={ocupado} onClick={() => void prepararTela()}>Guardar tela básica neste aparelho</button>
    {situacaoTela && <p role="status">{situacaoTela}</p>}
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
          <p>{origemRetrato === "HUB" ? "A ordem acima vem do Hub e pode não incluir estas armadas." : "A ordem acima é o retrato local e pode divergir do Hub."} Não limpe os dados do navegador.</p>
          {filaLocal.every(item => item.usuario_id === estado.usuario_id && item.estado === "PENDENTE") && <button type="button" disabled={ocupado} onClick={() => void sincronizar()}>{ocupado ? "Aguarde…" : "Sincronizar armadas"}</button>}
        </>}
        {situacaoSync && <p role="status">{situacaoSync}</p>}
      </section>
      <p>{origemRetrato === "LOCAL" ? "Retrato local recuperado nesta aba; pode estar desatualizado." : "Retrato recebido do Hub."} Atualizado em {new Date(estado.gerado_em).toLocaleString("pt-BR")}.</p>
      <button type="button" onClick={() => void atualizar()} disabled={ocupado}>{ocupado ? "Atualizando…" : "Atualizar cancha"}</button>{" "}
      <button type="button" onClick={() => { token.current = null; apagarSessaoJurado(canchaId, rodeio); setEstado(null); setFilaLocal(null); setErroFila(""); setSituacaoSync(""); setExpiraEm(null); setErro(""); }} disabled={ocupado}>Sair</button>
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
