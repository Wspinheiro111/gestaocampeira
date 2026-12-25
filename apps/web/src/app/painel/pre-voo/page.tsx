"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ClipboardCheck, Database, FileText, LockKeyhole, Printer, RefreshCw, Tablet, Target, LogOut } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { v7, validate as uuidValido, version as uuidVersao } from "uuid";
import { ehRegistro, origemDoHub, requisitar, TEM_HUB } from "../../../lib/api";
import { TesteContingencia } from "./contingencia";
import { Liberacao } from "./liberacao";
import { NoParque } from "./no-parque";
import { QuandoPronta } from "../../quando-pronta";
import { Qr } from "../../qr";

type Rodeio = { id: string; nome: string; data_inicio: string; status: string };
type Checklist = { check_banco_wal_ok: number; check_https_lan_ok: number; check_impressora_ok: number; check_tablet_jurado_ok: number; check_ensaio_5_armadas_ok: number; check_contingencia_pdf_ok: number };
type Estado = { aprovado: boolean; checklist: Checklist | null };
type Ticket = { ticket_id: string; confirmacao_id: string; hub_device_id: string };
type Cancha = { id: string; nome: string; codigo: string };
type TabletPendente = { prova_id: string; confirmacao_id: string; cancha_id: string; hub_device_id: string; codigo_hash: string; prova?: Record<string, unknown> };
const itens: { campo: keyof Checklist; titulo: string; descricao: string; Icone: LucideIcon }[] = [
  { campo: "check_banco_wal_ok", titulo: "Banco de dados", descricao: "Escrita, leitura e configuração do banco do Hub.", Icone: Database },
  { campo: "check_https_lan_ok", titulo: "HTTPS e funcionamento offline", descricao: "Conexão segura, Service Worker e armazenamento local, medidos no tablet do jurado.", Icone: LockKeyhole },
  { campo: "check_impressora_ok", titulo: "Impressora térmica", descricao: "Envio e confirmação do ticket impresso.", Icone: Printer },
  { campo: "check_tablet_jurado_ok", titulo: "Tablet do jurado", descricao: "Conexão e conferência da tela do jurado.", Icone: Tablet },
  { campo: "check_ensaio_5_armadas_ok", titulo: "Ensaio de cinco armadas", descricao: "Julgamentos e fechamento em banco isolado.", Icone: Target },
  { campo: "check_contingencia_pdf_ok", titulo: "Contingência PDF e CSV", descricao: "Geração e conferência dos arquivos de contingência.", Icone: FileText },
];
function lerTicket(chave: string): Ticket | null {
  const guardado = localStorage.getItem(chave);
  if (!guardado) return null;
  const valor: unknown = JSON.parse(guardado);
  const uuid = (v: unknown): v is string => typeof v === "string" && uuidValido(v) && uuidVersao(v) === 7;
  if (!ehRegistro(valor) || !uuid(valor.ticket_id) || !uuid(valor.confirmacao_id) || !uuid(valor.hub_device_id)) throw new Error("Não foi possível recuperar o teste da impressora. Confira o armazenamento deste navegador.");
  return { ticket_id: valor.ticket_id, confirmacao_id: valor.confirmacao_id, hub_device_id: valor.hub_device_id };
}
async function comTravaImpressora<T>(rodeio: string, executar: () => Promise<T>): Promise<T> {
  if (!navigator.locks) throw new Error("Este navegador não oferece a proteção necessária para impressão. Use um navegador atualizado em HTTPS.");
  return navigator.locks.request(`gestaocampeira:impressora:${rodeio}`, { ifAvailable: true }, async (trava) => {
    if (!trava) throw new Error("Já existe um teste de impressora em andamento neste navegador.");
    return executar();
  });
}
function lerLista(v: unknown): Rodeio[] {
  if (!ehRegistro(v) || !Array.isArray(v.rodeios) || !v.rodeios.every((x: unknown) => ehRegistro(x) && typeof x.id === "string" && typeof x.nome === "string" && typeof x.status === "string" && typeof x.data_inicio === "string")) throw new Error("A lista de rodeios recebida é inválida.");
  return v.rodeios as Rodeio[];
}
function lerCanchas(v: unknown): Cancha[] {
  if (!ehRegistro(v) || !Array.isArray(v.canchas) || !v.canchas.every((x: unknown) => ehRegistro(x) && typeof x.id === "string" && typeof x.nome === "string" && typeof x.codigo === "string")) throw new Error("A lista de canchas recebida é inválida.");
  return v.canchas as Cancha[];
}
function lerTabletPendente(chave: string): TabletPendente | null {
  const guardado = localStorage.getItem(chave);
  if (!guardado) return null;
  const v: unknown = JSON.parse(guardado);
  const uuid = (x: unknown): x is string => typeof x === "string" && uuidValido(x) && uuidVersao(x) === 7;
  if (!ehRegistro(v) || !uuid(v.prova_id) || !uuid(v.confirmacao_id) || !uuid(v.cancha_id) || !uuid(v.hub_device_id) || typeof v.codigo_hash !== "string" || !/^[0-9a-f]{64}$/.test(v.codigo_hash) || !(v.prova === undefined || ehRegistro(v.prova))) throw new Error("Não foi possível recuperar a confirmação do tablet neste navegador.");
  return { prova_id: v.prova_id, confirmacao_id: v.confirmacao_id, cancha_id: v.cancha_id, hub_device_id: v.hub_device_id, codigo_hash: v.codigo_hash, ...(v.prova ? { prova: v.prova } : {}) };
}
const resumoTablet = (contextoSeguro: boolean) => contextoSeguro ? "Tablet do jurado conferido, com HTTPS e funcionamento offline."
  : "Tablet do jurado conectado, mas sem HTTPS ou sem funcionamento offline. Abra o link pelo endereço HTTPS do rodeio e repita o teste.";
function lerChecklist(v: unknown): Estado {
  if (!ehRegistro(v) || typeof v.aprovado !== "boolean" || !(v.checklist === null || (ehRegistro(v.checklist) && itens.every(({ campo }) => v.checklist !== null && ehRegistro(v.checklist) && (v.checklist[campo] === 0 || v.checklist[campo] === 1))))) throw new Error("O checklist recebido é inválido.");
  return v as Estado;
}
export default function PreVoo() {
  const [email, setEmail] = useState(""); const [senha, setSenha] = useState(""); const [entidade, setEntidade] = useState("");
  const [token, setToken] = useState(""); const [rodeios, setRodeios] = useState<Rodeio[]>([]); const [id, setId] = useState("");
  const tokenAtual = useRef("");
  const [revisao, setRevisao] = useState(0);
  const [estado, setEstado] = useState<Estado | null>(null); const [erro, setErro] = useState(""); const [mensagem, setMensagem] = useState(""); const [ocupado, setOcupado] = useState(false);
  const [ticket, setTicket] = useState<Ticket | null>(null); const [prova, setProva] = useState<Record<string, unknown> | null>(null);
  const [envio, setEnvio] = useState(""); const [codigo, setCodigo] = useState(""); const [conferiu, setConferiu] = useState(false);
  const [ticketInvalido, setTicketInvalido] = useState(false);
  const [canchas, setCanchas] = useState<Cancha[]>([]); const [cancha, setCancha] = useState(""); const [codigoTablet, setCodigoTablet] = useState("");
  const [confirmacaoTabletPendente, setConfirmacaoTabletPendente] = useState(false);
  async function entrar(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setErro(""); setOcupado(true);
    try {
      const login = await requisitar("/api/v1/auth/login", undefined, { email, senha, ...(entidade.trim() ? { tenant_slug: entidade.trim() } : {}) });
      if (!ehRegistro(login) || typeof login.token !== "string") throw new Error("Resposta de acesso inválida.");
      const lista = lerLista(await requisitar("/api/v1/rodeios", login.token));
      // Link que veio com o rodeio marcado abre nele. Se ele não é desta entidade, a pessoa escolhe: outro rodeio no lugar enganaria.
      const pedido = new URLSearchParams(window.location.search).get("rodeio");
      setSenha(""); setRodeios(lista); setId((pedido ? lista.find((item) => item.id === pedido) : lista[0])?.id ?? ""); tokenAtual.current = login.token; setToken(login.token);
    } catch (e) { setSenha(""); setErro(e instanceof Error ? e.message : "Não foi possível entrar."); }
    finally { setOcupado(false); }
  }
  const atualizar = useCallback(async (rodeio: string, credencial: string, ativo: () => boolean = () => true) => {
    if (!rodeio || !credencial) return;
    setEstado(null); setErro(""); setOcupado(true);
    try { const valor = lerChecklist(await requisitar(`/api/v1/rodeios/${encodeURIComponent(rodeio)}/preflight`, credencial)); if (ativo()) setEstado(valor); }
    catch (e) { if (ativo()) setErro(e instanceof Error ? e.message : "Não foi possível consultar o pré-voo."); }
    finally { if (ativo()) setOcupado(false); }
  }, []);
  useEffect(() => { let ativo = true; void atualizar(id, token, () => ativo); return () => { ativo = false; }; }, [id, token, atualizar, revisao]);
  useEffect(() => {
    let ativo = true; setCanchas([]); setCancha(""); setCodigoTablet("");
    if (id && token) void (async () => {
      try { const lista = lerCanchas(await requisitar(`/api/v1/rodeios/${encodeURIComponent(id)}/canchas`, token)); if (ativo) { setCanchas(lista); setCancha(lista[0]?.id ?? ""); } }
      catch (e) { if (ativo) setErro(e instanceof Error ? e.message : "Não foi possível consultar as canchas."); }
    })();
    return () => { ativo = false; };
  }, [id, token]);
  useEffect(() => {
    setConfirmacaoTabletPendente(false);
    if (!id || !token) return;
    try { setConfirmacaoTabletPendente(!!lerTabletPendente(`gestaocampeira:tablet:${id}`)?.prova); }
    catch (e) { setErro(e instanceof Error ? e.message : "Não foi possível recuperar a confirmação do tablet."); }
  }, [id, token]);
  useEffect(() => {
    setTicket(null); setProva(null); setEnvio(""); setCodigo(""); setConferiu(false); setTicketInvalido(false);
    if (!id || !token) return;
    try {
      setTicket(lerTicket(`gestaocampeira:ticket:${id}`));
    } catch { setTicketInvalido(true); setErro("Não foi possível recuperar o teste da impressora. Confira o armazenamento deste navegador."); }
  }, [id, token]);
  async function coletar() {
    if (!id || !token) return;
    const credencial = token, rodeio = id, chave = `gestaocampeira:coleta:${id}`;
    setErro(""); setMensagem(""); setOcupado(true);
    try {
      const hub = origemDoHub();
      const identidade = await requisitar("/api/v1/preflight/identidade", undefined, undefined, hub);
      if (!ehRegistro(identidade) || typeof identidade.hub_device_id !== "string") throw new Error("Identidade do Hub inválida.");
      const coletaId = localStorage.getItem(chave) ?? v7();
      localStorage.setItem(chave, coletaId);
      const autorizacao = await requisitar(`/api/v1/rodeios/${encodeURIComponent(rodeio)}/preflight/autorizar-coleta`, credencial, { client_mutation_id: v7(), coleta_id: coletaId, hub_device_id: identidade.hub_device_id });
      if (!ehRegistro(autorizacao)) throw new Error("Autorização de coleta inválida.");
      const resultado = await requisitar("/api/v1/preflight/coletar-operador", undefined, autorizacao, hub);
      if (!ehRegistro(resultado) || resultado.rodeio_id !== rodeio || resultado.hub_device_id !== identidade.hub_device_id || resultado.aprova_preflight !== false) throw new Error("Confirmação do Hub inválida; repita a coleta.");
      localStorage.removeItem(chave);
      if (tokenAtual.current === credencial) { setMensagem("Banco e ensaio conferidos e registrados na nuvem. Confira os demais itens antes da abertura."); setRevisao(n => n + 1); }
    } catch (e) { if (tokenAtual.current === credencial) setErro(e instanceof Error ? e.message : "Não foi possível concluir a coleta; tente novamente."); }
    finally { if (tokenAtual.current === credencial) setOcupado(false); }
  }
  async function testarImpressora() {
    if (!id || !token) return;
    const credencial = token, rodeio = id, chave = `gestaocampeira:ticket:${id}`;
    setErro(""); setMensagem(""); setOcupado(true); setProva(null);
    try {
      await comTravaImpressora(rodeio, async () => {
      const hub = origemDoHub();
      const identidade = await requisitar("/api/v1/preflight/identidade", undefined, undefined, hub);
      if (!ehRegistro(identidade) || typeof identidade.hub_device_id !== "string") throw new Error("Identidade do Hub inválida.");
      const guardado = lerTicket(chave);
      if (ticket && (!guardado || guardado.ticket_id !== ticket.ticket_id || guardado.confirmacao_id !== ticket.confirmacao_id || guardado.hub_device_id !== ticket.hub_device_id)) throw new Error("O teste mudou em outra aba; recarregue o painel antes de continuar.");
      const atual = guardado ?? { ticket_id: v7(), confirmacao_id: v7(), hub_device_id: identidade.hub_device_id };
      if (atual.hub_device_id !== identidade.hub_device_id) throw new Error("O ticket pendente pertence a outro Hub; preserve o teste anterior para conferência.");
      localStorage.setItem(chave, JSON.stringify(atual));
      if (tokenAtual.current === credencial) setTicket(atual);
      const autorizacao = await requisitar(`/api/v1/rodeios/${encodeURIComponent(rodeio)}/preflight/autorizar-impressao`, credencial, { client_mutation_id: v7(), ticket_id: atual.ticket_id, hub_device_id: atual.hub_device_id });
      if (!ehRegistro(autorizacao)) throw new Error("Autorização de impressão inválida.");
      const resultado = await requisitar("/api/v1/preflight/impressora/operador", undefined, autorizacao, hub);
      if (!ehRegistro(resultado) || resultado.client_mutation_id !== atual.ticket_id || resultado.rodeio_id !== rodeio || resultado.hub_device_id !== atual.hub_device_id || !["ENVIADO", "PREVIA", "EM_ENVIO", "INCERTO"].includes(String(resultado.estado)) || resultado.comprovada_fisicamente !== false || resultado.aprova_preflight !== false) throw new Error("Resposta do Hub inválida; consulte novamente o mesmo ticket.");
      if (resultado.estado === "ENVIADO" && (!ehRegistro(resultado.prova) || !ehRegistro(resultado.prova.conteudo) || resultado.prova.conteudo.client_mutation_id !== atual.ticket_id || typeof resultado.prova.assinatura !== "string")) throw new Error("A prova do ticket é inválida; consulte novamente o mesmo ticket.");
      if (tokenAtual.current === credencial) { setEnvio(String(resultado.estado)); setProva(ehRegistro(resultado.prova) ? resultado.prova : null); }
      });
    } catch (e) { if (tokenAtual.current === credencial) setErro(e instanceof Error ? e.message : "Não foi possível consultar o ticket. Confira a impressora e tente novamente."); }
    finally { if (tokenAtual.current === credencial) setOcupado(false); }
  }
  async function confirmarImpressora(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); if (!id || !token || !ticket || !prova) return;
    const credencial = token, rodeio = id;
    setErro(""); setMensagem(""); setOcupado(true);
    try {
      await comTravaImpressora(rodeio, async () => {
      const guardado = lerTicket(`gestaocampeira:ticket:${rodeio}`);
      if (!guardado || guardado.ticket_id !== ticket.ticket_id || guardado.confirmacao_id !== ticket.confirmacao_id || guardado.hub_device_id !== ticket.hub_device_id) throw new Error("O teste mudou em outra aba; recarregue o painel antes de continuar.");
      const resultado = await requisitar(`/api/v1/rodeios/${encodeURIComponent(rodeio)}/preflight/confirmar-impressora`, credencial, { client_mutation_id: ticket.confirmacao_id, prova, codigo_impresso: codigo });
      if (!ehRegistro(resultado) || resultado.rodeio_id !== rodeio || resultado.impressora_confirmada !== true || resultado.aprova_preflight !== false) throw new Error("Confirmação da impressora inválida; repita com o mesmo código.");
      localStorage.removeItem(`gestaocampeira:ticket:${rodeio}`);
      if (tokenAtual.current === credencial) { setTicket(null); setProva(null); setEnvio(""); setCodigo(""); setMensagem("Ticket confirmado. Confira os demais itens antes da abertura."); setRevisao(n => n + 1); }
      });
    } catch (e) { if (tokenAtual.current === credencial) setErro(e instanceof Error ? e.message : "Não foi possível confirmar o ticket."); }
    finally { if (tokenAtual.current === credencial) setOcupado(false); }
  }
  async function novoTicket() {
    if (!id || !conferiu || !ticket) return;
    try { await comTravaImpressora(id, async () => { const guardado = lerTicket(`gestaocampeira:ticket:${id}`); if (!guardado || guardado.ticket_id !== ticket.ticket_id || guardado.confirmacao_id !== ticket.confirmacao_id || guardado.hub_device_id !== ticket.hub_device_id) throw new Error("O teste mudou em outra aba; recarregue o painel antes de continuar."); localStorage.removeItem(`gestaocampeira:ticket:${id}`); setTicket(null); setProva(null); setEnvio(""); setCodigo(""); setConferiu(false); setErro(""); }); }
    catch (e) { setErro(e instanceof Error ? e.message : "Não foi possível preparar um novo teste neste navegador."); }
  }
  async function confirmarTablet(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); if (!id || !token || !cancha) return;
    const credencial = token, rodeio = id, chave = `gestaocampeira:tablet:${id}`, codigoInformado = codigoTablet.trim().toUpperCase();
    setErro(""); setMensagem(""); setOcupado(true);
    try {
      if (!/^TC-[0-9A-F]{16}$/.test(codigoInformado)) throw new Error("Confira o código exibido no tablet.");
      if (!navigator.locks || !crypto.subtle) throw new Error("Use um navegador atualizado em conexão segura para confirmar o tablet.");
      await navigator.locks.request(`gestaocampeira:tablet:${rodeio}`, { ifAvailable: true }, async (trava) => {
        if (!trava) throw new Error("Já existe uma confirmação de tablet em andamento neste navegador.");
        const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codigoInformado));
        const codigoHash = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
        let pendente = lerTabletPendente(chave);
        if (pendente && (pendente.codigo_hash !== codigoHash || pendente.cancha_id !== cancha)) {
          if (pendente.prova) throw new Error("Há uma confirmação pendente para outro código ou cancha. Confira ou descarte essa confirmação antes de continuar.");
          pendente = null;
        }
        if (!pendente || !pendente.prova) {
          const hub = origemDoHub();
          const identidade = await requisitar("/api/v1/preflight/identidade", undefined, undefined, hub);
          if (!ehRegistro(identidade) || typeof identidade.hub_device_id !== "string") throw new Error("Identidade do Hub inválida.");
          if (pendente && pendente.hub_device_id !== identidade.hub_device_id) throw new Error("A confirmação pendente pertence a outro Hub.");
          pendente ??= { prova_id: v7(), confirmacao_id: v7(), cancha_id: cancha, hub_device_id: identidade.hub_device_id, codigo_hash: codigoHash };
          localStorage.setItem(chave, JSON.stringify(pendente));
          const autorizacao = await requisitar(`/api/v1/rodeios/${encodeURIComponent(rodeio)}/preflight/autorizar-verificacao-tablet`, credencial, { client_mutation_id: v7(), prova_id: pendente.prova_id, hub_device_id: pendente.hub_device_id, cancha_id: cancha, codigo_hash: codigoHash });
          if (!ehRegistro(autorizacao)) throw new Error("Autorização de verificação inválida.");
          const resultado = await requisitar("/api/v1/preflight/tablet/verificar-operador", undefined, autorizacao, hub);
          if (!ehRegistro(resultado) || !ehRegistro(resultado.prova) || !ehRegistro(resultado.prova.conteudo) || resultado.aprova_preflight !== false || resultado.prova.conteudo.client_mutation_id !== pendente.prova_id || resultado.prova.conteudo.rodeio_id !== rodeio || resultado.prova.conteudo.cancha_id !== cancha || resultado.prova.conteudo.device_id !== pendente.hub_device_id || resultado.prova.conteudo.codigo_hash !== codigoHash || typeof resultado.prova.assinatura !== "string") throw new Error("A prova do tablet é inválida; tente novamente.");
          pendente = { ...pendente, prova: resultado.prova }; localStorage.setItem(chave, JSON.stringify(pendente));
          if (tokenAtual.current === credencial) setConfirmacaoTabletPendente(true);
        }
        const confirmado = await requisitar(`/api/v1/rodeios/${encodeURIComponent(rodeio)}/preflight/confirmar-tablet`, credencial, { client_mutation_id: pendente.confirmacao_id, prova: pendente.prova, codigo_exibido: codigoInformado });
        if (!ehRegistro(confirmado) || confirmado.rodeio_id !== rodeio || confirmado.conexao_jurado_confirmada !== true || typeof confirmado.contexto_seguro_confirmado !== "boolean" || confirmado.aprova_preflight !== false) throw new Error("A confirmação do tablet é inválida; repita com o mesmo código.");
        localStorage.removeItem(chave);
        if (tokenAtual.current === credencial) { setConfirmacaoTabletPendente(false); setCodigoTablet(""); setMensagem(resumoTablet(confirmado.contexto_seguro_confirmado)); setRevisao(n => n + 1); }
      });
    } catch (e) { if (tokenAtual.current === credencial) setErro(e instanceof Error ? e.message : "Não foi possível confirmar o tablet."); }
    finally { if (tokenAtual.current === credencial) setOcupado(false); }
  }
  async function recuperarTablet() {
    if (!id || !token) return;
    const rodeio = id, credencial = token, chave = `gestaocampeira:tablet:${id}`;
    setErro(""); setMensagem(""); setOcupado(true);
    try {
      if (!navigator.locks) throw new Error("Use um navegador atualizado em conexão segura para recuperar a confirmação.");
      await navigator.locks.request(`gestaocampeira:tablet:${rodeio}`, { ifAvailable: true }, async trava => {
        if (!trava) throw new Error("Já existe uma confirmação de tablet em andamento neste navegador.");
        const pendente = lerTabletPendente(chave);
        if (!pendente?.prova) throw new Error("Não há prova de tablet pendente neste navegador.");
        const confirmado = await requisitar(`/api/v1/rodeios/${encodeURIComponent(rodeio)}/preflight/recuperar-confirmacao-tablet`, credencial, { client_mutation_id: pendente.confirmacao_id, prova: pendente.prova });
        if (!ehRegistro(confirmado) || confirmado.rodeio_id !== rodeio || confirmado.conexao_jurado_confirmada !== true || typeof confirmado.contexto_seguro_confirmado !== "boolean" || confirmado.aprova_preflight !== false) throw new Error("O recibo do tablet é inválido.");
        localStorage.removeItem(chave);
        if (tokenAtual.current === credencial) { setConfirmacaoTabletPendente(false); setCodigoTablet(""); setMensagem(`Confirmação anterior recuperada. ${resumoTablet(confirmado.contexto_seguro_confirmado)}`); setRevisao(n => n + 1); }
      });
    } catch (e) { if (tokenAtual.current === credencial) setErro(e instanceof Error ? e.message : "Não foi possível recuperar a confirmação."); }
    finally { if (tokenAtual.current === credencial) setOcupado(false); }
  }
  async function descartarTablet() {
    if (!id || !navigator.locks) return;
    try { await navigator.locks.request(`gestaocampeira:tablet:${id}`, { ifAvailable: true }, async trava => { if (!trava) throw new Error("Há uma confirmação em andamento neste navegador."); localStorage.removeItem(`gestaocampeira:tablet:${id}`); setConfirmacaoTabletPendente(false); setErro(""); setMensagem("Confirmação pendente descartada neste navegador; os registros na nuvem não foram alterados."); }); }
    catch (e) { setErro(e instanceof Error ? e.message : "Não foi possível descartar a confirmação pendente."); }
  }
  function registrarMudanca(texto: string) {
    const credencial = token;
    setErro(""); setMensagem(texto); setRevisao(n => n + 1);
    // A situação do rodeio muda junto com a liberação; se a lista falhar, a consulta do checklist já mostra o erro de rede.
    void requisitar("/api/v1/rodeios", credencial).then(v => { if (tokenAtual.current === credencial) setRodeios(lerLista(v)); }).catch(() => undefined);
  }
  function sair() { tokenAtual.current = ""; setToken(""); setRodeios([]); setId(""); setEstado(null); setSenha(""); setErro(""); setMensagem(""); setOcupado(false); }
  return <><header className="topo"><div className="marca"><strong>Gestão Campeira</strong><span>Organização de rodeios</span></div>{token && <button className="sair" onClick={sair}><LogOut size={19} aria-hidden /> Sair</button>}</header>
    <div className="estrutura"><aside className="lateral"><div className="nav-ativo"><ClipboardCheck size={21} aria-hidden /> Pré-voo do rodeio</div></aside><main>
      <div className="titulo"><ClipboardCheck aria-hidden size={44} /><div><h1>Pré-voo do rodeio</h1><p>Checklist técnico antes da abertura do evento.</p></div></div>
      {!token ? <section className="entrada" aria-labelledby="acesso"><h2 id="acesso">Acesso da organização</h2><p>Entre com seu e-mail e senha para consultar os rodeios da sua entidade.</p><QuandoPronta><form onSubmit={entrar}><label>E-mail<input type="email" autoComplete="username" value={email} onChange={e => setEmail(e.target.value)} required /></label><label>Identificador da entidade (opcional)<input value={entidade} onChange={e => setEntidade(e.target.value)} autoComplete="organization" /></label><label>Senha<input type="password" autoComplete="current-password" value={senha} onChange={e => setSenha(e.target.value)} required /></label><button className="principal" disabled={ocupado}>{ocupado ? "Entrando…" : "Entrar"}</button></form></QuandoPronta></section> : <>
      <div className="seletor"><label htmlFor="rodeio">Rodeio:</label><select id="rodeio" value={id} onChange={e => { setEstado(null); setMensagem(""); setId(e.target.value); }} disabled={!rodeios.length || ocupado}><option value="">Selecione um rodeio</option>{rodeios.map(r => <option key={r.id} value={r.id}>{r.nome}</option>)}</select><button className="secundario" disabled={!id || ocupado} onClick={() => setRevisao(n => n + 1)}><RefreshCw size={19} aria-hidden /> Atualizar checklist</button></div>
      {id && TEM_HUB && <div className="acoes"><button className="principal" disabled={!estado || estado.aprovado || ocupado} onClick={() => void coletar()}>{ocupado ? "Aguarde…" : "Testar banco e ensaio"}</button><p>Executa cinco armadas em banco isolado e confere a exportação de contingência.</p></div>}
      {mensagem && <p className="sucesso" role="status">{mensagem}</p>}
      {!rodeios.length && <p className="vazio">Nenhum rodeio encontrado para sua entidade.</p>}
      {id && <section className="lista" aria-label="Verificações do pré-voo">{itens.map(({ campo, titulo, descricao, Icone }) => { const status = estado ? (estado.checklist?.[campo] === 1 ? "Registrado" : "Pendente") : "Aguardando consulta"; return <div className="linha" key={campo}><span className="icone"><Icone size={26} aria-hidden /></span><div className="texto"><h2>{titulo}</h2><p>{descricao}</p></div><span className={`status ${status === "Registrado" ? "ok" : "pendente"}`}>{status}</span></div>; })}</section>}
      {id && !TEM_HUB && <NoParque key={`no-parque-${id}`} rodeio={id} token={token} />}
      {id && TEM_HUB && <section className="impressora"><h2>Teste da impressora</h2><p>Envie um ticket de teste e confirme o código que aparecer no papel.</p>
        <button className="secundario" disabled={!estado || estado.aprovado || ocupado || ticketInvalido || estado.checklist?.check_banco_wal_ok !== 1 || estado.checklist?.check_ensaio_5_armadas_ok !== 1} onClick={() => void testarImpressora()}><Printer size={19} aria-hidden /> {ticket ? "Consultar envio do ticket" : "Imprimir ticket de teste"}</button>
        {envio === "ENVIADO" && <p>O Hub enviou o ticket. Confira a impressão e informe o código abaixo.</p>}
        {envio === "PREVIA" && <p>O Hub está em pré-visualização; nenhuma impressão física foi comprovada.</p>}
        {(envio === "INCERTO" || envio === "EM_ENVIO") && <p>O resultado do envio é incerto. Confira a impressora: o ticket pode ter sido impresso. Consultar o envio não imprime novamente.</p>}
        {envio === "ENVIADO" && prova && <form onSubmit={confirmarImpressora} className="confirmar"><label>Código impresso<input value={codigo} onChange={e => setCodigo(e.target.value.toUpperCase())} pattern="PV-[0-9A-Fa-f]{16}" placeholder="PV-0000000000000000" required /></label><button className="principal" disabled={ocupado}>Confirmar ticket</button></form>}
        {ticket && <div className="novo-ticket"><label><input type="checkbox" checked={conferiu} onChange={e => setConferiu(e.target.checked)} /> Conferi a impressora e quero preparar outro teste.</label><button className="secundario" disabled={!conferiu || ocupado} onClick={() => void novoTicket()}>Preparar novo teste</button></div>}
      </section>}
      {id && TEM_HUB && <section className="impressora"><h2>Teste do tablet do jurado</h2><p>Escolha a cancha e abra o link no tablet do jurado. Ele deve entrar com seu PIN e informar o código exibido.</p>
        <label className="campo-cancha">Cancha<select value={cancha} onChange={e => setCancha(e.target.value)} disabled={ocupado || !canchas.length}><option value="">Selecione uma cancha</option>{canchas.map(c => <option key={c.id} value={c.id}>{c.nome} ({c.codigo})</option>)}</select></label>
        {cancha && <p><a href={`/jurado/${encodeURIComponent(cancha)}?rodeio=${encodeURIComponent(id)}`} target="_blank" rel="noreferrer">Abrir teste do jurado</a>{" · "}<button className="link-botao" onClick={() => { if (!navigator.clipboard) { setErro("A cópia de link não está disponível neste navegador."); return; } void navigator.clipboard.writeText(new URL(`/jurado/${encodeURIComponent(cancha)}?rodeio=${encodeURIComponent(id)}`, window.location.origin).href).then(() => setMensagem("Link copiado. Abra-o no tablet do jurado."), () => setErro("Não foi possível copiar o link neste navegador.")); }}>Copiar link para o tablet</button></p>}
        {cancha && <figure className="qr-tablet"><Qr conteudo={new URL(`/jurado/${encodeURIComponent(cancha)}?rodeio=${encodeURIComponent(id)}`, window.location.origin).href} rotulo="QR Code do teste do tablet" /><figcaption>Ou aponte a câmera do tablet para este código.</figcaption></figure>}
        {!canchas.length && <p>Não há canchas ativas disponíveis neste rodeio.</p>}
        <form onSubmit={confirmarTablet} className="confirmar"><label>Código do tablet<input value={codigoTablet} onChange={e => setCodigoTablet(e.target.value.toUpperCase())} pattern="TC-[0-9A-Fa-f]{16}" placeholder="TC-0000000000000000" required /></label><button className="principal" disabled={!cancha || !estado || estado.aprovado || ocupado || estado.checklist?.check_banco_wal_ok !== 1 || estado.checklist?.check_ensaio_5_armadas_ok !== 1}>Confirmar conexão</button></form>
        {confirmacaoTabletPendente && <p><button className="secundario" disabled={ocupado} onClick={() => void recuperarTablet()}>Recuperar confirmação anterior</button></p>}
        <p>O mesmo teste confere a conexão segura, o Service Worker e o armazenamento do aparelho, que valem para o item de HTTPS.</p>
        <details><summary>Problemas com uma confirmação anterior?</summary><p>Descartar remove a prova pendente apenas deste navegador. Isso não desfaz uma confirmação que já tenha sido registrada na nuvem.</p><button className="secundario" disabled={ocupado} onClick={() => void descartarTablet()}>Descartar confirmação pendente neste navegador</button></details>
      </section>}
      {id && TEM_HUB && <TesteContingencia key={`contingencia-${id}`} rodeio={id} token={token} pronto={!!estado && !estado.aprovado && !ocupado && estado.checklist?.check_banco_wal_ok === 1 && estado.checklist.check_ensaio_5_armadas_ok === 1} aoConfirmar={registrarMudanca} />}
      {id && <Liberacao key={`liberacao-${id}`} rodeio={id} token={token} situacao={rodeios.find(r => r.id === id)?.status ?? ""} aprovado={estado?.aprovado ?? null} completo={itens.every(({ campo }) => estado?.checklist?.[campo] === 1)} comTestes={itens.some(({ campo }) => estado?.checklist?.[campo] === 1)} aoMudar={registrarMudanca} />}
      </>}
      {erro && <p className="erro" role="alert">{erro}</p>}
    </main></div></>;
}
