"use client";

import { useState } from "react";
import { v7 } from "uuid";
import { z } from "zod";
import { configuracaoRodeioSchema, equipeRodeioSchema, rodeioConfiguradoSchema } from "@gestao-campeira/contracts";
import type { ConfiguracaoRodeio } from "@gestao-campeira/contracts";
import { origemDoPortal } from "../../../lib/api";
import { diaPorExtenso, passosDoPreparo } from "../../../lib/cadastro";
import { usarTerminal } from "../../terminal";
import { canchasSchema } from "./canchas";
import { EstadoLeitura, usarCadastro, usarLeitura } from "./contexto";
import { provasSchema } from "./provas";

const abertoSchema = z.object({ rodeio: rodeioConfiguradoSchema });
const SITUACAO = { PRONTO: "Pronto", FALTA: "Falta", OPCIONAL: "Opcional" } as const;

/** Depois de abrir, o endereço está na rua: por isso a confirmação mostra o que o público vai encontrar. */
function AbrirInscricoes({ configuracao: { rodeio, pendencias }, faltas, aoMudar }: { configuracao: ConfiguracaoRodeio; faltas: string[]; aoMudar: () => void }) {
  const { ocupado, conectado, enviar } = usarTerminal(), { avisar } = usarCadastro(), [confirmando, setConfirmando] = useState(false), [recusa, setRecusa] = useState("");
  if (pendencias.length) return <section className="bloco" aria-label="Abrir as inscrições"><h3>Abrir as inscrições</h3><p>Antes disso, falta:</p><ul className="faltas">{pendencias.map((texto) => <li key={texto}>{texto}</li>)}</ul></section>;
  return <section className="bloco" aria-label="Abrir as inscrições"><h3>Abrir as inscrições</h3>
    <p>A página <strong>{origemDoPortal()}/r/{rodeio.slug}</strong> entra no ar, com inscrição, Pix e pré-fila. O endereço não muda mais, e trocar data, lugar ou cartão passa a pedir motivo.</p>
    {recusa && <p className="alerta" role="alert">{recusa}</p>}
    {!confirmando ? <div className="botoes"><button type="button" className="principal" disabled={ocupado || !conectado} onClick={() => { setRecusa(""); setConfirmando(true); }}>Abrir as inscrições…</button></div>
      : <div className="confirmacao" role="group" aria-label="Confirmar a abertura"><p>Abrir as inscrições do <strong>{rodeio.nome}</strong>, que começa {diaPorExtenso(rodeio.data_inicio)}?</p>{faltas.length > 0 && <><p>Dá para abrir assim e completar depois:</p><ul className="marcadores">{faltas.map((texto) => <li key={texto}>{texto}</li>)}</ul></>}
        <div className="botoes"><button type="button" className="principal" autoFocus disabled={ocupado || !conectado} onClick={() => { enviar({ caminho: `/api/v1/rodeios/${rodeio.id}/abrir-inscricoes`, descricao: "abertura das inscrições", corpo: { client_mutation_id: v7(), versao_esperada: rodeio.updated_at }, resposta: abertoSchema }, (resposta) => {
          setConfirmando(false); aoMudar();
          if (resposta.tipo === "RECUSADO") setRecusa(resposta.mensagem); else avisar("Inscrições abertas. A página do rodeio já está no ar.");
        }); }}>Abrir agora</button><button type="button" className="link" disabled={ocupado} onClick={() => setConfirmando(false)}>Voltar</button></div></div>}</section>;
}

export function Preparacao({ aoMudar }: { aoMudar: () => void }) {
  const { aberto, irPara } = usarCadastro(), configuracao = usarLeitura("configuracao", configuracaoRodeioSchema), canchas = usarLeitura("canchas?todas=1", canchasSchema), provas = usarLeitura("modalidades", provasSchema), equipe = usarLeitura("equipe", equipeRodeioSchema);
  const pronto = configuracao.dados && canchas.dados && provas.dados && equipe.dados ? { configuracao: configuracao.dados, passos: passosDoPreparo({ canchas: canchas.dados.canchas, provas: provas.dados.modalidades, equipe: equipe.dados.equipe, patrocinadores: configuracao.dados.patrocinadores }) } : null;
  return <section aria-label="Preparação"><h2>Preparação</h2><EstadoLeitura consultas={[configuracao, canchas, provas, equipe]}>{pronto && <>
    <p>Começa {diaPorExtenso(pronto.configuracao.rodeio.data_inicio)}, em {pronto.configuracao.rodeio.local_parque}, {pronto.configuracao.rodeio.cidade}. {pronto.configuracao.inscricoes > 0 && (pronto.configuracao.inscricoes === 1 ? "1 equipe inscrita até agora." : `${pronto.configuracao.inscricoes} equipes inscritas até agora.`)}</p>
    <ol className="passos">{pronto.passos.map(({ area, titulo, texto, situacao }) => <li key={area} className="ficha"><div className="ficha-texto"><h3>{titulo} <span className={situacao === "PRONTO" ? "etiqueta etiqueta-ok" : "etiqueta"}>{SITUACAO[situacao]}</span></h3><p>{texto}</p></div><button type="button" aria-label={`Abrir ${titulo}`} onClick={() => irPara({ area })}>Abrir</button></li>)}</ol>
    {pronto.configuracao.rodeio.status === "RASCUNHO" && <AbrirInscricoes configuracao={pronto.configuracao} faltas={pronto.passos.filter(({ situacao }) => situacao === "FALTA").map(({ titulo, texto }) => `${titulo}: ${texto}`)} aoMudar={() => { configuracao.atualizar(); aoMudar(); }} />}
    {pronto.configuracao.rodeio.status !== "RASCUNHO" && <section className="bloco" aria-label="Página do rodeio"><h3>Página do rodeio</h3><p><a href={`${origemDoPortal()}/r/${pronto.configuracao.rodeio.slug}`} target="_blank" rel="noreferrer">{origemDoPortal()}/r/{pronto.configuracao.rodeio.slug}</a></p><div className="botoes"><button type="button" onClick={() => irPara({ area: "links" })}>Cartaz com QR Code</button></div></section>}
    {aberto && <section className="bloco" aria-label="No parque"><h3>No parque, antes de começar</h3><p>O pré-voo confere o Hub, a impressora, os tablets e o plano de contingência. Sem ele aprovado, o rodeio não começa.</p><p><a href={`/painel/pre-voo?rodeio=${pronto.configuracao.rodeio.id}`}>Abrir o pré-voo</a></p></section>}</>}</EstadoLeitura></section>;
}
