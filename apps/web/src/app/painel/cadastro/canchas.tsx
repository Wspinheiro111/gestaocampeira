"use client";

import { useState } from "react";
import { z } from "zod";
import { canchaCadastroSchema, canchaRodeioSchema } from "@gestao-campeira/contracts";
import { conferir, iguais } from "../../../lib/cadastro";
import { usarTerminal } from "../../terminal";
import { EstadoLeitura, usarCadastro, usarLeitura } from "./contexto";
import { Formulario, Texto, usarFormulario } from "./formulario";

export const canchasSchema = z.object({ canchas: z.array(canchaRodeioSchema) });
const canchaSalvaSchema = z.object({ cancha: canchaRodeioSchema });
type Cancha = z.infer<typeof canchaRodeioSchema>;
const montar = (cancha: Cancha | null) => ({ nome: cancha?.nome ?? "", codigo: cancha?.codigo ?? "" });
const ler = (valores: { nome: string; codigo: string }) => conferir(canchaCadastroSchema, valores);

function Edicao({ cancha, aoTerminar, aoVoltar }: { cancha: Cancha | null; aoTerminar: (nome: string) => void; aoVoltar?: () => void }) {
  const { rodeio } = usarTerminal(), { estado, valores, mudar, adotar, salvar } = usarFormulario({ gravado: cancha, montar, ler, maisNovo: (novo, base) => !iguais(novo, base) });
  return <Formulario rotulo={cancha ? `Alterar ${cancha.nome}` : "Nova cancha"} estado={estado} botao={cancha ? "Salvar a cancha" : "Incluir a cancha"} aoVoltar={aoVoltar} aoSalvar={() => salvar((dados, base) => ({
    caminho: `/api/v1/rodeios/${rodeio}/canchas${base ? `/${base.id}/editar` : ""}`, descricao: base ? "mudança da cancha" : "inclusão da cancha", resposta: canchaSalvaSchema,
    corpo: base ? { ...dados, ativa: base.ativa, esperada: { nome: base.nome, codigo: base.codigo, ativa: base.ativa } } : dados,
  }), ({ cancha: salva }) => { if (!cancha) adotar(null); aoTerminar(salva.nome); })}><div className="grade">
    <Texto rotulo="Nome" caminho="nome" valor={valores.nome} maxLength={80} placeholder="Cancha principal" autoFocus={cancha !== null} aoMudar={(nome) => mudar({ nome })} />
    <Texto rotulo="Código" caminho="codigo" valor={valores.codigo} maxLength={6} placeholder="C1" curto autoCapitalize="characters" dica="Aparece no tíquete e na chamada." aoMudar={(codigo) => mudar({ codigo: codigo.toUpperCase() })} /></div></Formulario>;
}

/** Cancha com histórico não some: fica desativada e deixa de ser oferecida. */
function Situacao({ cancha, aoTerminar, aoVoltar }: { cancha: Cancha; aoTerminar: (nome: string) => void; aoVoltar: () => void }) {
  const { rodeio } = usarTerminal(), ativa = cancha.ativa === 1;
  const { estado, salvar } = usarFormulario({ gravado: cancha, montar, ler, maisNovo: (novo, base) => !iguais(novo, base) });
  return <Formulario rotulo={`${ativa ? "Desativar" : "Reativar"} ${cancha.nome}`} estado={estado} botao={ativa ? "Desativar a cancha" : "Reativar a cancha"} aoVoltar={aoVoltar} aoSalvar={() => salvar((dados, base) => ({
    caminho: `/api/v1/rodeios/${rodeio}/canchas/${base.id}/editar`, descricao: "mudança da cancha", resposta: canchaSalvaSchema, corpo: { ...dados, ativa: ativa ? 0 : 1, esperada: { nome: base.nome, codigo: base.codigo, ativa: base.ativa } },
  }), ({ cancha: salva }) => aoTerminar(salva.nome))}><p>{ativa ? "A cancha deixa de aparecer no sorteio, nos links do dia e na escolha das provas. Dá para reativar depois." : "A cancha volta a aparecer no sorteio e nos links do dia."}</p></Formulario>;
}

type Aberta = { id: string; tela: "EDITAR" | "SITUACAO" };
export function Canchas() {
  const { ocupado, conectado } = usarTerminal(), { aberto, avisar } = usarCadastro(), consulta = usarLeitura("canchas?todas=1", canchasSchema), { dados, atualizar } = consulta;
  const [aberta, setAberta] = useState<Aberta | null>(null);
  const terminar = (texto: string) => { setAberta(null); atualizar(); avisar(texto); };
  return <section aria-label="Canchas"><h2>Canchas</h2><p>Uma para cada pista em que corre prova ao mesmo tempo. A raia da vaca parada também é uma cancha.</p>
    <EstadoLeitura consultas={[consulta]}><ul>{dados?.canchas.map((cancha) => {
      const esta = aberta?.id === cancha.id ? aberta.tela : null, ativa = cancha.ativa === 1;
      return <li key={cancha.id} className="ficha ficha-alta">{esta === null ? <><div className="ficha-texto"><h3><span>{cancha.codigo}</span>{cancha.nome}</h3>{!ativa && <p><span className="etiqueta">Desativada</span></p>}</div>
        {aberto && aberta === null && <div className="botoes">{ativa && <button type="button" disabled={ocupado || !conectado} aria-label={`Alterar ${cancha.nome}`} onClick={() => setAberta({ id: cancha.id, tela: "EDITAR" })}>Alterar</button>}
          <button type="button" className="link" disabled={ocupado || !conectado} aria-label={`${ativa ? "Desativar" : "Reativar"} ${cancha.nome}`} onClick={() => setAberta({ id: cancha.id, tela: "SITUACAO" })}>{ativa ? "Desativar…" : "Reativar…"}</button></div>}</>
        : esta === "EDITAR" ? <Edicao cancha={cancha} aoVoltar={() => setAberta(null)} aoTerminar={(nome) => terminar(`${nome} salva.`)} /> : <Situacao cancha={cancha} aoVoltar={() => setAberta(null)} aoTerminar={(nome) => terminar(`${nome} ${ativa ? "desativada" : "reativada"}.`)} />}</li>;
    })}</ul>
    {dados?.canchas.length === 0 && <p>Nenhuma cancha cadastrada.</p>}
    {aberto && aberta === null && <section className="bloco" aria-label="Incluir cancha"><h3>Incluir cancha</h3><Edicao cancha={null} aoTerminar={(nome) => terminar(`${nome} incluída.`)} /></section>}</EstadoLeitura></section>;
}
