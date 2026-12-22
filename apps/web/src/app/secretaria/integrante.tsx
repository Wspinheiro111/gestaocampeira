"use client";

import { useEffect, useRef, useState } from "react";
import { TERMO_RESPONSAVEL, cpfSchema } from "@gestao-campeira/contracts";
import type { Balcao } from "@gestao-campeira/contracts";
import { cpfFormatado, dataBrasileira, exigenciasDe, integranteVazio, lerDataDigitada, mostrarData, somenteDigitos } from "../../lib/balcao-secretaria";
import type { Categoria, Integrante, Parceria, Responsavel } from "../../lib/balcao-secretaria";
import { BuscaPessoa } from "./busca-pessoa";

type Pessoa = { cpf: string; nome: string };

/** Laçadores diferentes no mesmo cavalo: o Hub passa a guardar o descanso do animal entre as duas equipes. */
export function CavaloCompartilhado({ pessoa, colegas, parceria, aoMudar }: { pessoa: Pessoa; colegas: readonly Pessoa[]; parceria: Parceria | undefined; aoMudar: (com: Pessoa | null) => void }) {
  const [aberto, setAberto] = useState(false);
  const abrir = useRef<HTMLButtonElement>(null), desistiu = useRef(false);
  useEffect(() => { if (!aberto && desistiu.current) { desistiu.current = false; abrir.current?.focus(); } }, [aberto]);
  if (parceria) return <p className="cavalo-dividido">Divide o cavalo com <strong>{parceria.com.nome}</strong>. <button type="button" className="link" onClick={() => aoMudar(null)}>Desfazer</button></p>;
  if (!aberto) return <button ref={abrir} type="button" className="link" aria-label={`${pessoa.nome || "Laçador"} compartilha cavalo com outra pessoa`} onClick={() => setAberto(true)}>Compartilha cavalo com…</button>;
  const escolher = ({ cpf, nome }: Pessoa) => { aoMudar({ cpf, nome }); setAberto(false); };
  return <div className="cavalo-escolha" role="group" aria-label={`Com quem ${pessoa.nome || "este laçador"} divide o cavalo`}>
    {colegas.map((colega) => <button key={colega.cpf} type="button" onClick={() => escolher(colega)}>{colega.nome}</button>)}
    <BuscaPessoa rotulo="Compartilha cavalo com" dica="CPF ou nome de quem já está inscrito nesta modalidade." focar aoEscolher={escolher} />
    <button type="button" className="link" onClick={() => { desistiu.current = true; setAberto(false); }}>Não compartilha</button>
  </div>;
}

function BlocoResponsavel({ prefixo, responsavel, aoMudar }: { prefixo: string; responsavel: Responsavel; aoMudar: (novo: Responsavel) => void }) {
  const mudar = (parte: Partial<Responsavel>) => aoMudar({ ...responsavel, ...parte });
  return <fieldset className="responsavel"><legend>Responsável legal (LGPD)</legend>
    <label>Nome do responsável<input data-exigido={!responsavel.nome.trim() || undefined} value={responsavel.nome} maxLength={200} autoComplete="off" onChange={(evento) => mudar({ nome: evento.target.value })} /></label>
    <label>CPF do responsável<input data-exigido={!cpfSchema.safeParse(responsavel.cpf).success || undefined} value={cpfFormatado(responsavel.cpf)} inputMode="numeric" autoComplete="off" onChange={(evento) => mudar({ cpf: somenteDigitos(evento.target.value).slice(0, 11) })} /></label>
    <label>Telefone (opcional)<input value={responsavel.telefone} maxLength={30} inputMode="tel" autoComplete="off" onChange={(evento) => mudar({ telefone: evento.target.value })} /></label>
    <p id={`${prefixo}-termo`} className="termo">“{TERMO_RESPONSAVEL.texto}”</p>
    <label className="marcar"><input type="checkbox" data-exigido={!responsavel.aceite_em || undefined} aria-describedby={`${prefixo}-termo`} checked={responsavel.aceite_em !== null} onChange={(evento) => mudar({ aceite_em: evento.target.checked ? new Date().toISOString() : null })} />O responsável leu e autorizou agora</label>
    <label className="marcar"><input type="checkbox" checked={responsavel.mascarar} onChange={(evento) => mudar({ mascarar: evento.target.checked })} />Em público, mostrar só o primeiro nome e as iniciais</label>
  </fieldset>;
}

type Propriedades = {
  indice: number; total: number; integrante: Integrante; categoria: Categoria | null; dataInicio: string; entidades: Balcao["entidades"];
  colegas: readonly Pessoa[]; parceria: Parceria | undefined; aoMudar: (novo: Integrante) => void; aoParceria: (com: Pessoa | null) => void;
};
/** Um laçador da equipe digitada. Quem tem cadastro entra com o CPF; o resto só aparece quando a categoria ou a idade pedem. */
export function CampoIntegrante({ indice, total, integrante, categoria, dataInicio, entidades, colegas, parceria, aoMudar, aoParceria }: Propriedades) {
  const [corrigindo, setCorrigindo] = useState(false);
  const mudar = (parte: Partial<Integrante>) => aoMudar({ ...integrante, ...parte });
  const titulo = total > 1 ? `Laçador ${indice + 1}` : "Laçador", { cadastro } = integrante;
  if (!integrante.cpf) return <fieldset className="integrante"><legend>{titulo}</legend>
    <BuscaPessoa exigido rotulo={`CPF ou nome do ${titulo.toLowerCase()}`} aoEscolher={(pessoa) => { setCorrigindo(false); aoMudar({ ...integranteVazio(), cpf: pessoa.cpf, nome: pessoa.nome, cadastro: pessoa }); }}
      aoCpfNovo={(cpf) => { setCorrigindo(false); aoMudar({ ...integranteVazio(), cpf }); }} /></fieldset>;
  const exige = exigenciasDe(integrante, categoria, dataInicio);
  // Só pergunta quando ninguém sabe a idade: nem o cadastro, nem a categoria, que já pediria a data.
  const perguntaIdade = !cadastro?.data_nascimento && !exigenciasDe({ ...integrante, menor: false }, categoria, dataInicio).nascimento;
  const entidade = entidades.find(({ id }) => id === cadastro?.entidade_padrao_id);
  return <fieldset className="integrante"><legend>{titulo}</legend>
    <p className="integrante-topo">{cadastro ? <strong>{cadastro.nome}</strong> : <strong>CPF novo no sistema</strong>} <span>{cpfFormatado(integrante.cpf)}</span>
      {exige.idade !== null && <span>{exige.idade} anos no rodeio</span>}{entidade && <span>{entidade.nome}</span>}{cadastro?.responsavel_registrado && <span>Responsável já registrado</span>}
      <button type="button" className="link" onClick={() => { setCorrigindo(false); aoMudar(integranteVazio()); }}>Trocar pessoa</button>
      {cadastro && !corrigindo && <button type="button" className="link" onClick={() => setCorrigindo(true)}>Corrigir cadastro</button>}</p>
    <div className="integrante-campos">
      {(!cadastro || corrigindo) && <label>Nome completo<input autoFocus data-exigido={!integrante.nome.trim() || undefined} value={integrante.nome} maxLength={200} autoComplete="off" onChange={(evento) => mudar({ nome: evento.target.value })} /></label>}
      {(exige.nascimento || corrigindo || integrante.menor || integrante.nascimento !== "") && <label>Nascimento{cadastro?.data_nascimento && ` (cadastro: ${dataBrasileira(cadastro.data_nascimento)})`}<input inputMode="numeric" autoComplete="off" placeholder="dia/mês/ano" data-exigido={(exige.nascimento && !integrante.nascimento) || (integrante.nascimento !== "" && exige.idade === null) || undefined} value={mostrarData(integrante.nascimento)} onChange={(evento) => mudar({ nascimento: lerDataDigitada(evento.target.value) })} /></label>}
      {(exige.genero || corrigindo) && <label>Homem ou mulher<select data-exigido={(exige.genero && !integrante.genero) || undefined} value={integrante.genero} onChange={({ target: { value } }) => mudar({ genero: value === "M" || value === "F" ? value : "" })}><option value="">{corrigindo && cadastro?.genero ? "Manter o cadastro" : "Escolha"}</option><option value="M">Homem</option><option value="F">Mulher</option></select></label>}
      {!cadastro?.entidade_padrao_id && <label>CTG ou piquete (opcional)<select value={integrante.entidade_id} onChange={(evento) => mudar({ entidade_id: evento.target.value })}><option value="">Não informado</option>{entidades.map(({ id, nome, cidade_uf }) => <option key={id} value={id}>{nome}, {cidade_uf}</option>)}</select></label>}
      <label>Cavalo (opcional)<input value={integrante.cavalo} maxLength={200} autoComplete="off" onChange={(evento) => mudar({ cavalo: evento.target.value })} /></label>
    </div>
    {perguntaIdade && <label className="marcar"><input type="checkbox" checked={integrante.menor} onChange={(evento) => mudar({ menor: evento.target.checked })} />É menor de 18 anos</label>}
    {exige.responsavel && <BlocoResponsavel prefixo={`responsavel-${indice}`} responsavel={integrante.responsavel} aoMudar={(responsavel) => mudar({ responsavel })} />}
    <CavaloCompartilhado pessoa={integrante} colegas={colegas} parceria={parceria} aoMudar={aoParceria} />
  </fieldset>;
}
