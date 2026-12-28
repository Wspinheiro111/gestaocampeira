"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent as TeclaReact } from "react";
import { flushSync } from "react-dom";
import { z } from "zod";
import { achadoBalcaoSchema, cpfSchema } from "@gestao-campeira/contracts";
import { ErroHttp } from "../../lib/api";
import { cadastroLidoSchema, cpfFormatado, somenteDigitos } from "../../lib/balcao-secretaria";
import type { Competidor } from "../../lib/balcao-secretaria";
import { usarTerminal } from "../terminal";

type Achado = z.infer<typeof achadoBalcaoSchema>;
const listaSchema = z.object({ encontrados: z.array(achadoBalcaoSchema) });
const ehCpf = (texto: string) => /^[\d.\-\s]+$/.test(texto);
/** Quem digita rápido não espera o Hub: o que foi teclado enquanto o cadastro abria vai para o campo que recebeu o foco. */
function entregar(teclas: string) {
  const alvo = document.activeElement;
  if (!teclas || !alvo) return;
  if (alvo instanceof HTMLInputElement && alvo.type === "text") { alvo.setRangeText(teclas, alvo.selectionStart ?? 0, alvo.selectionEnd ?? 0, "end"); alvo.dispatchEvent(new InputEvent("input", { bubbles: true })); return; }
  for (const key of teclas) alvo.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}
/** Só o miolo do CPF chega na lista: basta para separar homônimos sem expor o documento de quem não está no balcão. */
const cpfParcial = ({ cpf_parcial }: Achado) => `***.${cpf_parcial.slice(0, 3)}.${cpf_parcial.slice(3)}-**`;

type Propriedades = {
  rotulo: string; aoEscolher: (pessoa: Competidor) => void;
  /** Sem ele, só vale quem já tem cadastro. */
  aoCpfNovo?: (cpf: string) => void;
  focar?: boolean; dica?: string;
  /** Marca o campo como parada obrigatória do Enter. */
  exigido?: boolean;
};

/** Um campo só para CPF ou nome. O CPF completo já traz a pessoa; o nome abre uma lista para escolher com as setas e o Enter, e só então vem o cadastro dela. */
export function BuscaPessoa({ rotulo, aoEscolher, aoCpfNovo, focar = false, dica, exigido = false }: Propriedades) {
  const { rodeio, consultar } = usarTerminal();
  const id = useId(), campo = useRef<HTMLInputElement>(null);
  const [texto, setTexto] = useState("");
  const [lista, setLista] = useState<Achado[] | null>(null);
  const [ativo, setAtivo] = useState(0);
  const [escolhido, setEscolhido] = useState<Achado | null>(null);
  const [aviso, setAviso] = useState("");
  const adiantadas = useRef("");
  const responder = useRef({ aoEscolher, aoCpfNovo }); responder.current = { aoEscolher, aoCpfNovo };
  useEffect(() => { if (focar) campo.current?.focus(); }, [focar]);

  const porCpf = ehCpf(texto), digitos = somenteDigitos(texto), termo = texto.trim();
  const cpf = porCpf && digitos.length === 11 ? digitos : "", nome = !porCpf && /\p{L}.*\p{L}.*\p{L}/u.test(termo) ? termo : "";
  /** Um pedido por vez: mudar o que se procura cancela o anterior. */
  const perguntar = useCallback(<T,>(rota: "busca" | "cadastro", formato: z.ZodType<T>, dados: object, esperaMs: number, aoResponder: (resposta: T) => void) => {
    let cancelado = false;
    const controle = new AbortController(), limite = setTimeout(() => controle.abort(), 5000);
    const espera = setTimeout(() => {
      void consultar(`/api/v1/rodeios/${rodeio}/competidores/${rota}`, formato, controle.signal, dados).then((resposta) => { if (!cancelado) aoResponder(resposta); }).catch((falha) => {
        if (cancelado) return;
        setEscolhido(null); setAviso(falha instanceof ErroHttp && falha.status === 409 ? falha.message : "O Hub não respondeu à busca. Tente de novo.");
      });
    }, esperaMs);
    return () => { cancelado = true; clearTimeout(espera); clearTimeout(limite); controle.abort(); };
  }, [consultar, rodeio]);
  useEffect(() => {
    setLista(null); setAtivo(0); setEscolhido(null); setAviso("");
    if (nome) return perguntar("busca", listaSchema, { busca: nome }, 200, ({ encontrados }) => {
      const pessoas = responder.current.aoCpfNovo ? encontrados : encontrados.filter((pessoa) => !pessoa.do_quadro_social);
      setLista(pessoas);
      if (!pessoas.length) setAviso(responder.current.aoCpfNovo ? "Ninguém com esse nome. Digite o CPF para cadastrar." : "Ninguém encontrado com esse nome ou CPF.");
    });
    if (!cpf) return;
    if (!cpfSchema.safeParse(cpf).success) { setAviso("Este CPF não confere. Revise os números."); return; }
    return perguntar("cadastro", cadastroLidoSchema, { cpf }, 0, ({ competidor }) => {
      if (competidor && (responder.current.aoCpfNovo || !competidor.do_quadro_social)) responder.current.aoEscolher(competidor);
      else if (responder.current.aoCpfNovo) responder.current.aoCpfNovo(cpf);
      else setAviso("Ninguém encontrado com esse nome ou CPF.");
    });
  }, [nome, cpf, perguntar]);
  useEffect(() => {
    adiantadas.current = "";
    if (!escolhido) return;
    setAviso("");
    return perguntar("cadastro", cadastroLidoSchema, { nome: escolhido.nome, cpf_parcial: escolhido.cpf_parcial }, 0, ({ competidor }) => {
      const teclas = adiantadas.current;
      // O foco só chega ao próximo campo depois que a tela se refaz.
      flushSync(() => { setEscolhido(null); if (competidor) responder.current.aoEscolher(competidor); });
      if (competidor) { entregar(teclas); return; }
      setLista(null); setAviso("O cadastro desta pessoa mudou agora há pouco. Procure de novo.");
    });
  }, [escolhido, perguntar]);

  const aberta = lista !== null && lista.length > 0;
  function aoTeclar(evento: TeclaReact<HTMLInputElement>) {
    if (escolhido && evento.key.length === 1 && !evento.ctrlKey && !evento.altKey && !evento.metaKey) { evento.preventDefault(); adiantadas.current += evento.key; return; }
    // Enter com a busca em curso espera a resposta, em vez de pular para o próximo campo.
    if (!aberta) { if (evento.key === "Enter" && texto) evento.preventDefault(); return; }
    if (evento.key === "ArrowDown" || evento.key === "ArrowUp") { evento.preventDefault(); if (!escolhido) setAtivo((atual) => (atual + (evento.key === "ArrowDown" ? 1 : -1) + lista.length) % lista.length); }
    if (evento.key === "Enter") { evento.preventDefault(); if (!escolhido) setEscolhido(lista[ativo] ?? null); }
    if (evento.key === "Escape") { evento.preventDefault(); if (escolhido) setEscolhido(null); else setLista(null); }
  }
  return <div className="busca">
    <label htmlFor={`${id}-campo`}>{rotulo}</label>
    <input id={`${id}-campo`} ref={campo} readOnly={escolhido !== null} data-exigido={exigido || undefined} value={texto} autoComplete="off" spellCheck={false} maxLength={120} role="combobox" aria-expanded={aberta} aria-autocomplete="list" aria-controls={`${id}-lista`} aria-describedby={`${id}-aviso`}
      aria-activedescendant={aberta ? `${id}-${ativo}` : undefined} onKeyDown={aoTeclar} onChange={(evento) => { const novo = evento.target.value; setTexto(ehCpf(novo) ? cpfFormatado(somenteDigitos(novo).slice(0, 11)) : novo); }} />
    <p id={`${id}-aviso`} className={aviso ? "busca-aviso" : "dica"} role="status">{aviso || (escolhido ? `Abrindo o cadastro de ${escolhido.nome}…` : aberta ? `${lista.length} ${lista.length === 1 ? "pessoa encontrada" : "pessoas encontradas"}. Use as setas e o Enter.` : dica ?? "CPF ou três letras do nome.")}</p>
    {aberta && <ul id={`${id}-lista`} role="listbox" aria-label="Pessoas encontradas">{lista.map((pessoa, indice) => <li key={`${pessoa.nome}:${pessoa.cpf_parcial}`} id={`${id}-${indice}`} role="option" aria-selected={indice === ativo}
      onMouseDown={(evento) => evento.preventDefault()} onClick={() => { if (!escolhido) { setAtivo(indice); setEscolhido(pessoa); } }}><strong>{pessoa.nome}</strong><span>{cpfParcial(pessoa)}{pessoa.do_quadro_social && " · quadro social do CTG"}</span></li>)}</ul>}
  </div>;
}
