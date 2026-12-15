"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ClipboardCheck, Database, FileText, LockKeyhole, Printer, RefreshCw, Tablet, Target, LogOut } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { v7, validate as uuidValido, version as uuidVersao } from "uuid";

type Rodeio = { id: string; nome: string; data_inicio: string; status: string };
type Checklist = { check_banco_wal_ok: number; check_https_lan_ok: number; check_impressora_ok: number; check_tablet_jurado_ok: number; check_ensaio_5_armadas_ok: number; check_contingencia_pdf_ok: number };
type Estado = { aprovado: boolean; checklist: Checklist | null };
type Ticket = { ticket_id: string; confirmacao_id: string; hub_device_id: string };
const itens: { campo: keyof Checklist; titulo: string; descricao: string; Icone: LucideIcon }[] = [
  { campo: "check_banco_wal_ok", titulo: "Banco de dados", descricao: "Escrita, leitura e configuração do banco do Hub.", Icone: Database },
  { campo: "check_https_lan_ok", titulo: "HTTPS e funcionamento offline", descricao: "Conexão segura, Service Worker e armazenamento local.", Icone: LockKeyhole },
  { campo: "check_impressora_ok", titulo: "Impressora térmica", descricao: "Envio e confirmação do ticket impresso.", Icone: Printer },
  { campo: "check_tablet_jurado_ok", titulo: "Tablet do jurado", descricao: "Conexão e conferência da tela do jurado.", Icone: Tablet },
  { campo: "check_ensaio_5_armadas_ok", titulo: "Ensaio de cinco armadas", descricao: "Julgamentos e fechamento em banco isolado.", Icone: Target },
  { campo: "check_contingencia_pdf_ok", titulo: "Contingência PDF e CSV", descricao: "Geração e conferência dos arquivos de contingência.", Icone: FileText },
];
function origem(valor: string | undefined, obrigatoria = false): string {
  if (!valor) { if (obrigatoria) throw new Error("O endereço do Hub não está configurado."); return ""; }
  const url = new URL(valor);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.origin !== valor || url.username || url.password || !(url.protocol === "https:" || (local && url.protocol === "http:"))) throw new Error("Endereço da API não configurado corretamente.");
  return url.origin;
}
async function requisitar(caminho: string, token?: string, dados?: object, base = origem(process.env.NEXT_PUBLIC_CLOUD_API_URL)): Promise<unknown> {
  let resposta: Response;
  try {
    resposta = await fetch(`${base}${caminho}`, { method: dados ? "POST" : "GET", headers: { ...(dados ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(dados ? { body: JSON.stringify(dados) } : {}), cache: "no-store", redirect: "error" });
  } catch { throw new Error("Não foi possível conectar ao serviço. Confira a rede e tente novamente."); }
  const corpo: unknown = await resposta.json();
  if (!resposta.ok) throw new Error(typeof corpo === "object" && corpo !== null && "erro" in corpo && typeof corpo.erro === "string" ? corpo.erro : "Não foi possível completar a solicitação.");
  return corpo;
}
function ehRegistro(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v); }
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
  async function entrar(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setErro(""); setOcupado(true);
    try {
      const login = await requisitar("/api/v1/auth/login", undefined, { email, senha, ...(entidade.trim() ? { tenant_slug: entidade.trim() } : {}) });
      if (!ehRegistro(login) || typeof login.token !== "string") throw new Error("Resposta de acesso inválida.");
      const lista = lerLista(await requisitar("/api/v1/rodeios", login.token));
      setSenha(""); setRodeios(lista); setId(lista[0]?.id ?? ""); tokenAtual.current = login.token; setToken(login.token);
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
      const hub = origem(process.env.NEXT_PUBLIC_HUB_API_URL, true);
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
      const hub = origem(process.env.NEXT_PUBLIC_HUB_API_URL, true);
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
  function sair() { tokenAtual.current = ""; setToken(""); setRodeios([]); setId(""); setEstado(null); setSenha(""); setErro(""); setMensagem(""); setOcupado(false); }
  return <><header className="topo"><div className="marca"><strong>Gestão Campeira</strong><span>Organização de rodeios</span></div>{token && <button className="sair" onClick={sair}><LogOut size={19} aria-hidden /> Sair</button>}</header>
    <div className="estrutura"><aside className="lateral"><div className="nav-ativo"><ClipboardCheck size={21} aria-hidden /> Pré-voo do rodeio</div></aside><main>
      <div className="titulo"><ClipboardCheck aria-hidden size={44} /><div><h1>Pré-voo do rodeio</h1><p>Checklist técnico antes da abertura do evento.</p></div></div>
      {!token ? <section className="entrada" aria-labelledby="acesso"><h2 id="acesso">Acesso da organização</h2><p>Entre com seu e-mail e senha para consultar os rodeios da sua entidade.</p><form onSubmit={entrar}><label>E-mail<input type="email" autoComplete="username" value={email} onChange={e => setEmail(e.target.value)} required /></label><label>Identificador da entidade (opcional)<input value={entidade} onChange={e => setEntidade(e.target.value)} autoComplete="organization" /></label><label>Senha<input type="password" autoComplete="current-password" value={senha} onChange={e => setSenha(e.target.value)} required /></label><button className="principal" disabled={ocupado}>{ocupado ? "Entrando…" : "Entrar"}</button></form></section> : <>
      <div className="seletor"><label htmlFor="rodeio">Rodeio:</label><select id="rodeio" value={id} onChange={e => { setEstado(null); setMensagem(""); setId(e.target.value); }} disabled={!rodeios.length || ocupado}><option value="">Selecione um rodeio</option>{rodeios.map(r => <option key={r.id} value={r.id}>{r.nome}</option>)}</select><button className="secundario" disabled={!id || ocupado} onClick={() => setRevisao(n => n + 1)}><RefreshCw size={19} aria-hidden /> Atualizar checklist</button></div>
      {id && <div className="acoes"><button className="principal" disabled={!estado || estado.aprovado || ocupado} onClick={() => void coletar()}>{ocupado ? "Aguarde…" : "Testar banco e ensaio"}</button><p>Executa cinco armadas em banco isolado e confere a exportação de contingência.</p></div>}
      {mensagem && <p className="sucesso" role="status">{mensagem}</p>}
      {!rodeios.length && <p className="vazio">Nenhum rodeio encontrado para sua entidade.</p>}
      {id && <section className="lista" aria-label="Verificações do pré-voo">{itens.map(({ campo, titulo, descricao, Icone }) => { const status = estado ? (estado.checklist?.[campo] === 1 ? "Registrado" : "Pendente") : "Aguardando consulta"; return <div className="linha" key={campo}><span className="icone"><Icone size={26} aria-hidden /></span><div className="texto"><h2>{titulo}</h2><p>{descricao}</p></div><span className={`status ${status === "Registrado" ? "ok" : "pendente"}`}>{status}</span></div>; })}</section>}
      {id && <section className="impressora"><h2>Teste da impressora</h2><p>Envie um ticket de teste e confirme o código que aparecer no papel.</p>
        <button className="secundario" disabled={!estado || estado.aprovado || ocupado || ticketInvalido || estado.checklist?.check_banco_wal_ok !== 1 || estado.checklist?.check_ensaio_5_armadas_ok !== 1} onClick={() => void testarImpressora()}><Printer size={19} aria-hidden /> {ticket ? "Consultar envio do ticket" : "Imprimir ticket de teste"}</button>
        {envio === "ENVIADO" && <p>O Hub enviou o ticket. Confira a impressão e informe o código abaixo.</p>}
        {envio === "PREVIA" && <p>O Hub está em pré-visualização; nenhuma impressão física foi comprovada.</p>}
        {(envio === "INCERTO" || envio === "EM_ENVIO") && <p>O resultado do envio é incerto. Confira a impressora: o ticket pode ter sido impresso. Consultar o envio não imprime novamente.</p>}
        {envio === "ENVIADO" && prova && <form onSubmit={confirmarImpressora} className="confirmar"><label>Código impresso<input value={codigo} onChange={e => setCodigo(e.target.value.toUpperCase())} pattern="PV-[0-9A-Fa-f]{16}" placeholder="PV-0000000000000000" required /></label><button className="principal" disabled={ocupado}>Confirmar ticket</button></form>}
        {ticket && <div className="novo-ticket"><label><input type="checkbox" checked={conferiu} onChange={e => setConferiu(e.target.checked)} /> Conferi a impressora e quero preparar outro teste.</label><button className="secundario" disabled={!conferiu || ocupado} onClick={() => void novoTicket()}>Preparar novo teste</button></div>}
      </section>}
      {id && <section className="rodape"><div><h2>{!estado ? "Aguardando consulta do pré-voo" : estado.aprovado ? "Pré-voo registrado como aprovado" : "Pré-voo ainda não aprovado"}</h2><p>A liberação depende da conferência dos seis itens e da aprovação responsável.</p></div><button className="liberar" disabled>Liberar rodeio</button></section>}
      </>}
      {erro && <p className="erro" role="alert">{erro}</p>}
    </main></div></>;
}
