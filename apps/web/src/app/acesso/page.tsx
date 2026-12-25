"use client";

import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useRouter } from "next/navigation";
import { v7 } from "uuid";
import { linkConsultadoSchema, linkUsadoSchema, senhaNovaSchema } from "@gestao-campeira/contracts";
import type { LinkConsultado } from "@gestao-campeira/contracts";
import { ErroHttp, requisitar } from "../../lib/api";
import { NOME_PAPEL, quando } from "../../lib/painel";
import type { Papel } from "../../lib/painel";
import { passarSessao } from "../../lib/sessao-recente";
import { entrar } from "../acesso-nuvem";

const ENTRADAS: Partial<Record<Papel, string>> = { SUPER_ADMIN: "/plataforma", PATRAO: "/painel/cadastro", DIRETOR_CAMPEIRO: "/painel/cadastro", TESOUREIRO: "/painel/cadastro" };
const PAPEIS: readonly Papel[] = ["SUPER_ADMIN", "PATRAO", "DIRETOR_CAMPEIRO", "TESOUREIRO"];
const SEM_CODIGO = "Abra o link inteiro que você recebeu, do começo ao fim. Se ele foi cortado na mensagem, peça outro.";
type Situacao = { tipo: "LENDO" } | { tipo: "RECUSADO"; mensagem: string } | { tipo: "SEM_REDE"; mensagem: string } | { tipo: "ABERTO"; link: LinkConsultado } | { tipo: "GRAVADA"; destino: string; motivo: string };
const mensagemDe = (falha: unknown) => falha instanceof Error ? falha.message : "Não foi possível abrir o link.";
/** Recusa que não muda se a pessoa tentar de novo. Limite de tentativas e queda do serviço passam sozinhos. */
const definitiva = (falha: unknown) => falha instanceof ErroHttp && falha.status < 500 && falha.status !== 429 && falha.status !== 408;

function CriarSenha({ link, codigo, aoGravar, aoRecusar }: { link: LinkConsultado; codigo: string; aoGravar: (senha: string) => Promise<void>; aoRecusar: (mensagem: string) => void }) {
  const [senha, setSenha] = useState(""), [visivel, setVisivel] = useState(false), [erro, setErro] = useState(""), [ocupado, setOcupado] = useState(false);
  const campo = useRef<HTMLInputElement>(null), pedido = useRef({ senha: "", id: "" });
  useEffect(() => { campo.current?.focus(); }, []);
  async function gravar(evento: FormEvent) {
    evento.preventDefault();
    if (ocupado) return;
    const conferida = senhaNovaSchema.safeParse(senha);
    if (!conferida.success) { setErro(conferida.error.issues[0]?.message ?? "Confira a senha."); campo.current?.focus(); return; }
    // Sem resposta, tentar de novo com a mesma senha repete o mesmo pedido: o serviço reconhece e não recusa o link como já usado.
    if (pedido.current.senha !== senha) pedido.current = { senha, id: v7() };
    setErro(""); setOcupado(true);
    try {
      linkUsadoSchema.parse(await requisitar("/api/v1/acesso/usar", undefined, { client_mutation_id: pedido.current.id, codigo, senha }, undefined, AbortSignal.timeout(15_000)));
      await aoGravar(senha);
    } catch (falha) {
      if (falha instanceof ErroHttp && [404, 410].includes(falha.status)) aoRecusar(falha.message);
      else { setOcupado(false); setErro(definitiva(falha) || (falha instanceof ErroHttp && falha.status === 429) ? mensagemDe(falha) : "Não sabemos se a senha foi gravada. Confira a internet e toque de novo, com a mesma senha: repetir é seguro."); }
    }
  }
  return <form className="acesso-nuvem" aria-label="Criar a senha" noValidate onSubmit={gravar}>
    <label>Seu e-mail de entrada<input type="email" autoComplete="username" value={link.email} readOnly /></label>
    <label>Senha nova<input ref={campo} type={visivel ? "text" : "password"} autoComplete="new-password" aria-describedby="regra-senha" aria-invalid={erro ? true : undefined} value={senha} readOnly={ocupado} onChange={(evento) => { setSenha(evento.target.value); setErro(""); }} /></label>
    <p id="regra-senha" className="dica">Pelo menos 10 caracteres. Uma frase curta é fácil de lembrar.</p>
    <label className="marcar"><input type="checkbox" checked={visivel} onChange={(evento) => setVisivel(evento.target.checked)} />Mostrar a senha</label>
    {erro && <p className="alerta" role="alert">{erro}</p>}<button className="principal" disabled={ocupado}>{ocupado ? "Gravando…" : "Gravar a senha e entrar"}</button></form>;
}

/** O código vem depois do `#`, que o navegador não manda a servidor nenhum. Só esta página o lê. */
export default function PaginaAcesso() {
  const navegar = useRouter(), [codigo, setCodigo] = useState<string | null>(null), [situacao, setSituacao] = useState<Situacao>({ tipo: "LENDO" }), [tentativa, setTentativa] = useState(0);
  useEffect(() => {
    const ler = () => setCodigo(window.location.hash.slice(1));
    ler(); window.addEventListener("hashchange", ler);
    return () => window.removeEventListener("hashchange", ler);
  }, []);
  useEffect(() => {
    if (codigo === null) return;
    if (!codigo) { setSituacao({ tipo: "RECUSADO", mensagem: SEM_CODIGO }); return; }
    const controle = new AbortController(), limite = setTimeout(() => controle.abort(), 10_000);
    let encerrado = false;
    setSituacao({ tipo: "LENDO" });
    requisitar("/api/v1/acesso/consultar", undefined, { codigo }, undefined, controle.signal).then((corpo) => { if (!encerrado) setSituacao({ tipo: "ABERTO", link: linkConsultadoSchema.parse(corpo) }); })
      .catch((falha: unknown) => { if (!encerrado) setSituacao({ tipo: definitiva(falha) ? "RECUSADO" : "SEM_REDE", mensagem: mensagemDe(falha) }); }).finally(() => clearTimeout(limite));
    return () => { encerrado = true; clearTimeout(limite); controle.abort(); };
  }, [codigo, tentativa]);

  async function gravada({ email, papel }: LinkConsultado, senha: string) {
    // O código já não vale. Sai do endereço para ninguém guardar um link morto.
    window.history.replaceState(null, "", window.location.pathname);
    const destino = ENTRADAS[papel];
    if (!destino) { setSituacao({ tipo: "GRAVADA", destino: "/painel", motivo: "" }); return; }
    try { passarSessao(await entrar(email, senha, "", { papeis: PAPEIS, recusa: "Entre com a senha que você acabou de criar." })); navegar.replace(destino); }
    catch (falha) { setSituacao({ tipo: "GRAVADA", destino, motivo: mensagemDe(falha) }); }
  }
  const novo = situacao.tipo === "ABERTO" && situacao.link.tipo === "CONVITE";
  return <main className="terminal painel terminal-acesso"><h1>{situacao.tipo === "GRAVADA" ? "Senha gravada" : novo ? "Seu acesso ao GestãoCampeira" : "Criar a senha"}</h1>
    <p className="desenvolvimento">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
    {situacao.tipo === "LENDO" && <p role="status">Abrindo o seu link…</p>}
    {situacao.tipo === "RECUSADO" && <><p className="alerta" role="alert">{situacao.mensagem}</p><p>Quem é da equipe pede um link novo ao patrão. O patrão pede à administração do sistema.</p><p><a href="/painel">Já tenho senha, quero entrar</a></p></>}
    {situacao.tipo === "SEM_REDE" && <><p className="alerta" role="alert">{situacao.mensagem}</p><button type="button" className="principal" onClick={() => setTentativa(tentativa + 1)}>Tentar de novo</button></>}
    {situacao.tipo === "ABERTO" && codigo && <><p><strong>{situacao.link.nome}</strong>, {novo ? "falta só criar a sua senha para entrar" : "crie uma senha nova. A anterior para de valer"}. Sua função em <strong>{situacao.link.entidade}</strong>: {NOME_PAPEL[situacao.link.papel]}.</p>
      <CriarSenha link={situacao.link} codigo={codigo} aoGravar={(senha) => gravada(situacao.link, senha)} aoRecusar={(mensagem) => setSituacao({ tipo: "RECUSADO", mensagem })} />
      <p className="dica validade">Este link vale até {quando(situacao.link.expira_em)}.</p></>}
    {situacao.tipo === "GRAVADA" && <><p role="status">A sua senha já vale.{situacao.motivo && ` Só não deu para entrar agora: ${situacao.motivo}`}</p><p><a href={situacao.destino}>Entrar no sistema</a></p></>}
  </main>;
}
