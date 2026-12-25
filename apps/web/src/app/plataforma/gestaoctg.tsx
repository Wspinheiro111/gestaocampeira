"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ctgsEncontradosSchema, gestaoctgSalvoSchema } from "@gestao-campeira/contracts";
import type { CtgEncontrado, GestaoCtg, LigacaoCtg } from "@gestao-campeira/contracts";
import { ErroHttp } from "../../lib/api";
import { listar } from "../../lib/cadastro";
import { lerBuscaCtg, mostrarCnpj } from "../../lib/entidade";
import { quando } from "../../lib/painel";
import { Formulario, usarFormulario } from "../painel/cadastro/formulario";
import { usarTerminal } from "../terminal";

/** O GestãoCTG só mostra patrão e laçador depois que o patrão libera lá. Vazio não quer dizer que o CTG não tem patrão. */
export const SEM_AUTORIZACAO = "O patrão deste CTG ainda não autorizou o Gestão Campeira no GestãoCTG. Por isso os patrões não aparecem e os laçadores não vêm. Peça para ele autorizar lá, em Configurações, Segurança.";
const SEM_BUSCA = "Digite o CNPJ do CTG ou o e-mail do patrão.";
/** Procura o CTG no GestãoCTG. Só lê: escolher um resultado ainda não grava nada. */
export function BuscaCtg({ inicial = "", botao, aoEscolher }: { inicial?: string; botao: string; aoEscolher: (ctg: CtgEncontrado) => void }) {
  const { consultar, conectado, ocupado } = usarTerminal(), id = useId(), campo = useRef<HTMLInputElement>(null), emCurso = useRef<AbortController | null>(null);
  const [texto, setTexto] = useState(inicial), [buscando, setBuscando] = useState(false), [achados, setAchados] = useState<readonly CtgEncontrado[]>([]), [aviso, setAviso] = useState("");
  useEffect(() => () => emCurso.current?.abort(), []);

  function mudar(novo: string) { emCurso.current?.abort(); emCurso.current = null; setTexto(novo); setAchados([]); setAviso(""); setBuscando(false); }
  async function buscar(evento: FormEvent) {
    evento.preventDefault();
    if (buscando || ocupado || !conectado) return;
    const por = lerBuscaCtg(texto);
    setAchados([]); setAviso("");
    if (!por) { setAviso(texto.trim() ? "Confira o CNPJ ou o e-mail digitado." : SEM_BUSCA); campo.current?.focus(); return; }
    // O serviço espera o GestãoCTG por até quinze segundos antes de desistir.
    const meu = new AbortController(), limite = setTimeout(() => meu.abort(), 20_000), vale = () => emCurso.current === meu;
    emCurso.current = meu; setBuscando(true);
    try {
      const { ctgs } = await consultar("/api/v1/plataforma/gestaoctg/busca", ctgsEncontradosSchema, meu.signal, por);
      if (!vale()) return;
      setAchados(ctgs);
      if (!ctgs.length) setAviso("cnpj" in por ? "Nenhum CTG ativo com esse CNPJ no GestãoCTG. Lá o CNPJ pode estar em branco: tente o e-mail do patrão." : "Nenhum CTG ativo com esse e-mail de patrão no GestãoCTG. Tente o CNPJ.");
    } catch (falha) { if (vale()) setAviso(falha instanceof ErroHttp ? falha.message : "A busca não respondeu. Tente de novo."); }
    finally { clearTimeout(limite); if (vale()) { emCurso.current = null; setBuscando(false); } }
  }
  return <div className="busca-ctg">
    <form role="search" aria-label="Procurar no GestãoCTG" noValidate onSubmit={(evento) => { void buscar(evento); }}><label htmlFor={`${id}-campo`}>CNPJ do CTG ou e-mail do patrão</label>
      <div className="busca-ctg-campo"><input ref={campo} id={`${id}-campo`} value={texto} maxLength={254} autoComplete="off" autoCapitalize="none" spellCheck={false} aria-describedby={`${id}-aviso`} onChange={(evento) => mudar(evento.target.value)} />
        <button disabled={buscando || ocupado || !conectado}>{buscando ? "Procurando…" : "Procurar"}</button></div></form>
    <p id={`${id}-aviso`} role="status" className={aviso ? "busca-aviso" : "dica"}>{aviso}</p>
    {achados.length > 0 && <ul aria-label="CTGs encontrados">{achados.map((ctg) => <li key={ctg.id} className="ficha"><div className="ficha-texto"><h4>{ctg.nome}</h4>
      <p>{[ctg.cidade && `${ctg.cidade}${ctg.uf ? ` (${ctg.uf})` : ""}`, ctg.cnpj && `CNPJ ${mostrarCnpj(ctg.cnpj)}`, ctg.patroes.length > 0 && `${ctg.patroes.length === 1 ? "patrão" : "patrões"}: ${listar(ctg.patroes.map(({ nome }) => nome))}`].filter(Boolean).join(" · ")}</p>
      {!ctg.autorizado && <p>{SEM_AUTORIZACAO}</p>}
      {ctg.ligado_a && <p>Já está ligado a <strong>{ctg.ligado_a}</strong>.</p>}</div>
      {!ctg.ligado_a && <button type="button" aria-label={`${botao}: ${ctg.nome}`} disabled={ocupado} onClick={() => aoEscolher(ctg)}>{botao}</button>}</li>)}</ul>}</div>;
}

const semCampos = () => ({}), nadaALer = () => ({ dados: {}, erros: {} }), sempre = () => true;
type Partes = { base: string; aoVoltar: () => void; aoSalvar: (texto: string) => void };
function Ligar({ base, cnpj, aoVoltar, aoSalvar }: Partes & { cnpj: string | null }) {
  const [ctg, setCtg] = useState<CtgEncontrado | null>(null), { estado, salvar } = usarFormulario({ gravado: null, montar: semCampos, ler: nadaALer, exigeMotivo: sempre });
  if (!ctg) return <><BuscaCtg inicial={cnpj ? mostrarCnpj(cnpj) : ""} botao="Escolher" aoEscolher={setCtg} /><button type="button" className="link" onClick={aoVoltar}>Voltar sem ligar</button></>;
  return <Formulario rotulo="Ligar ao GestãoCTG" estado={estado} botao={`Ligar a ${ctg.nome}`} aoVoltar={() => setCtg(null)} motivoTexto="Motivo da ligação" motivoExemplo="O CTG já usa o GestãoCTG e pediu para aproveitar o cadastro"
    aoSalvar={() => salvar(() => ({ caminho: `${base}/gestaoctg/ligar`, descricao: "ligação com o GestãoCTG", corpo: { gestaoctg_id: ctg.id }, resposta: gestaoctgSalvoSchema }), () => aoSalvar(`Ligado a ${ctg.nome} no GestãoCTG.`))}>
    <p>No GestãoCTG: <strong>{ctg.nome}</strong>{ctg.cidade && `, ${ctg.cidade}`}. Confira se é o mesmo CTG: é de lá que virão os laçadores, se o patrão pedir.</p>{!ctg.autorizado && <p>{SEM_AUTORIZACAO}</p>}</Formulario>;
}
function Desligar({ base, ligacao, aoVoltar, aoSalvar }: Partes & { ligacao: LigacaoCtg }) {
  const { estado, salvar } = usarFormulario({ gravado: null, montar: semCampos, ler: nadaALer, exigeMotivo: sempre });
  return <Formulario rotulo="Desligar do GestãoCTG" estado={estado} botao="Desligar" aoVoltar={aoVoltar} motivoTexto="Motivo do desligamento" motivoExemplo="Ligado ao CTG errado"
    aoSalvar={() => salvar(() => ({ caminho: `${base}/gestaoctg/desligar`, descricao: "desligamento do GestãoCTG", corpo: {}, resposta: gestaoctgSalvoSchema }), () => aoSalvar("Desligado do GestãoCTG."))}>
    <p>{ligacao.lacadores ? "A lista de laçadores que veio de lá é apagada daqui. Quem já foi inscrito em um rodeio continua." : "Nada muda no GestãoCTG nem nos rodeios daqui."}</p></Formulario>;
}
/** A administração diz qual CTG é qual. Trazer os laçadores é decisão do patrão, na tela dele. */
export function LigacaoGestaoCtg({ base, cnpj, gestaoctg: { disponivel, ligacao }, aoSalvar }: { base: string; cnpj: string | null; gestaoctg: GestaoCtg; aoSalvar: (texto: string) => void }) {
  const [aberta, setAberta] = useState(false), partes = { base, aoVoltar: () => setAberta(false), aoSalvar: (texto: string) => { setAberta(false); aoSalvar(texto); } };
  if (!disponivel && !ligacao) return null;
  return <section className="bloco" aria-label="GestãoCTG"><h3>GestãoCTG</h3>
    {ligacao ? <p>Ligado a <strong>{ligacao.ctg}</strong> desde {quando(ligacao.ligado_em)}. {!ligacao.lacadores ? "O patrão ainda não pediu os laçadores de lá." : ligacao.lacadores.sem_autorizacao_desde ? "O patrão pediu os laçadores de lá, mas falta autorizar o Gestão Campeira no GestãoCTG, em Configurações, Segurança." : "O patrão pediu os laçadores de lá."}</p>
      : <p>O sistema em que o CTG cuida do quadro social. Com a ligação feita, o patrão pode trazer os laçadores para o balcão da secretaria.</p>}
    {aberta ? ligacao ? <Desligar {...partes} ligacao={ligacao} /> : <Ligar {...partes} cnpj={cnpj} />
      : <button type="button" onClick={() => setAberta(true)}>{ligacao ? "Desligar do GestãoCTG…" : "Ligar ao GestãoCTG…"}</button>}</section>;
}
