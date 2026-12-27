"use client";

import { useEffect, useRef, useState } from "react";
import { buscaEntidadesSchema } from "@gestao-campeira/contracts";
import type { EntidadeOpcao } from "@gestao-campeira/contracts";
import { requisitar } from "../../../../lib/api";
import { cpfFormatado, exigenciasDe, lerDataDigitada, mostrarData, somenteDigitos } from "../../../../lib/balcao-secretaria";
import type { Categoria, Integrante } from "../../../../lib/balcao-secretaria";
import { BlocoResponsavel } from "../../../bloco-responsavel";

export function CampoCpf({ rotulo, valor, aoMudar, automatico = "off" }: { rotulo: string; valor: string; aoMudar: (cpf: string) => void; automatico?: string }) {
  return <label>{rotulo}<input inputMode="numeric" autoComplete={automatico} placeholder="000.000.000-00" value={cpfFormatado(valor)} onChange={(evento) => aoMudar(somenteDigitos(evento.target.value).slice(0, 11))} /></label>;
}

type Propriedades = { indice: number; total: number; integrante: Integrante; categoria: Categoria | null; dataInicio: string; palavraCavalo: string; aoMudar: (novo: Integrante) => void; aoPalavra: (palavra: string) => void };
export function Lacador({ indice, total, integrante, categoria, dataInicio, palavraCavalo, aoMudar, aoPalavra }: Propriedades) {
  const mudar = (parte: Partial<Integrante>) => aoMudar({ ...integrante, ...parte }), exige = exigenciasDe(integrante, categoria, dataInicio, true);
  return <fieldset className="lacador"><legend>{total > 1 ? `Laçador ${indice + 1}` : "Laçador"}</legend>
    <CampoCpf rotulo="CPF" valor={integrante.cpf} aoMudar={(cpf) => mudar({ cpf })} />
    <label>Nome completo<input autoComplete="off" autoCapitalize="words" maxLength={200} value={integrante.nome} onChange={(evento) => mudar({ nome: evento.target.value })} /></label>
    <label>Data de nascimento<input inputMode="numeric" autoComplete="off" placeholder="dia/mês/ano" value={mostrarData(integrante.nascimento)} onChange={(evento) => mudar({ nascimento: lerDataDigitada(evento.target.value) })} /></label>
    {exige.genero && <label>Homem ou mulher<select value={integrante.genero} onChange={({ target: { value } }) => mudar({ genero: value === "M" || value === "F" ? value : "" })}><option value="">Escolha</option><option value="M">Homem</option><option value="F">Mulher</option></select></label>}
    <label>Cavalo (opcional)<input autoComplete="off" maxLength={200} value={integrante.cavalo} onChange={(evento) => mudar({ cavalo: evento.target.value })} /></label>
    {exige.responsavel && <><p className="nota">{exige.idade === null ? "Esta categoria pede a autorização do responsável legal." : `Com ${exige.idade} anos no início do rodeio, precisa da autorização do responsável legal.`}</p>
      <BlocoResponsavel prefixo={`responsavel-${indice}`} aceite="Sou o responsável legal, li e autorizo" responsavel={integrante.responsavel} aoMudar={(responsavel) => mudar({ responsavel })} /></>}
    <details><summary>Divide o cavalo com alguém de outra equipe?</summary><label>Palavra combinada<input autoComplete="off" maxLength={40} value={palavraCavalo} onChange={(evento) => aoPalavra(evento.target.value)} /></label>
      <p className="nota">Combinem uma palavra e escrevam a mesma nas duas inscrições da mesma prova. A ordem de chamada passa a respeitar o descanso do cavalo.</p></details>
  </fieldset>;
}

/** Diretório nacional de entidades. A busca só ajuda: quem não encontra a sua segue sem informar. */
export function CampoEntidade({ base, escolhida, aoEscolher }: { base: string; escolhida: EntidadeOpcao | null; aoEscolher: (entidade: EntidadeOpcao | null) => void }) {
  const [busca, setBusca] = useState(""), termo = busca.trim();
  const [resultado, setResultado] = useState<{ termo: string; entidades: EntidadeOpcao[] | null }>({ termo: "", entidades: null });
  useEffect(() => {
    if (termo.length < 3) return;
    const controle = new AbortController();
    const espera = setTimeout(() => {
      requisitar(`/api/v1/publico/entidades?busca=${encodeURIComponent(termo)}`, undefined, undefined, base, controle.signal)
        .then((dados) => { if (!controle.signal.aborted) setResultado({ termo, entidades: buscaEntidadesSchema.parse(dados).entidades }); })
        .catch(() => { if (!controle.signal.aborted) setResultado({ termo, entidades: null }); });
    }, 350);
    return () => { clearTimeout(espera); controle.abort(); };
  }, [base, termo]);
  if (escolhida) return <p className="entidade-escolhida"><span>CTG ou piquete</span><strong>{escolhida.nome}</strong> {escolhida.cidade_uf} <button type="button" className="link" onClick={() => { setBusca(""); aoEscolher(null); }}>Trocar</button></p>;
  const pronta = termo.length >= 3 && resultado.termo === termo;
  return <div className="entidade"><label>CTG ou piquete que a equipe representa (opcional)<input autoComplete="off" maxLength={80} value={busca} placeholder="Nome ou cidade" onChange={(evento) => setBusca(evento.target.value)} /></label>
    {pronta && (resultado.entidades?.length ? <ul aria-label="Entidades encontradas">{resultado.entidades.map((entidade) => <li key={entidade.id}><button type="button" onClick={() => aoEscolher(entidade)}><strong>{entidade.nome}</strong> {entidade.cidade_uf}</button></li>)}</ul>
      : <p className="nota" role="status">{resultado.entidades ? "Nenhuma entidade com esse nome no cadastro. Pode seguir sem informar." : "Não foi possível buscar agora. Pode seguir sem informar."}</p>)}
  </div>;
}

/** Código para ditar no balcão. Contraste máximo e letra do tamanho da tela, para ler no sol e de longe. */
export function CodigoGigante({ codigo, children }: { codigo: string; children: React.ReactNode }) {
  const quadro = useRef<HTMLElement>(null);
  // O formulário que estava aqui era mais alto: sem isto, o código poderia nascer fora da tela.
  useEffect(() => { quadro.current?.scrollIntoView({ block: "center" }); quadro.current?.focus({ preventScroll: true }); }, []);
  return <section ref={quadro} tabIndex={-1} className="codigo-gigante" aria-label="Código para a secretaria"><p>Diga este código na secretaria</p><strong aria-label={codigo.split("").join(" ")}>{codigo}</strong>{children}</section>;
}
