"use client";

import { createContext, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { v7 } from "uuid";
import type { z } from "zod";
import { errosDosCampos, iguais } from "../../../lib/cadastro";
import type { Conferida, Erros } from "../../../lib/cadastro";
import { usarRascunho } from "../../rascunho";
import { usarTerminal } from "../../terminal";
import { MOTIVO_MINIMO } from "../assinatura";

type Recusa = { erros: Erros; recusa: string };
const SEM_RECUSA: Recusa = { erros: {}, recusa: "" };
export type EstadoFormulario = {
  erros: Erros; recusa: string; alterado: boolean;
  /** Cresce a cada tentativa de salvar: é o sinal para levar o foco ao primeiro campo com problema. */
  tentativa: number;
  /** Outra pessoa gravou este cadastro enquanto ele estava sendo alterado aqui. */
  divergiu: boolean; carregarGravado: () => void;
  motivo: { pede: boolean; valor: string; mudar: (texto: string) => void };
};

/**
 * Um formulário de cadastro. `gravado` é o que o serviço tem agora; `base`, o que estava gravado quando a pessoa começou a mexer.
 * A versão enviada é sempre a de `base`: assim o serviço percebe se outra pessoa alterou no meio do caminho e nada é sobrescrito.
 */
export function usarFormulario<G, F extends object, D>({ gravado, montar, ler, exigeMotivo, maisNovo }: {
  gravado: G; montar: (gravado: G) => F; ler: (valores: F) => Conferida<D>;
  exigeMotivo?: (gravado: G, dados: D) => boolean; maisNovo?: (gravado: G, base: G) => boolean;
}) {
  const { enviar } = usarTerminal();
  const [base, setBase] = useState(gravado), [inicial, setInicial] = useState(() => montar(gravado)), [valores, setValores] = useState(inicial);
  const [tentativa, setTentativa] = useState(0), [servico, setServico] = useState(SEM_RECUSA), [motivo, setMotivo] = useState("");
  const conferida = useMemo(() => ler(valores), [ler, valores]), alterado = useMemo(() => !iguais(valores, inicial), [valores, inicial]);
  const pede = (conferida.dados !== null && exigeMotivo?.(base, conferida.dados) === true) || servico.erros.motivo !== undefined, curto = pede && motivo.trim().length < MOTIVO_MINIMO;
  const novidade = maisNovo?.(gravado, base) === true;
  usarRascunho(alterado);

  function adotar(novo: G) { const montado = montar(novo); setBase(novo); setInicial(montado); setValores(montado); setTentativa(0); setServico(SEM_RECUSA); setMotivo(""); }
  // Sem nada digitado, a tela acompanha o que está gravado. Com mudança em curso, quem digita é que decide.
  useEffect(() => { if (novidade && !alterado) adotar(gravado); });

  function mudar(parte: Partial<F>) { setValores((anterior) => ({ ...anterior, ...parte })); setServico(SEM_RECUSA); }
  /** Confere aqui antes de enviar. O serviço confere tudo de novo e o que ele recusar aparece no mesmo campo. */
  function salvar<T>(pedido: (dados: D, base: G) => { caminho: string; descricao: string; corpo: object; resposta: z.ZodType<T>; prefixo?: string; limiteMs?: number }, aoSalvar: (resposta: T) => void) {
    setTentativa((anterior) => anterior + 1);
    if (conferida.dados === null || curto) return;
    const { corpo, prefixo, ...resto } = pedido(conferida.dados, base);
    setServico(SEM_RECUSA);
    enviar({ ...resto, corpo: { client_mutation_id: v7(), ...corpo, ...(pede ? { motivo: motivo.trim() } : {}) } }, (resposta) => {
      if (resposta.tipo === "CONFIRMADO") { aoSalvar(resposta.dados); return; }
      setServico({ erros: errosDosCampos(resposta.campos, prefixo), recusa: resposta.mensagem }); setTentativa((anterior) => anterior + 1);
    });
  }
  const { motivo: motivoRecusado, ...recusados } = servico.erros;
  const erros: Erros = { ...(tentativa ? conferida.erros : {}), ...recusados, ...(tentativa && curto ? { motivo: motivoRecusado ?? `Explique em pelo menos ${MOTIVO_MINIMO} letras.` } : {}) };
  const estado: EstadoFormulario = { erros, recusa: servico.recusa, alterado, tentativa, divergiu: novidade && alterado, carregarGravado: () => adotar(gravado), motivo: { pede, valor: motivo, mudar: setMotivo } };
  return { estado, valores, base, dados: conferida.dados, mudar, adotar, salvar };
}

const ErrosContexto = createContext<Erros>({});

/** Moldura comum: aviso de divergência, erros que não têm campo à vista, motivo e botões. Leva o foco ao primeiro campo recusado. */
export function Formulario({ rotulo, estado, botao, editavel = true, impedido = false, motivoTexto = "Motivo da mudança", motivoExemplo = "Explique para quem for conferir depois", aoSalvar, aoVoltar, antesDosBotoes, children }: {
  rotulo: string; estado: EstadoFormulario; botao: string; editavel?: boolean; impedido?: boolean; motivoTexto?: string; motivoExemplo?: string;
  aoSalvar: () => void; aoVoltar?: () => void; antesDosBotoes?: ReactNode; children: ReactNode;
}) {
  const { ocupado, conectado } = usarTerminal(), { erros, recusa, tentativa, divergiu, carregarGravado, motivo } = estado;
  const quadro = useRef<HTMLFormElement>(null), [semCampo, setSemCampo] = useState<readonly string[]>([]);
  useEffect(() => {
    const visiveis = new Set(Array.from(quadro.current?.querySelectorAll<HTMLElement>("[data-erro]") ?? [], ({ dataset }) => dataset.erro));
    const soltos = Object.entries(erros).filter(([caminho]) => !visiveis.has(caminho)).map(([, mensagem]) => mensagem);
    setSemCampo((anteriores) => iguais(anteriores, soltos) ? anteriores : soltos);
  });
  useEffect(() => { if (tentativa) quadro.current?.querySelector<HTMLElement>('[aria-invalid="true"], .alerta[tabindex]')?.focus(); }, [tentativa]);
  const quantos = Object.keys(erros).length;
  return <form ref={quadro} className="formulario" aria-label={rotulo} noValidate onSubmit={(evento) => { evento.preventDefault(); if (editavel && !ocupado && conectado && !impedido) aoSalvar(); }}>
    {divergiu && <div className="aviso-comissao" role="alert"><p>Outra pessoa alterou este cadastro enquanto você mexia nele. Salvar agora será recusado, para não apagar a mudança dela.</p><button type="button" disabled={ocupado} onClick={carregarGravado}>Carregar o que está gravado e perder o que digitei</button></div>}
    <ErrosContexto.Provider value={erros}><fieldset className={editavel ? "conjunto" : "conjunto somente-leitura"} disabled={!editavel || ocupado}>{children}
      {editavel && motivo.pede && <Texto rotulo={motivoTexto} caminho="motivo" valor={motivo.valor} aoMudar={motivo.mudar} maxLength={1000} placeholder={motivoExemplo} dica="Fica na auditoria com o seu nome." largo />}</fieldset></ErrosContexto.Provider>
    {editavel && <>{antesDosBotoes}
      {(recusa || semCampo.length > 0) && <div className="alerta" role="alert" tabIndex={-1}>{recusa && <p>{recusa}</p>}{semCampo.length > 0 && <ul>{semCampo.map((mensagem) => <li key={mensagem}>{mensagem}</li>)}</ul>}</div>}
      {!recusa && quantos > semCampo.length && <p className="alerta" role="alert">{quantos === 1 ? "Falta corrigir 1 campo." : `Faltam corrigir ${quantos} campos.`}</p>}
      <div className="botoes"><button className="principal" disabled={ocupado || !conectado || impedido}>{ocupado ? "Salvando…" : botao}</button>{aoVoltar && <button type="button" className="link" disabled={ocupado} onClick={aoVoltar}>Voltar sem salvar</button>}</div></>}
  </form>;
}

type Campo = { rotulo: string; caminho: string; dica?: ReactNode; largo?: boolean };
function usarCampo(caminho: string, dica: ReactNode) {
  const erro = useContext(ErrosContexto)[caminho], id = useId(), descricao = [dica ? `${id}-dica` : "", erro ? `${id}-erro` : ""].filter(Boolean).join(" ");
  return { propriedades: { id, name: caminho, "aria-invalid": erro ? true : undefined, "aria-describedby": descricao || undefined },
    mensagens: <>{dica && <p id={`${id}-dica`} className="dica">{dica}</p>}{erro && <p id={`${id}-erro`} className="erro-campo" data-erro={caminho}>{erro}</p>}</> };
}
type TextoCampo = Campo & { valor: string; aoMudar: (texto: string) => void; tipo?: "text" | "email" | "password"; numerico?: "numeric" | "decimal"; curto?: boolean; oculto?: boolean; maxLength?: number; placeholder?: string; autoComplete?: string; autoFocus?: boolean; readOnly?: boolean; autoCapitalize?: "none" | "characters" | "words" };
export function Texto({ rotulo, caminho, dica, largo = false, valor, aoMudar, tipo = "text", numerico, curto = false, oculto = false, ...resto }: TextoCampo) {
  const { propriedades, mensagens } = usarCampo(caminho, dica);
  return <div className={`campo${largo ? " campo-largo" : ""}${curto ? " campo-curto" : ""}`}><label htmlFor={propriedades.id} className={oculto ? "oculto" : undefined}>{rotulo}</label>
    <input type={tipo} autoComplete="off" inputMode={numerico} value={valor} onChange={(evento) => aoMudar(evento.target.value)} {...resto} {...propriedades} />{mensagens}</div>;
}
export function Escolha<V extends string>({ rotulo, caminho, dica, largo = false, valor, opcoes, aoMudar, oculto = false, curto = false, travado = false }: Campo & { valor: V; opcoes: readonly (readonly [V, string])[]; aoMudar: (valor: V) => void; oculto?: boolean; curto?: boolean; travado?: boolean }) {
  const { propriedades, mensagens } = usarCampo(caminho, dica);
  return <div className={`campo${largo ? " campo-largo" : ""}${curto ? " campo-curto" : ""}`}><label htmlFor={propriedades.id} className={oculto ? "oculto" : undefined}>{rotulo}</label>
    <select value={valor} disabled={travado} onChange={(evento) => { const nova = opcoes.find(([opcao]) => opcao === evento.target.value); if (nova) aoMudar(nova[0]); }} {...propriedades}>{opcoes.map(([opcao, nome]) => <option key={opcao} value={opcao}>{nome}</option>)}</select>{mensagens}</div>;
}
export function Marcar({ rotulo, dica, caminho = "", marcado, aoMudar }: { rotulo: string; dica?: ReactNode; caminho?: string; marcado: boolean; aoMudar: (marcado: boolean) => void }) {
  const { propriedades, mensagens } = usarCampo(caminho, dica);
  return <div className="campo campo-largo"><label className="marcar"><input type="checkbox" checked={marcado} onChange={(evento) => aoMudar(evento.target.checked)} {...propriedades} />{rotulo}</label>{mensagens}</div>;
}
/** Poucas opções, todas à vista com o que cada uma significa. */
export function Opcoes<V extends string>({ rotulo, caminho, valor, opcoes, aoMudar, travado = false }: { rotulo: string; caminho: string; valor: V; opcoes: readonly { valor: V; nome: string; texto?: string }[]; aoMudar: (valor: V) => void; travado?: boolean }) {
  const { propriedades: { id, ...resto }, mensagens } = usarCampo(caminho, undefined);
  return <div className="campo campo-largo"><fieldset className="opcoes" disabled={travado}><legend>{rotulo}</legend>{opcoes.map((opcao) => <label key={opcao.valor}><input type="radio" {...resto} name={id} value={opcao.valor} checked={valor === opcao.valor} onChange={() => aoMudar(opcao.valor)} /><span>{opcao.nome}{opcao.texto && <small>{opcao.texto}</small>}</span></label>)}</fieldset>{mensagens}</div>;
}
/** Recusa que é do conjunto, como faixas que se cruzam, e não de um campo só. */
export function ErroDe({ caminho }: { caminho: string }) {
  const erro = useContext(ErrosContexto)[caminho];
  return erro ? <p className="erro-campo campo-largo" data-erro={caminho}>{erro}</p> : null;
}
export function Secao({ titulo, texto, children }: { titulo: string; texto?: ReactNode; children: ReactNode }) {
  return <section className="bloco secao" aria-label={titulo}><h3>{titulo}</h3>{texto && <p className="dica">{texto}</p>}<div className="grade">{children}</div></section>;
}
