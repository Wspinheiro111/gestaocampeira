"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { estadoJuradoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { BancoJurado, desfazerArmadaLocal, drenarFilaLocal, guardarRetrato, lerRetrato, listarFilaLocal, registrarArmadaLocal } from "../../../../lib/offline-db";
import type { EstadoJurado, ItemOutbox } from "../../../../lib/offline-db";
import { ehRegistro, ErroHttp, origem, requisitar } from "../../../../lib/api";
import { prepararShellJurado } from "../../../../lib/shell-jurado";
import { criarSinaisJurado } from "../../../../lib/audio-haptics";
import { apagarSessaoJurado, guardarSessaoJurado, lerSessaoJurado } from "../../../../lib/sessao-jurado";

type Decisao = "POSITIVA" | "NEGATIVA" | "REPETICAO" | "FALTA" | "WO";

function ConsultaJurado() {
  const { canchaId } = useParams<{ canchaId: string }>();
  const rodeio = useSearchParams().get("rodeio") ?? "";
  const [pin, setPin] = useState("");
  const [estado, setEstado] = useState<EstadoJurado | null>(null);
  const [erro, setErro] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const [enviando, setEnviando] = useState(false);
  const [filaLocal, setFilaLocal] = useState<ItemOutbox[] | null>(null);
  const [erroFila, setErroFila] = useState("");
  const [situacaoSync, setSituacaoSync] = useState("");
  const [situacaoTela, setSituacaoTela] = useState("");
  const [origemRetrato, setOrigemRetrato] = useState<"HUB" | "LOCAL">("HUB");
  const [expiraEm, setExpiraEm] = useState<number | null>(null);
  const [modoOperacao, setModoOperacao] = useState(false);
  const [ultimaArmada, setUltimaArmada] = useState<{ id: string; ate: number } | null>(null);
  const [avisoArmada, setAvisoArmada] = useState("");
  const gravando = useRef(false);
  const geracao = useRef(0);
  const leituraFila = useRef(0);
  const liberarOperador = useRef<(() => void) | null>(null);
  const sinais = useRef<ReturnType<typeof criarSinaisJurado> | null>(null);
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
    return () => { ativa.current = false; geracao.current++; token.current = null; soltarOperador(); void sinais.current?.encerrar(); sinais.current = null; };
  }, [canchaId, rodeio]);
  useEffect(() => {
    if (!expiraEm) return;
    const temporizador = setTimeout(() => {
      geracao.current++; token.current = null; soltarOperador(); apagarSessaoJurado(canchaId, rodeio); setEstado(null); setFilaLocal(null); setExpiraEm(null); setModoOperacao(false); setUltimaArmada(null);
      setErro("A sessão expirou. Conecte ao Hub e entre novamente; a fila permanece guardada.");
    }, Math.max(0, expiraEm - Date.now()));
    return () => clearTimeout(temporizador);
  }, [expiraEm, canchaId, rodeio]);
  useEffect(() => {
    if (!ultimaArmada) return;
    const id = ultimaArmada.id;
    const temporizador = setTimeout(() => setUltimaArmada(atual => atual?.id === id ? null : atual), Math.max(0, ultimaArmada.ate - Date.now()));
    return () => clearTimeout(temporizador);
  }, [ultimaArmada]);

  async function ler(tokenAtual: string): Promise<EstadoJurado> {
    const hub = origem(process.env.NEXT_PUBLIC_HUB_API_URL, true);
    const resposta = await requisitar(`/api/v1/canchas/${encodeURIComponent(canchaId)}/estado-jurado`, tokenAtual, undefined, hub);
    const retrato = estadoJuradoSchema.parse(resposta);
    if (retrato.cancha_id !== canchaId || retrato.rodeio_id !== rodeio) throw new Error("O Hub respondeu com dados de outra cancha ou rodeio.");
    return retrato;
  }
  async function verificarFila(retrato: EstadoJurado, atualizarRetrato = true) {
    const leitura = ++leituraFila.current, geracaoAtual = geracao.current;
    const banco = new BancoJurado();
    try {
      const escopo = { tenant_id: retrato.tenant_id, rodeio_id: retrato.rodeio_id, cancha_id: retrato.cancha_id, usuario_id: retrato.usuario_id };
      const itens = await listarFilaLocal(banco, escopo);
      if (atualizarRetrato && !itens.length && (await lerRetrato(banco, escopo))?.precisa_reconciliar) await guardarRetrato(banco, retrato);
      if (ativa.current && leitura === leituraFila.current && geracaoAtual === geracao.current) {
        setFilaLocal(itens); setErroFila("");
        const ultima = itens.at(-1);
        setUltimaArmada(ultima && ultima.usuario_id === escopo.usuario_id && ultima.estado === "PENDENTE" && !ultima.cancelamento && ultima.primeiro_envio_iniciado_em === null && ultima.pode_desfazer_ate && ultima.pode_desfazer_ate > Date.now() ? { id: ultima.client_mutation_id, ate: ultima.pode_desfazer_ate } : null);
      }
    } catch {
      if (ativa.current && leitura === leituraFila.current && geracaoAtual === geracao.current) { setFilaLocal(null); setErroFila("Não foi possível consultar a fila deste aparelho. Preserve os dados e solicite conferência."); }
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
      if (ativa.current) setSituacaoTela("Tela básica guardada. Inicie a sessão no Hub antes da desconexão.");
    } catch (falha) { if (ativa.current) setSituacaoTela(falha instanceof Error ? falha.message : "Não foi possível preparar a tela offline."); }
    finally { if (ativa.current) setOcupado(false); }
  }
  async function entrar(evento: FormEvent<HTMLFormElement>) {
    evento.preventDefault();
    if (ocupado) return;
    const pinInformado = pin; setPin("");
    geracao.current++; soltarOperador(); apagarSessaoJurado(canchaId, rodeio); setExpiraEm(null);
    setErro(""); setSituacaoSync(""); setOcupado(true); token.current = null; setEstado(null); setFilaLocal(null); setModoOperacao(false); setUltimaArmada(null); setAvisoArmada("");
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
    if (modoOperacao && filaLocal?.length) { setErro("Sincronize ou confira a fila antes de trocar o retrato da cancha."); return; }
    setOcupado(true); setErro("");
    const geracaoAtual = geracao.current, credencial = token.current;
    try { const retrato = await ler(credencial); if (ativa.current && geracao.current === geracaoAtual && token.current === credencial) { setEstado(retrato); setOrigemRetrato("HUB"); await verificarFila(retrato); await guardarConsultaLocal(retrato, token.current ?? ""); } }
    catch (falha) { if (ativa.current && geracao.current === geracaoAtual && token.current === credencial) {
      if (falha instanceof ErroHttp && (falha.status === 401 || falha.status === 403 || falha.status === 404)) {
        geracao.current++; token.current = null; soltarOperador(); apagarSessaoJurado(canchaId, rodeio); setExpiraEm(null); setEstado(null); setFilaLocal(null); setModoOperacao(false); setUltimaArmada(null);
        setErro(falha.status === 404 ? "A cancha não foi encontrada ou não está disponível para esta sessão. As armadas permanecem guardadas." : "A sessão foi recusada pelo Hub. Entre novamente; as armadas permanecem guardadas.");
      } else setErro(falha instanceof Error ? falha.message : "Não foi possível atualizar a cancha.");
    } }
    finally { if (ativa.current) setOcupado(false); }
  }
  function soltarOperador() {
    const liberar = liberarOperador.current; liberarOperador.current = null; liberar?.();
  }
  async function adquirirOperador(escopo: { tenant_id: string; rodeio_id: string; cancha_id: string }): Promise<boolean> {
    if (liberarOperador.current) return true;
    if (!navigator.locks) return false;
    const nome = `gestaocampeira:operador:${escopo.tenant_id}:${escopo.rodeio_id}:${escopo.cancha_id}`;
    return new Promise<boolean>((resolve, reject) => {
      void navigator.locks.request(nome, { ifAvailable: true }, async trava => {
        if (!trava || !ativa.current) { resolve(false); return; }
        await new Promise<void>(liberar => { liberarOperador.current = liberar; resolve(true); });
      }).catch(reject);
    });
  }
  async function sincronizar() {
    if (!estado || !token.current || ocupado || sincronizando.current) return;
    sincronizando.current = true; setEnviando(true); setSituacaoSync("");
    const banco = new BancoJurado();
    const credencial = token.current, geracaoAtual = geracao.current;
    let filaEsvaziada = false, travaTemporaria = false, reconciliando = false;
    const escopo = { tenant_id: estado.tenant_id, rodeio_id: estado.rodeio_id, cancha_id: estado.cancha_id, usuario_id: estado.usuario_id };
    const atual = () => ativa.current && geracao.current === geracaoAtual && token.current === credencial;
    try {
      if (!modoOperacao) {
        if (!await adquirirOperador(escopo)) throw new Error("Outro terminal desta cancha está aberto nesta rede do navegador.");
        travaTemporaria = true;
      } else if (!liberarOperador.current) throw new Error("A proteção do terminal foi encerrada; abra os lançamentos novamente.");
      if (!atual()) return;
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
      if (!atual()) return;
      const mensagens = {
        VAZIA: "Fila enviada. Conferindo o estado da cancha no Hub…",
        OCUPADA: "Outra aba está sincronizando esta cancha. Aguarde e confira novamente.",
        AGUARDAR: "Aguardando o prazo de desfazer, conexão ou confirmação do Hub. As armadas permanecem guardadas.",
        AUTENTICACAO: "A sessão foi recusada. Entre novamente com o PIN do responsável pela fila.",
        OUTRO_USUARIO: "A fila pertence a outro usuário. Entre com o PIN do responsável.",
        BLOQUEADA: "O Hub recusou uma armada. A fila foi preservada para conferência.",
        CONFLITO: "O Hub registrou um conflito. A fila foi preservada para revisão.",
      } as const;
      setSituacaoSync(mensagens[resultado.estado]);
      if (resultado.estado === "AUTENTICACAO") {
        geracao.current++; token.current = null; soltarOperador(); apagarSessaoJurado(canchaId, rodeio); setExpiraEm(null); setEstado(null); setFilaLocal(null); setModoOperacao(false); setUltimaArmada(null);
        setErro("A sessão foi recusada pelo Hub. Entre novamente; as armadas permanecem guardadas.");
      }
      if (resultado.estado === "VAZIA") {
        filaEsvaziada = true;
        const atualizado = await ler(credencial);
        if (!atual()) return;
        if (atualizado.tenant_id !== escopo.tenant_id || atualizado.usuario_id !== escopo.usuario_id) throw new Error("A sessão não corresponde ao responsável pela fila.");
        if (gravando.current) { setSituacaoSync("Fila confirmada; atualize a cancha após o lançamento em andamento."); return; }
        gravando.current = true; reconciliando = true; setOcupado(true);
        await guardarRetrato(banco, atualizado);
        if (atual()) { setEstado(atualizado); setOrigemRetrato("HUB"); setSituacaoSync(`Sincronização confirmada. ${resultado.enviados} armada(s) enviada(s) e cancha atualizada.`); }
      }
    } catch (falha) {
      if (atual() && falha instanceof ErroHttp && [401, 403, 404].includes(falha.status)) {
        geracao.current++; token.current = null; soltarOperador(); apagarSessaoJurado(canchaId, rodeio); setExpiraEm(null); setEstado(null); setFilaLocal(null); setModoOperacao(false); setUltimaArmada(null);
        setErro("A sessão ou a cancha foram recusadas pelo Hub. Entre novamente; as armadas permanecem guardadas.");
      } else if (atual()) setSituacaoSync(filaEsvaziada ? "As confirmações foram preservadas, mas não foi possível atualizar o retrato. Confira a fila e consulte o Hub novamente." : falha instanceof Error ? falha.message : "Não foi possível sincronizar. Preserve a fila para conferência.");
    } finally {
      banco.close();
      if (atual()) await verificarFila(estado, false);
      if (reconciliando) { gravando.current = false; if (ativa.current) setOcupado(false); }
      if (travaTemporaria) soltarOperador();
      sincronizando.current = false;
      if (ativa.current) setEnviando(false);
    }
  }
  async function abrirLancamentos() {
    if (!estado || !token.current || ocupado || gravando.current || sincronizando.current) return;
    gravando.current = true; setOcupado(true); setErro("");
    const banco = new BancoJurado();
    let adquiriu = false;
    const geracaoAtual = geracao.current, credencial = token.current;
    const escopo = { tenant_id: estado.tenant_id, rodeio_id: estado.rodeio_id, cancha_id: estado.cancha_id, usuario_id: estado.usuario_id };
    try {
      if (!window.isSecureContext || !navigator.locks) throw new Error("Os lançamentos exigem HTTPS e um navegador com proteção entre abas.");
      const sessao = lerSessaoJurado(canchaId, rodeio);
      if (!sessao || sessao.token !== token.current || sessao.escopo.usuario_id !== escopo.usuario_id || sessao.escopo.tenant_id !== escopo.tenant_id) throw new Error("A sessão desta aba precisa ser renovada no Hub.");
      if (!await adquirirOperador(escopo)) throw new Error("Os lançamentos desta cancha já estão abertos em outra aba.");
      adquiriu = true;
      const guardado = await lerRetrato(banco, escopo), fila = await listarFilaLocal(banco, escopo);
      if (!ativa.current || geracao.current !== geracaoAtual || token.current !== credencial || !liberarOperador.current) throw new Error("A sessão foi encerrada. Entre novamente.");
      if (!guardado || guardado.precisa_reconciliar) throw new Error("Atualize o retrato da cancha no Hub antes de lançar.");
      if (fila.some(item => item.usuario_id !== escopo.usuario_id || item.estado !== "PENDENTE")) throw new Error("A fila local precisa de conferência antes de novos lançamentos.");
      if (ativa.current) { setEstado(guardado.retrato); setOrigemRetrato("LOCAL"); setModoOperacao(true); await verificarFila(guardado.retrato, false); }
    } catch (falha) { if (adquiriu) soltarOperador(); if (ativa.current) setErro(falha instanceof Error ? falha.message : "Não foi possível abrir os lançamentos."); }
    finally { banco.close(); gravando.current = false; if (ativa.current) setOcupado(false); }
  }
  async function lancar(resultado: Decisao) {
    if (!estado || !modoOperacao || ocupado || gravando.current) return;
    const sessao = lerSessaoJurado(canchaId, rodeio), geracaoAtual = geracao.current;
    if (!liberarOperador.current || !sessao || sessao.token !== token.current || sessao.escopo.usuario_id !== estado.usuario_id || sessao.escopo.tenant_id !== estado.tenant_id) { setErro("A sessão expirou ou mudou. Entre novamente no Hub; a fila permanece guardada."); return; }
    gravando.current = true; setOcupado(true); setErro(""); setAvisoArmada("");
    sinais.current ??= criarSinaisJurado();
    const preparado = sinais.current.preparar();
    const banco = new BancoJurado();
    try {
      const escopo = { tenant_id: estado.tenant_id, rodeio_id: estado.rodeio_id, cancha_id: estado.cancha_id, usuario_id: estado.usuario_id };
      const salvo = await registrarArmadaLocal(banco, escopo, resultado, { permitirDesfazer: true });
      await Promise.race([preparado, new Promise<boolean>(resolve => setTimeout(() => resolve(false), 300))]);
      const sinal = sinais.current?.emitir(resultado);
      if (ativa.current && geracao.current === geracaoAtual && token.current === sessao.token) {
        setEstado(salvo.retrato); setOrigemRetrato("LOCAL"); setUltimaArmada({ id: salvo.julgamento.client_mutation_id, ate: Date.parse(salvo.julgamento.occurred_at) + 5000 });
        setAvisoArmada(sinal?.somAgendado ? "Armada guardada neste aparelho." : "Armada guardada. Som indisponível neste aparelho.");
        await verificarFila(salvo.retrato, false);
      }
    } catch (falha) { if (ativa.current) setErro(falha instanceof Error ? falha.message : "Não foi possível guardar a armada."); }
    finally { banco.close(); gravando.current = false; if (ativa.current) setOcupado(false); }
  }
  async function desfazer() {
    if (!estado || !ultimaArmada || ocupado || gravando.current) return;
    const sessao = lerSessaoJurado(canchaId, rodeio), geracaoAtual = geracao.current;
    if (!liberarOperador.current || !sessao || sessao.token !== token.current || sessao.escopo.usuario_id !== estado.usuario_id || sessao.escopo.tenant_id !== estado.tenant_id) { setErro("A sessão expirou ou mudou. Entre novamente no Hub; a fila permanece guardada."); return; }
    gravando.current = true; setOcupado(true); setErro("");
    const banco = new BancoJurado();
    try {
      const escopo = { tenant_id: estado.tenant_id, rodeio_id: estado.rodeio_id, cancha_id: estado.cancha_id, usuario_id: estado.usuario_id };
      const restaurado = await desfazerArmadaLocal(banco, escopo, ultimaArmada.id);
      if (ativa.current && geracao.current === geracaoAtual && token.current === sessao.token) { setEstado(restaurado); setOrigemRetrato("LOCAL"); setUltimaArmada(null); setAvisoArmada("Desfazer guardado neste aparelho, aguardando confirmação do Hub."); await verificarFila(restaurado, false); }
    } catch (falha) { if (ativa.current) setErro(falha instanceof Error ? falha.message : "Não foi possível desfazer a armada."); }
    finally { banco.close(); gravando.current = false; if (ativa.current) setOcupado(false); }
  }
  useEffect(() => {
    if (!modoOperacao || !estado || !filaLocal?.length || ocupado || enviando || filaLocal.some(item => item.usuario_id !== estado.usuario_id || item.estado !== "PENDENTE")) return;
    const prazo = Math.max(filaLocal[0]?.tentar_apos ?? 0, ...filaLocal.map(item => item.cancelamento ? 0 : item.pode_desfazer_ate ?? 0));
    const tentar = () => { if (navigator.onLine && Date.now() >= prazo) void sincronizar(); };
    const temporizador = setTimeout(tentar, Math.min(60_000, Math.max(250, prazo - Date.now())));
    window.addEventListener("online", tentar);
    return () => { clearTimeout(temporizador); window.removeEventListener("online", tentar); };
  }, [modoOperacao, estado, filaLocal, ocupado, enviando]);
  useEffect(() => {
    if (!modoOperacao) return;
    const tecla = (evento: KeyboardEvent) => {
      if (evento.repeat || evento.ctrlKey || evento.altKey || evento.metaKey || evento.target instanceof HTMLInputElement || evento.target instanceof HTMLTextAreaElement || (evento.target instanceof HTMLElement && evento.target.isContentEditable)) return;
      const opcoes: Record<string, Decisao> = { "1": "POSITIVA", p: "POSITIVA", "2": "NEGATIVA", n: "NEGATIVA", "3": "REPETICAO", r: "REPETICAO" };
      const decisao = opcoes[evento.key.toLowerCase()];
      if (decisao) { evento.preventDefault(); void lancar(decisao); }
    };
    window.addEventListener("keydown", tecla);
    return () => window.removeEventListener("keydown", tecla);
  });
  const equipe = estado?.fila.find((item) => item.status === "NA_BRETE");
  const membro = equipe?.membros.find((item) => item.competidor_id === equipe.ponteiro?.competidor_id);
  return <main className="jurado consulta-jurado">
    <h1>Cancha do jurado</h1>
    <p className="jurado-aviso">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa. A autenticação inicial exige conexão com o Hub.</p>
    <button type="button" disabled={ocupado} onClick={() => void prepararTela()}>Guardar tela básica neste aparelho</button>
    {situacaoTela && <p role="status">{situacaoTela}</p>}
    {!estado ? <form onSubmit={entrar}><label>PIN do jurado<input type="password" inputMode="numeric" autoComplete="off" pattern="[0-9]{6}" maxLength={6} value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, ""))} required /></label><button disabled={ocupado}>{ocupado ? "Consultando…" : "Consultar cancha"}</button></form> : <>
      <section aria-live="polite" className="consulta-brete"><h2>Na brete</h2>
        {equipe && membro && equipe.ponteiro ? <><p className="consulta-nome">{membro.nome}</p><p>Equipe {equipe.codigo} · Laçador {equipe.ponteiro.ordem_membro} de {equipe.membros.length} · Armada {equipe.ponteiro.numero_tentativa}</p></> : <p>Não há equipe na brete.</p>}
        {estado.volta && <p>{estado.volta.modalidade_nome} · Volta {estado.volta.numero}</p>}
      </section>
      {!modoOperacao ? <button type="button" disabled={ocupado || !!erroFila} onClick={() => void abrirLancamentos()}>Abrir lançamentos</button> : <section className="consulta-brete" aria-label="Lançamentos">
        <h2>Registrar armada</h2>
        <p>Os lançamentos são guardados no aparelho e enviados ao Hub quando a conexão permitir.</p>
        <div className="jurado-acoes">{([ ["POSITIVA", "POSITIVA (1/P)"], ["NEGATIVA", "NEGATIVA (2/N)"], ["REPETICAO", "REPETIÇÃO (3/R)"], ["FALTA", "FALTA"], ["WO", "W.O."] ] as const).map(([valor, rotulo]) => <button key={valor} type="button" disabled={ocupado || !equipe?.ponteiro || !!erroFila || !filaLocal || filaLocal.some(item => item.usuario_id !== estado.usuario_id || item.estado !== "PENDENTE")} onClick={() => void lancar(valor)}>{rotulo}</button>)}</div>
        {ultimaArmada && <button type="button" disabled={ocupado} onClick={() => void desfazer()}>Desfazer última armada</button>}
        {avisoArmada && <p role="status">{avisoArmada}</p>}
      </section>}
      <section><h2>Ordem da cancha</h2><ol>{estado.fila.map((item) => <li key={item.inscricao_id}><strong>{item.codigo}</strong> — {item.membros.map((pessoa) => pessoa.nome).join(" / ")} ({item.status === "NA_BRETE" ? "na brete" : item.status === "AGUARDANDO" ? "aguardando" : item.status === "CONCLUIDO" ? "concluída" : "pulada"}){item.conflitos_pendentes > 0 && ` · ${item.conflitos_pendentes} conflito(s) para revisão`}</li>)}</ol></section>
      <section className="consulta-brete" aria-live="polite"><h2>Fila deste aparelho</h2>
        {erroFila ? <p role="alert">{erroFila}</p> : filaLocal === null ? <p>Consultando a fila local…</p> : filaLocal.length === 0 ? <p>Não há armadas pendentes nesta cancha.</p> : <>
          <p>{filaLocal.length} armada(s) preservada(s) neste aparelho.</p>
          {filaLocal.some(item => item.usuario_id !== estado.usuario_id) ? <p>A fila pertence a outro usuário. Somente o responsável poderá sincronizá-la.</p> : <p>{filaLocal.some(item => item.estado === "CONFLITO") ? "Há conflito registrado que precisa de revisão." : filaLocal.some(item => item.estado === "BLOQUEADO") ? "Há armada recusada pelo Hub que precisa de conferência." : "As armadas aguardam sincronização."}</p>}
          <p>{origemRetrato === "HUB" ? "A ordem acima vem do Hub e pode não incluir estas armadas." : "A ordem acima é o retrato local e pode divergir do Hub."} Não limpe os dados do navegador.</p>
          {filaLocal.every(item => item.usuario_id === estado.usuario_id && item.estado === "PENDENTE") && <button type="button" disabled={ocupado || enviando} onClick={() => void sincronizar()}>{enviando ? "Sincronizando…" : "Sincronizar armadas"}</button>}
        </>}
        {situacaoSync && <p role="status">{situacaoSync}</p>}
      </section>
      <p>{origemRetrato === "LOCAL" ? "Retrato local recuperado nesta aba; pode estar desatualizado." : "Retrato recebido do Hub."} Atualizado em {new Date(estado.gerado_em).toLocaleString("pt-BR")}.</p>
      <button type="button" onClick={() => void atualizar()} disabled={ocupado}>{ocupado ? "Atualizando…" : "Atualizar cancha"}</button>{" "}
      <button type="button" onClick={() => { geracao.current++; token.current = null; soltarOperador(); apagarSessaoJurado(canchaId, rodeio); setEstado(null); setFilaLocal(null); setErroFila(""); setSituacaoSync(""); setExpiraEm(null); setModoOperacao(false); setUltimaArmada(null); setAvisoArmada(""); setErro(""); }} disabled={ocupado}>Sair</button>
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
