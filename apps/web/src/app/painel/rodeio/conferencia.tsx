"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { armadasVoltaSchema, AVISO_HOMOLOGACAO, previaHomologacaoSchema, resultadoBinarioSchema, utcTimestampSchema, uuidV7Schema, woDeclaradoSchema } from "@gestao-campeira/contracts";
import type { ArmadasVolta, DecisaoComissao, PreviaHomologacao, ProvaPainel, VoltaPainel } from "@gestao-campeira/contracts";
import { identificar } from "../../../lib/balcao-secretaria";
import { aceitaRacha, DECISOES, efeitoDaHomologacao, equipes, podeFazer, quando, situacaoSugerida, tituloVolta } from "../../../lib/painel";
import { nomeForca, RESULTADOS } from "../../../lib/telas-midia";
import { usarTerminal } from "../../terminal";
import { usarConsulta } from "../../usar-consulta";
import { Assinatura } from "../assinatura";
import { Voltar } from "../voltar";

type Resultado = z.infer<typeof resultadoBinarioSchema>;
type Equipe = ArmadasVolta["equipes"][number]; type Integrante = Equipe["integrantes"][number]; type Armada = Integrante["armadas"][number];
const homologadaSchema = z.object({ volta_id: uuidV7Schema, proxima_volta_id: uuidV7Schema.optional(), campeao_inscricao_id: uuidV7Schema.optional(), finais: z.array(z.object({ volta_id: uuidV7Schema, forca: z.string() })).optional(), homologada_em: utcTimestampSchema });
const revisadaSchema = z.object({ julgamento_id: uuidV7Schema }), rechamadaSchema = z.object({ inscricao_id: uuidV7Schema, situacao: z.enum(["NA_BRETE", "AGUARDANDO"]) });
const SITUACAO_FILA = { AGUARDANDO: "Aguardando", NA_BRETE: "Na brete", CONCLUIDO: "", PULADO: "Pulada" } as const;

/** Equipe pulada só sai da espera por decisão assinada: ou volta a ser chamada, ou a comissão assina o W.O. */
function Pulada({ equipe, volta, aoMudar, aoAvisar }: { equipe: Equipe; volta: VoltaPainel; aoMudar: () => void; aoAvisar: (texto: string) => void }) {
  const { dispositivo, ocupado, conectado, enviar } = usarTerminal();
  const [aberto, setAberto] = useState<"CHAMAR" | "WO" | null>(null), [recusa, setRecusa] = useState("");
  const corpo = { volta_id: volta.id, inscricao_id: equipe.inscricao_id }, nomes = equipe.integrantes.map(({ nome }) => nome).join(" e ");
  const abrir = (qual: typeof aberto) => { setRecusa(""); setAberto(qual); };
  return <li className="ficha ficha-alta"><div className="ficha-texto"><h4><span>{equipe.codigo_formacao}</span> {nomes}</h4>
      {equipe.pulo && <p>Pulada por {equipe.pulo.responsavel} em {quando(equipe.pulo.em)}: “{equipe.pulo.motivo}”</p>}
      {aberto === "CHAMAR" && <Assinatura semPin focar botao="Chamar de novo" exemplo="Equipe se apresentou ao narrador" recusa={recusa} aoVoltar={() => abrir(null)}
        aoAssinar={({ motivo }) => { setRecusa(""); enviar({ caminho: `/api/v1/canchas/${volta.cancha_id}/rechamar`, descricao: "nova chamada", corpo: { ...identificar(dispositivo), ...corpo, motivo }, resposta: rechamadaSchema }, (resposta) => {
          aoMudar();
          if (resposta.tipo === "RECUSADO") setRecusa(resposta.mensagem); else aoAvisar(`${equipe.codigo_formacao} ${resposta.dados.situacao === "NA_BRETE" ? "foi direto para a brete." : "voltou para a fila, na posição do sorteio."}`);
        }); }} />}
      {aberto === "WO" && <Assinatura focar botao="Assinar o W.O." exemplo="Chamada três vezes pelo narrador, não se apresentou" recusa={recusa} aoVoltar={() => abrir(null)}
        aoAssinar={({ pin, motivo }) => { setRecusa(""); enviar({ caminho: `/api/v1/canchas/${volta.cancha_id}/declarar-wo`, descricao: "decisão de W.O.", comPin: true, corpo: { ...identificar(dispositivo), ...corpo, pin, motivo }, resposta: woDeclaradoSchema }, (resposta) => {
          aoMudar();
          if (resposta.tipo === "RECUSADO") setRecusa(resposta.mensagem); else aoAvisar(`W.O. de ${equipe.codigo_formacao} assinado: ${resposta.dados.armadas === 1 ? "1 armada registrada" : `${resposta.dados.armadas} armadas registradas`} como W.O.`);
        }); }}><p>As armadas que faltam nesta volta ficam registradas como W.O. A equipe não volta para a brete. Um engano só se corrige revisando armada por armada.</p></Assinatura>}</div>
    {!aberto && <div className="botoes"><button type="button" disabled={ocupado || !conectado} aria-label={`Chamar de novo ${equipe.codigo_formacao}`} onClick={() => abrir("CHAMAR")}>Chamar de novo…</button><button type="button" disabled={ocupado || !conectado} aria-label={`Assinar W.O. de ${equipe.codigo_formacao}`} onClick={() => abrir("WO")}>Assinar W.O.</button></div>}</li>;
}

type Alvo = { equipe: Equipe; integrante: Integrante; armada: Armada };
/** A revisão nunca apaga: o Hub grava uma nova versão da armada e guarda a anterior com quem decidiu e por quê. */
function Revisao({ alvo: { equipe, integrante, armada }, canchaId, aoFechar, aoMudar, aoAvisar }: { alvo: Alvo; canchaId: string; aoFechar: () => void; aoMudar: () => void; aoAvisar: (texto: string) => void }) {
  const { dispositivo, ocupado, enviar } = usarTerminal();
  const [conflito] = armada.conflitos, [resultado, setResultado] = useState<Resultado | null>(null), [recusa, setRecusa] = useState("");
  const titulo = useRef<HTMLHeadingElement>(null);
  useEffect(() => { titulo.current?.focus(); }, []);
  // Sem divergência, repetir o mesmo resultado não é uma revisão.
  const igual = !conflito && resultado === armada.resultado;
  return <Assinatura botao={conflito ? "Assinar a decisão" : "Assinar a revisão"} exemplo="Comissão conferiu o vídeo da armada" pronto={resultado !== null && !igual} falta={igual ? "A armada já está com este resultado." : "Escolha o resultado que vale."} recusa={recusa} aoVoltar={aoFechar}
    aoAssinar={({ pin, motivo }) => { if (!resultado) return; setRecusa(""); enviar({ caminho: `/api/v1/canchas/${canchaId}/julgamentos/${(conflito ?? armada).julgamento_id}/revisar`, descricao: "revisão da armada", comPin: true, corpo: { ...identificar(dispositivo), pin, motivo, resultado_binario: resultado }, resposta: revisadaSchema }, (resposta) => {
      aoMudar();
      if (resposta.tipo === "RECUSADO") { setRecusa(resposta.mensagem); return; }
      aoAvisar(`${equipe.codigo_formacao}, armada ${armada.numero} de ${integrante.nome}: vale ${RESULTADOS[resultado]}.`); aoFechar();
    }); }}>
    <h4 ref={titulo} tabIndex={-1}>Armada {armada.numero} de {integrante.nome} ({equipe.codigo_formacao})</h4>
    <ul className="lancamentos"><li>Vale hoje: <strong>{RESULTADOS[armada.resultado]}</strong>, {armada.juiz ? `lançada por ${armada.juiz}` : "sem jurado"} em {quando(armada.registrada_em)}{armada.revisada && " (já revisada pela comissão)"}.</li>
      {armada.conflitos.map((item) => <li key={item.julgamento_id}>Chegou diferente: <strong>{RESULTADOS[item.resultado]}</strong>, {item.juiz ? `lançada por ${item.juiz}` : "sem jurado"} em {quando(item.registrada_em)}.</li>)}</ul>
    <fieldset disabled={ocupado}><legend>Resultado que vale</legend>{resultadoBinarioSchema.options.map((opcao) => <label key={opcao}><input type="radio" name="resultado" value={opcao} checked={resultado === opcao} onChange={() => setResultado(opcao)} />{RESULTADOS[opcao]}</label>)}</fieldset></Assinatura>;
}

function Homologar({ previa, volta, prova, aoMudar, aoHomologar }: { previa: PreviaHomologacao; volta: VoltaPainel; prova: ProvaPainel; aoMudar: () => void; aoHomologar: (texto: string) => void }) {
  const { dispositivo, ocupado, enviar } = usarTerminal();
  const [escolha, setEscolha] = useState<DecisaoComissao | null>(null), [recusa, setRecusa] = useState("");
  // As marcas valem para os números que estavam na tela. Se eles mudarem, é preciso conferir de novo.
  const [conferida, setConferida] = useState<string | null>(null), [ciente, setCiente] = useState<string | null>(null);
  const efeito = efeitoDaHomologacao(previa, escolha);
  if (!efeito) return null;
  const nome = (id: string) => { const equipe = previa.equipes.find(({ inscricao_id }) => inscricao_id === id); return equipe ? `${equipe.codigo_formacao}, ${equipe.integrantes.join(" e ")}` : id; };
  const mudou = conferida !== null && conferida !== previa.versao, semForca = efeito.semForca.length > 0;
  const falta = efeito.decisoes.length && !escolha ? "A comissão precisa escolher como a disputa segue." : semForca && ciente !== previa.versao ? "Confirme as equipes que ficam fora das finais." : conferida !== previa.versao ? "Marque que os resultados foram conferidos." : "";
  return <section className="homologar" aria-label="Homologação"><h3>Homologar {tituloVolta(volta)}</h3>
    {efeito.situacao && <p>{efeito.situacao === "EQUIPE_UNICA" ? "Só uma equipe continua na disputa." : "Nenhuma equipe passou nesta volta."} O regulamento cadastrado não resolve este caso: a comissão decide.</p>}
    <Assinatura botao="Homologar a volta" exemplo="Resultados conferidos pela comissão" pronto={!falta} falta={falta} recusa={recusa} aoAssinar={({ pin, motivo }) => { setRecusa(""); enviar({
      caminho: `/api/v1/canchas/${volta.cancha_id}/voltas/${volta.id}/homologar`, descricao: "homologação da volta", comPin: true, resposta: homologadaSchema,
      corpo: { ...identificar(dispositivo), pin, motivo, versao_previa: previa.versao, ...(semForca ? { confirmar_sem_forca: true } : {}), ...(escolha && efeito.decisoes.length ? { decisao_comissao: escolha } : {}) },
    }, (resposta) => {
      aoMudar();
      if (resposta.tipo === "RECUSADO") { setRecusa(resposta.mensagem); return; }
      const { campeao_inscricao_id: campea, finais } = resposta.dados;
      aoHomologar(`${prova.nome}, ${tituloVolta(volta)}: homologada. ${campea ? `Campeã: ${nome(campea)}. Falta assinar a premiação.` : finais?.length ? `Finais prontas para o sorteio: ${finais.map(({ forca }) => nomeForca(forca)).join(", ")}.` : "A próxima volta está pronta para o sorteio."}`);
    }); }}>
      {efeito.decisoes.length > 0 && <fieldset disabled={ocupado}><legend>Decisão da comissão</legend>{efeito.decisoes.map((opcao) => <label key={opcao}><input type="radio" name="decisao" checked={escolha === opcao} onChange={() => setEscolha(opcao)} />{DECISOES[opcao]}</label>)}</fieldset>}
      {(efeito.frases.length > 0 || efeito.campea) && <div className="efeito"><p><strong>Ao homologar:</strong></p><ul>{efeito.frases.map((frase) => <li key={frase}>{frase}</li>)}{efeito.campea && <li>Campeã: <strong>{nome(efeito.campea)}</strong>.</li>}</ul></div>}
      {semForca && <><p>Ficam fora das finais, sem força:</p><ul className="lancamentos">{efeito.semForca.map((id) => <li key={id}>{nome(id)}</li>)}</ul>
        <label className="marcar"><input type="checkbox" disabled={ocupado} checked={ciente === previa.versao} onChange={(evento) => setCiente(evento.target.checked ? previa.versao : null)} />Confirmo que {efeito.semForca.length === 1 ? "esta equipe fica" : `estas ${equipes(efeito.semForca.length)} ficam`} fora das finais</label></>}
      {mudou && <p className="alerta" role="alert">Os resultados mudaram depois da sua conferência. Confira a tabela de novo.</p>}
      <label className="marcar"><input type="checkbox" disabled={ocupado} checked={conferida === previa.versao} onChange={(evento) => setConferida(evento.target.checked ? previa.versao : null)} />Conferi os resultados desta volta</label>
    </Assinatura></section>;
}

export function Conferencia({ volta, prova, aoMudar, aoAvisar, aoRacha, aoVoltar }: { volta: VoltaPainel; prova: ProvaPainel; aoMudar: () => void; aoAvisar: (texto: string) => void; aoRacha: () => void; aoVoltar: () => void }) {
  const { sessao: { papel }, consultar, ocupado } = usarTerminal();
  const caminho = `/api/v1/canchas/${volta.cancha_id}/voltas/${volta.id}`;
  const lerPrevia = useMemo(() => (sinal: AbortSignal) => consultar(`${caminho}/previa-homologacao`, previaHomologacaoSchema, sinal), [consultar, caminho]);
  const lerArmadas = useMemo(() => (sinal: AbortSignal) => consultar(`${caminho}/armadas`, armadasVoltaSchema, sinal), [consultar, caminho]);
  const previa = usarConsulta(`previa:${volta.id}`, lerPrevia, { intervaloMs: 5000 }), armadas = usarConsulta(`armadas:${volta.id}`, lerArmadas, { intervaloMs: 5000 });
  const [revisando, setRevisando] = useState<string | null>(null);
  const falha = previa.falha ?? armadas.falha, mudar = () => { previa.atualizar(); armadas.atualizar(); aoMudar(); };
  const topo = <><Voltar aoVoltar={aoVoltar} titulo={`${prova.nome}: ${tituloVolta(volta)}`} />{falha && <p className="alerta" role="alert">{falha}</p>}</>;
  if (!previa.dados || !armadas.dados) return <section aria-label="Conferência">{topo}{!falha && <p role="status">Carregando as armadas…</p>}</section>;
  const { revisavel, equipes: fila } = armadas.dados, homologada = previa.dados.status === "HOMOLOGADA";
  const puladas = fila.filter(({ status }) => status === "PULADO"), lancamentos = fila.flatMap((equipe) => equipe.integrantes.flatMap((integrante) => integrante.armadas.map((armada) => ({ equipe, integrante, armada }))));
  const divergentes = lancamentos.filter(({ armada }) => armada.conflitos.length > 0), aberta = lancamentos.find(({ armada }) => armada.julgamento_id === revisando);
  const sugestoes = new Map(previa.dados.resultados.map((linha) => [linha.inscricao_id, linha])), semArmada = volta.conflitos > divergentes.length;
  const armadasDe = fila.some(({ integrantes }) => integrantes.some((integrante) => integrante.armadas.length));
  return <section aria-label="Conferência" className="conferencia-volta">{topo}
    <p className="aviso-comissao">{AVISO_HOMOLOGACAO}</p>
    {homologada && <p className="confere">Volta homologada{volta.homologada_por && ` por ${volta.homologada_por}`}{volta.homologada_em && ` em ${quando(volta.homologada_em)}`}. Os lançamentos ficam só para consulta.</p>}
    {puladas.length > 0 && <section aria-label="Equipes puladas"><h3>{puladas.length === 1 ? "1 equipe pulada espera" : `${puladas.length} equipes puladas esperam`} decisão</h3><p className="dica">Sem decisão, a volta não pode ser homologada.</p><ul>{puladas.map((equipe) => <Pulada key={equipe.inscricao_id} equipe={equipe} volta={volta} aoMudar={mudar} aoAvisar={aoAvisar} />)}</ul></section>}
    {divergentes.length > 0 && <section aria-label="Resultados divergentes"><h3>{divergentes.length === 1 ? "1 armada chegou" : `${divergentes.length} armadas chegaram`} com resultados diferentes</h3><ul>{divergentes.map(({ equipe, integrante, armada }) => <li key={armada.julgamento_id} className="ficha"><p className="ficha-texto"><strong>{equipe.codigo_formacao}</strong> {integrante.nome}, armada {armada.numero}: vale {RESULTADOS[armada.resultado]}, chegou também {armada.conflitos.map(({ resultado }) => RESULTADOS[resultado]).join(" e ")}.</p>
      <button type="button" disabled={!revisavel || ocupado} aria-label={`Decidir a armada ${armada.numero} de ${integrante.nome}`} onClick={() => setRevisando(armada.julgamento_id)}>Decidir…</button></li>)}</ul></section>}
    {semArmada && <p className="alerta">Há divergência em uma armada que o jurado desfez. Ela volta a aparecer aqui quando ele lançar a armada de novo.</p>}
    {fila.length > 0 && <><h3>Armadas lançadas</h3>{revisavel && armadasDe && <p className="dica">Para corrigir uma armada, toque no resultado dela.</p>}
      <div className="rolagem"><table className="armadas" role="table"><thead role="rowgroup"><tr role="row">{["Ordem", "Equipe", "Armadas", "Positivas", "Sugestão"].map((titulo) => <th key={titulo} scope="col" role="columnheader">{titulo}</th>)}</tr></thead><tbody role="rowgroup">{fila.map((equipe) => {
        const sugestao = sugestoes.get(equipe.inscricao_id), estado = SITUACAO_FILA[equipe.status];
        return <Fragment key={equipe.inscricao_id}><tr role="row"><td role="cell" data-titulo="Ordem">{equipe.posicao}</td><th scope="row" role="rowheader"><span className="codigo-equipe">{equipe.codigo_formacao}</span>{estado && <span className="etiqueta">{estado}</span>}{equipe.wo && <span className="etiqueta" title={`“${equipe.wo.motivo}”`}>W.O. assinado por {equipe.wo.responsavel}</span>}</th>
            <td role="cell"><ul>{equipe.integrantes.map((integrante) => <li key={integrante.competidor_id}><span className="lacador">{integrante.nome}</span> {integrante.armadas.length === 0 && <span className="dica">nenhuma armada</span>}{integrante.armadas.map((armada) => {
              const rotulo = `${armada.numero}: ${RESULTADOS[armada.resultado]}${armada.revisada ? ", revisada" : ""}${armada.conflitos.length ? ", divergente" : ""}`, classe = `armada armada-${armada.resultado.toLowerCase()}${armada.conflitos.length ? " armada-divergente" : ""}`;
              return revisavel ? <button key={armada.julgamento_id} type="button" className={classe} disabled={ocupado} aria-expanded={revisando === armada.julgamento_id} aria-label={`Revisar armada ${armada.numero} de ${integrante.nome}, ${RESULTADOS[armada.resultado]}${armada.conflitos.length ? ", divergente" : ""}`} onClick={() => setRevisando(armada.julgamento_id)}>{rotulo}</button> : <span key={armada.julgamento_id} className={classe}>{rotulo}</span>;
            })}</li>)}</ul></td><td role="cell" className="numero" data-titulo="Positivas">{sugestao?.positivas ?? 0}</td><td role="cell" data-titulo="Sugestão">{sugestao ? situacaoSugerida(sugestao) : ""}</td></tr>
          {aberta?.equipe.inscricao_id === equipe.inscricao_id && <tr role="row" className="linha-revisao"><td role="cell" colSpan={5}><Revisao key={aberta.armada.julgamento_id} alvo={aberta} canchaId={volta.cancha_id} aoFechar={() => setRevisando(null)} aoMudar={mudar} aoAvisar={aoAvisar} /></td></tr>}</Fragment>;
      })}</tbody></table></div></>}
    {!homologada && !previa.dados.pronta_para_conferencia && fila.length > 0 && <p role="status">A homologação abre quando todas as equipes concluírem e não restar divergência nem equipe pulada.</p>}
    <Homologar previa={previa.dados} volta={volta} prova={prova} aoMudar={mudar} aoHomologar={(texto) => { aoAvisar(texto); aoVoltar(); }} />
    {aceitaRacha(volta, prova) && podeFazer(papel, "RACHA") && <p><button type="button" onClick={aoRacha}>As equipes querem rachar o prêmio…</button></p>}
  </section>;
}
