"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ClipboardCheck, Database, FileText, LockKeyhole, Printer, RefreshCw, Tablet, Target, LogOut } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { v7 } from "uuid";

type Rodeio = { id: string; nome: string; data_inicio: string; status: string };
type Checklist = { check_banco_wal_ok: number; check_https_lan_ok: number; check_impressora_ok: number; check_tablet_jurado_ok: number; check_ensaio_5_armadas_ok: number; check_contingencia_pdf_ok: number };
type Estado = { aprovado: boolean; checklist: Checklist | null };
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
      {id && <section className="rodape"><div><h2>{!estado ? "Aguardando consulta do pré-voo" : estado.aprovado ? "Pré-voo registrado como aprovado" : "Pré-voo ainda não aprovado"}</h2><p>A liberação depende da conferência dos seis itens e da aprovação responsável.</p></div><button className="liberar" disabled>Liberar rodeio</button></section>}
      </>}
      {erro && <p className="erro" role="alert">{erro}</p>}
    </main></div></>;
}
