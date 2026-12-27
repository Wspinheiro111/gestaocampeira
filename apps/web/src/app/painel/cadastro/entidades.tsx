"use client";

import { useEffect, useState } from "react";
import { z } from "zod";
import { buscaEntidadesSchema, criarEntidadeSchema, UFS } from "@gestao-campeira/contracts";
import { conferir } from "../../../lib/cadastro";
import { usarTerminal } from "../../terminal";
import { usarCadastro } from "./contexto";
import { Escolha, Formulario, Texto, usarFormulario } from "./formulario";

type Encontradas = z.infer<typeof buscaEntidadesSchema>["entidades"];
const entidadeSchema = criarEntidadeSchema.shape.entidade;
const entidadeSalvaSchema = z.object({ entidade: z.object({ id: z.string(), nome: z.string(), cidade_uf: z.string() }) });
type Formulada = { nome: string; tipo: z.infer<typeof entidadeSchema>["tipo"]; cidade: string; uf: string };
const TIPOS = [["CTG", "CTG"], ["PIQUETE", "Piquete"], ["CABANA", "Cabana"], ["DTG", "DTG"], ["PTG", "PTG"]] as const, ESTADOS = UFS.map((uf) => [uf, uf] as const);
const vazia = (): Formulada => ({ nome: "", tipo: "CTG", cidade: "", uf: "RS" }), ler = (valores: Formulada) => conferir(entidadeSchema, valores);

export function Entidades() {
  const { rodeio, consultar } = usarTerminal(), { aberto, avisar } = usarCadastro(), [busca, setBusca] = useState(""), termo = busca.trim();
  const [resultado, setResultado] = useState<{ termo: string; entidades: Encontradas | null }>({ termo: "", entidades: null });
  const { estado, valores, mudar, adotar, salvar } = usarFormulario({ gravado: null, montar: vazia, ler });
  useEffect(() => {
    if (termo.length < 3) return;
    const controle = new AbortController();
    const espera = setTimeout(() => {
      consultar(`/api/v1/publico/entidades?busca=${encodeURIComponent(termo)}`, buscaEntidadesSchema, controle.signal)
        .then(({ entidades }) => { if (!controle.signal.aborted) setResultado({ termo, entidades }); }).catch(() => { if (!controle.signal.aborted) setResultado({ termo, entidades: null }); });
    }, 350);
    return () => { clearTimeout(espera); controle.abort(); };
  }, [consultar, termo]);
  const pronta = termo.length >= 3 && resultado.termo === termo;
  return <section aria-label="CTGs e piquetes"><h2>CTGs e piquetes</h2><p>É a lista de onde a equipe escolhe quem representa, na internet e no balcão. Ela é a mesma para todos os rodeios do sistema: inclua só o que faltar.</p>
    <section className="bloco" aria-label="Procurar no cadastro"><h3>Procurar no cadastro</h3><label>Nome ou cidade<input type="search" autoComplete="off" maxLength={80} value={busca} onChange={(evento) => setBusca(evento.target.value)} /></label>
      <div role="status">{termo.length > 0 && termo.length < 3 && <p className="dica">Digite pelo menos três letras.</p>}{pronta && (resultado.entidades === null ? <p className="erro-campo">Não foi possível procurar agora. Tente de novo.</p> : resultado.entidades.length === 0 ? <p>Nada encontrado com “{termo}”.</p> : <ul className="marcadores">{resultado.entidades.map(({ id, nome, cidade_uf }) => <li key={id}><strong>{nome}</strong>, {cidade_uf}</li>)}</ul>)}</div></section>
    {aberto && <section className="bloco" aria-label="Incluir entidade"><h3>Incluir entidade</h3><p className="dica">Procure antes: nome incluído aqui não pode ser apagado, porque outros rodeios passam a usá-lo.</p>
      <Formulario rotulo="Entidade nova" estado={estado} botao="Incluir" aoSalvar={() => salvar((entidade) => ({ caminho: `/api/v1/rodeios/${rodeio}/entidades`, descricao: "inclusão da entidade", corpo: { entidade }, resposta: entidadeSalvaSchema, prefixo: "entidade" }), ({ entidade }) => { adotar(null); setBusca(""); avisar(`${entidade.nome}, de ${entidade.cidade_uf}, incluída na lista.`); })}>
        <div className="grade"><Escolha rotulo="Tipo" caminho="tipo" valor={valores.tipo} opcoes={TIPOS} curto aoMudar={(tipo) => mudar({ tipo })} /><Texto rotulo="Nome" caminho="nome" valor={valores.nome} maxLength={120} placeholder="CTG Sentinela do Pago" aoMudar={(nome) => mudar({ nome })} />
          <Texto rotulo="Cidade" caminho="cidade" valor={valores.cidade} maxLength={80} aoMudar={(cidade) => mudar({ cidade })} /><Escolha rotulo="Estado" caminho="uf" valor={valores.uf} opcoes={ESTADOS} curto aoMudar={(uf) => mudar({ uf })} /></div></Formulario></section>}</section>;
}
