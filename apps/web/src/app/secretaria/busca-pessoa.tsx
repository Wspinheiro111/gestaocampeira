"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { z } from "zod";
import { competidorBalcaoSchema, cpfSchema } from "@gestao-campeira/contracts";
import { cpfFormatado, dataBrasileira, somenteDigitos } from "../../lib/balcao-secretaria";
import type { Competidor } from "../../lib/balcao-secretaria";
import { usarTerminal } from "../terminal";

const encontrados = z.object({ competidores: z.array(competidorBalcaoSchema) });
const ehCpf = (texto: string) => /^[\d.\-\s]+$/.test(texto);
/** Mostra só o miolo do CPF: basta para separar homônimos sem expor o documento de quem não está no balcão. */
const cpfParcial = (cpf: string) => `***.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-**`;

type Propriedades = {
  rotulo: string; aoEscolher: (pessoa: Competidor) => void;
  /** Sem ele, só vale quem já tem cadastro. */
  aoCpfNovo?: (cpf: string) => void;
  focar?: boolean; dica?: string;
  /** Marca o campo como parada obrigatória do Enter. */
  exigido?: boolean;
};

/** Um campo só para CPF ou nome. O CPF completo já traz a pessoa; o nome abre uma lista para escolher com as setas e o Enter. */
export function BuscaPessoa({ rotulo, aoEscolher, aoCpfNovo, focar = false, dica, exigido = false }: Propriedades) {
  const { rodeio, consultar } = usarTerminal();
  const id = useId(), campo = useRef<HTMLInputElement>(null);
  const [texto, setTexto] = useState("");
  const [lista, setLista] = useState<Competidor[] | null>(null);
  const [ativo, setAtivo] = useState(0);
  const [aviso, setAviso] = useState("");
  const responder = useRef({ aoEscolher, aoCpfNovo }); responder.current = { aoEscolher, aoCpfNovo };
  useEffect(() => { if (focar) campo.current?.focus(); }, [focar]);

  const porCpf = ehCpf(texto), cpf = somenteDigitos(texto), termo = texto.trim();
  const busca = porCpf ? (cpf.length === 11 ? cpf : "") : /\p{L}.*\p{L}.*\p{L}/u.test(termo) ? termo : "";
  useEffect(() => {
    setLista(null); setAtivo(0); setAviso("");
    if (!busca) return;
    if (porCpf && !cpfSchema.safeParse(busca).success) { setAviso("Este CPF não confere. Revise os números."); return; }
    let cancelado = false;
    const controle = new AbortController(), limite = setTimeout(() => controle.abort(), 5000);
    const espera = setTimeout(() => {
      void consultar(`/api/v1/rodeios/${rodeio}/competidores/busca`, encontrados, controle.signal, { busca }).then((resposta) => {
        if (cancelado) return;
        const competidores = responder.current.aoCpfNovo ? resposta.competidores : resposta.competidores.filter((pessoa) => !pessoa.do_quadro_social);
        const [primeiro] = competidores;
        if (porCpf && primeiro) { responder.current.aoEscolher(primeiro); return; }
        if (porCpf && responder.current.aoCpfNovo) { responder.current.aoCpfNovo(busca); return; }
        setLista(competidores);
        if (!competidores.length) setAviso(responder.current.aoCpfNovo ? "Ninguém com esse nome. Digite o CPF para cadastrar." : "Ninguém encontrado com esse nome ou CPF.");
      }).catch(() => { if (!cancelado) setAviso("O Hub não respondeu à busca. Tente de novo."); });
    }, porCpf ? 0 : 200);
    return () => { cancelado = true; clearTimeout(espera); clearTimeout(limite); controle.abort(); };
  }, [busca, porCpf, rodeio, consultar]);

  const aberta = lista !== null && lista.length > 0;
  function aoTeclar(evento: KeyboardEvent<HTMLInputElement>) {
    // Enter com a busca em curso espera a resposta, em vez de pular para o próximo campo.
    if (!aberta) { if (evento.key === "Enter" && texto) evento.preventDefault(); return; }
    if (evento.key === "ArrowDown" || evento.key === "ArrowUp") { evento.preventDefault(); setAtivo((atual) => (atual + (evento.key === "ArrowDown" ? 1 : -1) + lista.length) % lista.length); }
    if (evento.key === "Enter") { evento.preventDefault(); const pessoa = lista[ativo]; if (pessoa) aoEscolher(pessoa); }
    if (evento.key === "Escape") { evento.preventDefault(); setLista(null); }
  }
  return <div className="busca">
    <label htmlFor={`${id}-campo`}>{rotulo}</label>
    <input id={`${id}-campo`} ref={campo} data-exigido={exigido || undefined} value={texto} autoComplete="off" spellCheck={false} maxLength={120} role="combobox" aria-expanded={aberta} aria-autocomplete="list" aria-controls={`${id}-lista`} aria-describedby={`${id}-aviso`}
      aria-activedescendant={aberta ? `${id}-${ativo}` : undefined} onKeyDown={aoTeclar} onChange={(evento) => { const novo = evento.target.value; setTexto(ehCpf(novo) ? cpfFormatado(somenteDigitos(novo).slice(0, 11)) : novo); }} />
    <p id={`${id}-aviso`} className={aviso ? "busca-aviso" : "dica"} role="status">{aviso || (aberta ? `${lista.length} ${lista.length === 1 ? "pessoa encontrada" : "pessoas encontradas"}. Use as setas e o Enter.` : dica ?? "CPF ou três letras do nome.")}</p>
    {aberta && <ul id={`${id}-lista`} role="listbox" aria-label="Pessoas encontradas">{lista.map((pessoa, indice) => <li key={pessoa.cpf} id={`${id}-${indice}`} role="option" aria-selected={indice === ativo}
      onMouseDown={(evento) => evento.preventDefault()} onClick={() => aoEscolher(pessoa)}><strong>{pessoa.nome}</strong><span>{cpfParcial(pessoa.cpf)}{pessoa.data_nascimento && ` · nasc. ${dataBrasileira(pessoa.data_nascimento)}`}{pessoa.do_quadro_social && " · quadro social do CTG"}</span></li>)}</ul>}
  </div>;
}
