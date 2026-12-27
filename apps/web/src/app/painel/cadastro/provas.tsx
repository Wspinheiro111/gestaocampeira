"use client";

import { useMemo, useState } from "react";
import { v7 } from "uuid";
import { z } from "zod";
import { modalidadeRodeioSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { ModalidadeRodeio } from "@gestao-campeira/contracts";
import { reais, situacaoPorteira } from "../../../lib/balcao-secretaria";
import { formularioDaProva, provaEmBranco, resumoDaCategoria, resumoDaProva, resumoDosLotes, temInscritos } from "../../../lib/cadastro";
import { usarTerminal } from "../../terminal";
import { Assinatura } from "../assinatura";
import { Porteira } from "../porteira";
import { Voltar } from "../voltar";
import { canchasSchema } from "./canchas";
import { EstadoLeitura, usarCadastro, usarLeitura } from "./contexto";
import { modelosSchema, ProvaFormulario } from "./prova-formulario";
import type { Modelo } from "./prova-formulario";

export const provasSchema = z.object({ modalidades: z.array(modalidadeRodeioSchema) });
const excluidaSchema = z.object({ excluida: uuidV7Schema });
/** Lugares desta área que não são uma prova: escolher o modelo e preencher a prova nova. */
const MODELOS = "modelos", NOVA = "nova", EM_BRANCO = "em-branco";
const GRUPOS = [["LACO_INDIVIDUAL", "Laço individual"], ["LACO_EQUIPE", "Laço em equipe"], ["VACA_PARADA", "Vaca parada"]] as const;
const mesmoNome = (a: string, b: string) => a.trim().toLocaleLowerCase("pt-BR") === b.trim().toLocaleLowerCase("pt-BR");
const quantas = (total: number, um: string, varios: string) => `${total} ${total === 1 ? um : varios}`;

function Excluir({ prova, aoMudar, aoVoltar }: { prova: ModalidadeRodeio; aoMudar: () => void; aoVoltar: () => void }) {
  const { rodeio, enviar } = usarTerminal(), { avisar } = usarCadastro(), [recusa, setRecusa] = useState("");
  return <Assinatura semPin focar botao="Excluir a prova" exemplo="Prova cadastrada em dobro" recusa={recusa} aoVoltar={aoVoltar} aoAssinar={({ motivo }) => { setRecusa("");
    enviar({ caminho: `/api/v1/rodeios/${rodeio}/modalidades/${prova.id}/excluir`, descricao: "exclusão da prova", corpo: { client_mutation_id: v7(), versao_esperada: prova.updated_at, motivo }, resposta: excluidaSchema }, (resposta) => { aoMudar(); if (resposta.tipo === "RECUSADO") { setRecusa(resposta.mensagem); return; } aoVoltar(); avisar(`${prova.nome} excluída.`); });
  }}><p>Só é possível excluir <strong>{prova.nome}</strong> porque ninguém se inscreveu nela. O cadastro some da lista e fica guardado na auditoria.</p></Assinatura>;
}

function Prova({ prova, cancha, aoMudar }: { prova: ModalidadeRodeio; cancha: string | undefined; aoMudar: () => void }) {
  const { ocupado, conectado } = usarTerminal(), { aberto, irPara, avisar } = usarCadastro(), [excluindo, setExcluindo] = useState(false);
  const porteira = situacaoPorteira(prova), inscritos = prova.inscricoes + prova.prefilas_ativas;
  return <li className="prova-painel"><div className="prova-topo"><h3>{prova.nome}</h3><p>{cancha ?? "Cancha a escolher no dia"}</p></div>
    <ul className="marcadores">{resumoDaProva(prova).map((linha) => <li key={linha}>{linha}</li>)}
      <li>Inscrição: {prova.valor_online_centavos === prova.valor_balcao_centavos ? reais(prova.valor_online_centavos) : `${reais(prova.valor_online_centavos)} pela internet e ${reais(prova.valor_balcao_centavos)} na secretaria`}</li>
      {prova.lotes.length > 0 && <li>{resumoDosLotes(prova)}</li>}
      {prova.categorias.map((categoria) => <li key={categoria.id}>{categoria.nome}: {resumoDaCategoria(categoria)}</li>)}{prova.categorias.length === 0 && <li>Sem categoria: qualquer competidor pode entrar</li>}</ul>
    <p className="dica">{inscritos === 0 ? "Ninguém inscrito ainda." : `${quantas(prova.inscricoes, "inscrição", "inscrições")} e ${quantas(prova.prefilas_ativas, "pré-fila", "pré-filas")}.`} {porteira.texto}.</p>
    <Porteira prova={prova} aberta={porteira.aberta} muda={aberto && conectado} aoMudar={aoMudar} aoAvisar={avisar} />
    {excluindo ? <Excluir prova={prova} aoMudar={aoMudar} aoVoltar={() => setExcluindo(false)} /> : <div className="botoes"><button type="button" disabled={ocupado} aria-label={`${aberto ? "Alterar" : "Ver"} ${prova.nome}`} onClick={() => irPara({ area: "provas", item: prova.id })}>{aberto ? "Alterar" : "Ver o cadastro"}</button>
      {aberto && !temInscritos(prova) && <button type="button" className="link" disabled={ocupado || !conectado} aria-label={`Excluir ${prova.nome}`} onClick={() => setExcluindo(true)}>Excluir…</button>}</div>}</li>;
}

function EscolherModelo({ provas }: { provas: readonly ModalidadeRodeio[] }) {
  const { irPara } = usarCadastro(), consulta = usarLeitura("modalidades/modelos", modelosSchema, 600_000), { dados } = consulta, [grupo, setGrupo] = useState<Modelo["grupo"]>("LACO_EQUIPE");
  const abrir = (modelo: string) => irPara({ area: "provas", item: NOVA, modelo });
  return <section aria-label="Escolher o modelo"><Voltar titulo="Incluir prova" aoVoltar={() => irPara({ area: "provas" })} />
    <EstadoLeitura consultas={[consulta]}>{dados && <><p>Modelos com as categorias e idades do <a href={dados.fonte.url} target="_blank" rel="noreferrer">{dados.fonte.titulo}</a>, versão de {dados.fonte.atualizado_em.split("-").reverse().join("/")}. Você confere e ajusta tudo antes de salvar.</p>
      <div className="filtros" role="group" aria-label="Tipo de prova">{GRUPOS.map(([id, nome]) => <button key={id} type="button" aria-pressed={grupo === id} onClick={() => setGrupo(id)}>{nome}</button>)}</div>
      <ul>{dados.modelos.filter((modelo) => modelo.grupo === grupo).map((modelo) => { const repetida = provas.some(({ nome }) => mesmoNome(nome, modelo.nome));
        return <li key={modelo.codigo} className="ficha"><div className="ficha-texto"><h3>{modelo.nome}{repetida && <> <span className="etiqueta">Já cadastrada</span></>}</h3><p>{resumoDaProva(modelo.modalidade)[0]}{modelo.modalidade.categorias.map((categoria) => `. ${categoria.nome}: ${resumoDaCategoria(categoria)}`).join("")}</p></div>
          <button type="button" aria-label={`Usar o modelo ${modelo.nome}`} onClick={() => abrir(modelo.codigo)}>Usar</button></li>; })}</ul>
      <div className="botoes"><button type="button" onClick={() => abrir(EM_BRANCO)}>Outra prova, em branco</button></div></>}</EstadoLeitura></section>;
}

function ProvaNova({ codigo, provas, canchas, aoMudar }: { codigo: string; provas: readonly ModalidadeRodeio[]; canchas: z.infer<typeof canchasSchema>["canchas"]; aoMudar: () => void }) {
  const { aberto, irPara } = usarCadastro(), consulta = usarLeitura("modalidades/modelos", modelosSchema, 600_000), { dados } = consulta;
  const modelo = dados?.modelos.find((item) => item.codigo === codigo) ?? null, ativas = canchas.filter(({ ativa }) => ativa === 1);
  const voltar = () => irPara({ area: "provas", item: MODELOS });
  const ordem = String(Math.max(0, ...provas.map(({ ordem_exibicao }) => ordem_exibicao)) + 1), cancha = ativas.length === 1 ? ativas[0]?.id ?? "" : "";
  const inicial = { ...(modelo ? formularioDaProva(modelo.modalidade) : provaEmBranco()), ordem, cancha };
  return <section aria-label="Prova nova"><Voltar titulo={modelo ? `Incluir ${modelo.nome}` : "Incluir outra prova"} texto="Voltar aos modelos" aoVoltar={voltar} />
    <EstadoLeitura consultas={[consulta]}>{dados && (!aberto ? <p>O cadastro está fechado.</p> : modelo || codigo === EM_BRANCO ? <ProvaFormulario prova={null} inicial={inicial} modelo={modelo} canchas={canchas} aoMudar={aoMudar} aoVoltar={voltar} /> : <p className="alerta">Este modelo não existe. Volte e escolha outro.</p>)}</EstadoLeitura></section>;
}
function ProvaGravada({ prova, canchas, aoMudar }: { prova: ModalidadeRodeio; canchas: z.infer<typeof canchasSchema>["canchas"]; aoMudar: () => void }) {
  const { irPara } = usarCadastro(), { dados } = usarLeitura("modalidades/modelos", modelosSchema, 600_000), voltar = () => irPara({ area: "provas" });
  return <section aria-label={prova.nome}><Voltar titulo={prova.nome} aoVoltar={voltar} /><ProvaFormulario prova={prova} modelo={dados?.modelos.find(({ nome }) => mesmoNome(nome, prova.nome)) ?? null} canchas={canchas} aoMudar={aoMudar} aoVoltar={voltar} /></section>;
}

export function Provas({ item, modelo }: { item: string; modelo: string }) {
  const { aberto, irPara } = usarCadastro(), consultaProvas = usarLeitura("modalidades", provasSchema), consultaCanchas = usarLeitura("canchas?todas=1", canchasSchema);
  const provas = useMemo(() => [...consultaProvas.dados?.modalidades ?? []].sort((a, b) => a.ordem_exibicao - b.ordem_exibicao || a.nome.localeCompare(b.nome, "pt-BR")), [consultaProvas.dados]), canchas = consultaCanchas.dados?.canchas ?? [];
  const aberta = provas.find(({ id }) => id === item);
  return <EstadoLeitura consultas={[consultaProvas, consultaCanchas]}>{item === MODELOS && aberto ? <EscolherModelo provas={provas} />
    : item === NOVA ? <ProvaNova key={modelo} codigo={modelo} provas={provas} canchas={canchas} aoMudar={consultaProvas.atualizar} />
    : aberta ? <ProvaGravada key={aberta.id} prova={aberta} canchas={canchas} aoMudar={consultaProvas.atualizar} />
    : <section aria-label="Provas"><div className="titulo-acao"><h2>Provas</h2>{aberto && <button type="button" className="principal" onClick={() => irPara({ area: "provas", item: MODELOS })}>Incluir prova</button>}</div>
      {item && item !== MODELOS && <p className="alerta">Esta prova não está mais no cadastro.</p>}
      {canchas.every(({ ativa }) => ativa === 0) && aberto && <p className="aviso-comissao">Nenhuma cancha ativa. Dá para cadastrar as provas agora e marcar a cancha depois.</p>}
      <ul>{provas.map((prova) => <Prova key={prova.id} prova={prova} cancha={canchas.find(({ id }) => id === prova.cancha_padrao_id)?.nome} aoMudar={consultaProvas.atualizar} />)}</ul>{provas.length === 0 && <p>Nenhuma prova cadastrada.</p>}</section>}</EstadoLeitura>;
}
