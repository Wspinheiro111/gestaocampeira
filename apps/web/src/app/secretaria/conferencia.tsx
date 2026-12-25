"use client";

import { useMemo } from "react";
import { z } from "zod";
import { competidorBalcaoSchema, membroInscricaoSchema } from "@gestao-campeira/contracts";
import type { CampoCadastro, DecisaoCadastro } from "@gestao-campeira/contracts";
import { dataBrasileira } from "../../lib/balcao-secretaria";
import type { Conferir, Integrante } from "../../lib/balcao-secretaria";
import type { Origem } from "../../lib/rascunho-balcao";
import { usarTerminal } from "../terminal";
import { usarConsulta } from "../usar-consulta";

const registrados = z.object({ competidores: z.array(competidorBalcaoSchema) }), prefila = z.object({ membros: z.array(membroInscricaoSchema) });
const rotulos: Record<CampoCadastro, string> = { nome: "Nome", data_nascimento: "Nascimento", genero: "Homem ou mulher", responsavel_legal: "Responsável legal" };
type Dados = Partial<Record<CampoCadastro, string>>;
type Pessoa = { nome: string; data_nascimento?: string | null; genero?: "M" | "F" | "" | null };
const lerPessoa = ({ nome, data_nascimento, genero }: Pessoa, responsavel_legal: string): Dados =>
  ({ nome, data_nascimento: data_nascimento ? dataBrasileira(data_nascimento) : "não informado", genero: genero ? { M: "Homem", F: "Mulher" }[genero] : "não informado", responsavel_legal });
const UMA_VEZ = 3_600_000;

/** O CPF já tem cadastro e ele contradiz o que foi informado. Quem está diante da pessoa olha o documento e decide; a decisão fica na auditoria do Hub. */
export function Conferencia({ pessoa, origem, digitado, aoDecidir }: { pessoa: Conferir; origem: Origem; digitado: Integrante | undefined; aoDecidir: (decisao: DecisaoCadastro) => void }) {
  const { rodeio, consultar } = usarTerminal();
  const codigo = origem.tipo === "PRE_FILA" ? origem.codigo : null, { cpf } = pessoa;
  const lerCadastro = useMemo(() => (sinal: AbortSignal) => consultar(`/api/v1/rodeios/${rodeio}/competidores/busca`, registrados, sinal, { busca: cpf }), [consultar, rodeio, cpf]);
  const lerInformado = useMemo(() => codigo ? (sinal: AbortSignal) => consultar(`/api/v1/rodeios/${rodeio}/pre-fila/${codigo}`, prefila, sinal) : null, [consultar, rodeio, codigo]);
  const cadastro = usarConsulta(`cadastro:${cpf}`, lerCadastro, { intervaloMs: UMA_VEZ }), pelaPrefila = usarConsulta(`prefila:${codigo ?? ""}`, lerInformado, { intervaloMs: UMA_VEZ });

  const registrado = cadastro.dados?.competidores[0], membro = pelaPrefila.dados?.membros.find((item) => item.cpf === cpf);
  const noCadastro: Dados = registrado ? lerPessoa(registrado, "outro responsável registrado") : {};
  const informado: Dados = digitado ? lerPessoa({ nome: digitado.nome, data_nascimento: digitado.nascimento, genero: digitado.genero }, digitado.responsavel.nome) : membro ? lerPessoa(membro, membro.consentimento?.responsavel_legal_nome ?? "não informado") : {};
  const falha = cadastro.falha ?? pelaPrefila.falha;
  return <section className="conferir" aria-label={`Conferir o cadastro de ${pessoa.nome}`}>
    <h3>Confira o cadastro de {pessoa.nome}</h3>
    <table><thead><tr><th scope="col">Dado</th><th scope="col">No cadastro</th><th scope="col">Informado agora</th></tr></thead>
      <tbody>{pessoa.campos.map((campo) => <tr key={campo}><th scope="row">{rotulos[campo]}</th><td>{noCadastro[campo] ?? "…"}</td><td>{informado[campo] ?? "…"}</td></tr>)}</tbody></table>
    {falha && <p className="alerta" role="alert">{falha} <button type="button" onClick={() => { cadastro.atualizar(); pelaPrefila.atualizar(); }}>Tentar de novo</button></p>}
    <p>Veja o documento da pessoa.{pessoa.campos.includes("nome") && " Nome diferente costuma ser CPF digitado errado."}</p>
    <div className="botoes"><button type="button" data-exigido onClick={() => aoDecidir("MANTER_CADASTRO")}>Manter o cadastro</button><button type="button" onClick={() => aoDecidir("USAR_INFORMADO")}>Usar o informado</button></div>
  </section>;
}
