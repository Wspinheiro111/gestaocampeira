"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
import { v7, validate, version } from "uuid";
import { entrarComPin } from "../../../lib/acesso-pin";
import { ehRegistro, origemDoHub, requisitar } from "../../../lib/api";
import { medirAmbiente } from "../../../lib/ambiente-jurado";
import type { AmbienteJurado } from "../../../lib/ambiente-jurado";
import { SoNoParque } from "../../so-no-parque";

const medidas: { campo: keyof AmbienteJurado; titulo: string }[] = [
  { campo: "contexto_seguro", titulo: "Conexão segura" }, { campo: "service_worker", titulo: "Service Worker" }, { campo: "armazenamento_local", titulo: "Armazenamento do aparelho" },
];

function TelaConexao() {
  const { canchaId } = useParams<{ canchaId: string }>();
  const rodeio = useSearchParams().get("rodeio") ?? "";
  const [pin, setPin] = useState(""); const [codigo, setCodigo] = useState(""); const [erro, setErro] = useState(""); const [ocupado, setOcupado] = useState(false);
  const [conectado, setConectado] = useState(false); const [ambiente, setAmbiente] = useState<AmbienteJurado | null>(null); const socketAtual = useRef<Socket | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ativa = useRef(true);
  useEffect(() => { ativa.current = true; return () => { ativa.current = false; if (timer.current) clearTimeout(timer.current); socketAtual.current?.disconnect(); socketAtual.current = null; }; }, []);
  const uuid = (v: string) => validate(v) && version(v) === 7;
  async function conectar(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setErro(""); setCodigo(""); setConectado(false); setAmbiente(null); setOcupado(true);
    if (timer.current) clearTimeout(timer.current); timer.current = null; socketAtual.current?.disconnect(); socketAtual.current = null;
    try {
      if (!uuid(rodeio) || !uuid(canchaId)) throw new Error("O endereço da cancha está incompleto. Peça à organização um novo link.");
      const hub = origemDoHub();
      const identidade = await requisitar("/api/v1/preflight/identidade", undefined, undefined, hub);
      if (!ativa.current) return;
      if (!ehRegistro(identidade) || typeof identidade.hub_device_id !== "string") throw new Error("Identidade do Hub inválida.");
      const login = await entrarComPin(rodeio, pin);
      if (!ativa.current) return;
      setPin("");
      if (!ehRegistro(login) || typeof login.token !== "string" || !["JUIZ", "JUIZ_CHEFE"].includes(String(login.papel))) throw new Error("Este PIN não pertence a um jurado autorizado.");
      const sessao = await requisitar(`/api/v1/rodeios/${encodeURIComponent(rodeio)}/preflight/sessao-jurado`, login.token, { client_mutation_id: v7(), cancha_id: canchaId });
      if (!ativa.current) return;
      if (!ehRegistro(sessao) || !ehRegistro(sessao.conteudo) || sessao.conteudo.hub_device_id !== identidade.hub_device_id || sessao.conteudo.rodeio_id !== rodeio || sessao.conteudo.cancha_id !== canchaId || typeof sessao.assinatura !== "string") throw new Error("A sessão não corresponde a esta cancha e a este Hub.");
      // A medida vem antes da conexão para não gastar o prazo do código.
      const medido = await medirAmbiente();
      if (!ativa.current) return;
      setAmbiente(medido);
      const socket = io(`${hub}/preflight`, { auth: { sessao }, transports: ["websocket"], reconnection: false, autoConnect: false });
      socketAtual.current = socket;
      socket.once("connect_error", () => { if (socketAtual.current === socket) { setErro("Não foi possível conectar ao Hub. Confira a rede e tente novamente."); setOcupado(false); } });
      socket.once("disconnect", () => { if (socketAtual.current === socket) { if (timer.current) clearTimeout(timer.current); timer.current = null; setCodigo(""); setConectado(false); setOcupado(false); setErro("A conexão foi encerrada. Entre novamente para gerar outro código."); } });
      socket.once("connect", () => { void (async () => {
        try {
          const resposta: unknown = await socket.timeout(5000).emitWithAck("preflight:ping", medido);
          if (!ehRegistro(resposta) || resposta.ok !== true || typeof resposta.codigo !== "string" || !/^TC-[0-9A-F]{16}$/.test(resposta.codigo) || !socket.connected) throw new Error("O Hub não confirmou o teste de conexão.");
          if (socketAtual.current === socket) {
            setCodigo(resposta.codigo); setConectado(true); setOcupado(false);
            // O Hub aceita pings de até 60 segundos; reserve tempo para a comunicação de rede.
            timer.current = setTimeout(() => { if (socketAtual.current === socket) { socketAtual.current = null; socket.disconnect(); setCodigo(""); setConectado(false); setErro("O código expirou. Entre novamente para gerar outro."); } }, 55_000);
          }
        } catch { socket.disconnect(); if (socketAtual.current === socket) { setErro("O Hub não confirmou o teste de conexão."); setOcupado(false); } }
      })(); });
      socket.connect();
    } catch (e) { if (ativa.current) { setPin(""); setErro(e instanceof Error ? e.message : "Não foi possível conectar o jurado."); setOcupado(false); } }
  }
  return <main className="jurado"><h1>Teste do tablet do jurado</h1><p>Conecte este aparelho à rede do rodeio. O código deve ser informado à organização.</p>
    <p className="jurado-aviso">Esta tela só testa o aparelho; ela não registra armadas.</p>
    {uuid(canchaId) && uuid(rodeio) && <p><a href={`/jurado/${encodeURIComponent(canchaId)}/operacao?rodeio=${encodeURIComponent(rodeio)}`}>Abrir terminal do jurado</a></p>}
    {conectado ? <section className="jurado-codigo" aria-live="polite"><h2>Conectado ao Hub</h2><p>Mostre este código à organização:</p><strong>{codigo}</strong><p>Mantenha esta tela aberta e confirme em menos de um minuto. Após a expiração, conecte novamente.</p><button onClick={() => { if (timer.current) clearTimeout(timer.current); timer.current = null; socketAtual.current?.disconnect(); socketAtual.current = null; setConectado(false); setCodigo(""); setErro(""); }}>Encerrar conexão</button></section> :
      <SoNoParque><form onSubmit={conectar}><label>PIN do jurado<input type="password" inputMode="numeric" autoComplete="off" pattern="[0-9]{6}" maxLength={6} value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, ""))} required /></label><button disabled={ocupado}>{ocupado ? "Conectando…" : "Conectar ao Hub"}</button></form></SoNoParque>}
    {ambiente && <section aria-label="Testes deste aparelho"><h2>Testes deste aparelho</h2><ul>{medidas.map(({ campo, titulo }) => <li key={campo}>{titulo}: <strong>{ambiente[campo] ? "funcionando" : "não funcionou"}</strong></li>)}</ul>
      {!Object.values(ambiente).every(Boolean) && <p>Sem os três itens o aparelho não lança armadas com a rede fora do ar. Abra o link pelo endereço HTTPS do rodeio, em um navegador atualizado e fora da navegação anônima.</p>}</section>}
    {erro && <p className="jurado-erro" role="alert">{erro}</p>}
  </main>;
}
export default function Jurado() { return <Suspense fallback={<main className="jurado">Carregando…</main>}><TelaConexao /></Suspense>; }
