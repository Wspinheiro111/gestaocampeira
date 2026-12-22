"use client";

import { useMemo, useState } from "react";
import { z } from "zod";
import { creditoListadoSchema, previaCreditosSchema, previaEncerramentoSchema, resultadoCreditosSchema, resultadoEncerramentoSchema } from "@gestao-campeira/contracts";
import type { PainelRodeio } from "@gestao-campeira/contracts";
import { identificar, reais } from "../../../lib/balcao-secretaria";
import { podeFazer, quemFaz } from "../../../lib/painel";
import { usarTerminal } from "../../terminal";
import { usarConsulta } from "../../usar-consulta";
import { Assinatura } from "../assinatura";

type Partes = { aoMudar: () => void; aoAvisar: (texto: string) => void };
const contar = (quantidade: number, um: string, varios: string) => `${quantidade} ${quantidade === 1 ? um : varios}`;

function Encerramento({ aoMudar, aoAvisar }: Partes) {
  const { rodeio, dispositivo, ocupado, consultar, enviar } = usarTerminal();
  const [ciente, setCiente] = useState<string | null>(null), [recusa, setRecusa] = useState("");
  const caminho = `/api/v1/rodeios/${rodeio}/encerrar-operacao`;
  const ler = useMemo(() => (sinal: AbortSignal) => consultar(caminho, previaEncerramentoSchema, sinal), [consultar, caminho]);
  const { dados, falha, atualizar } = usarConsulta("encerramento", ler, { intervaloMs: 8000 });
  return <section aria-label="Encerrar o rodeio" className="bloco"><h2>Encerrar o rodeio</h2><p>Use quando todas as provas terminaram. Depois de encerrado, o rodeio não pode ser reaberto neste Hub.</p>
    {falha && <p className="alerta" role="alert">{falha}</p>}{!dados && !falha && <p role="status">Conferindo o que falta…</p>}
    {dados && dados.impedimentos.length > 0 && <><h3>Resolva antes de encerrar</h3><ul className="faltas">{dados.impedimentos.map((texto) => <li key={texto}>{texto}</li>)}</ul></>}
    {dados && dados.alertas.length > 0 && <><h3>Fique sabendo</h3><ul className="lancamentos">{dados.alertas.map((texto) => <li key={texto}>{texto}</li>)}</ul></>}
    {dados && dados.impedimentos.length === 0 && <Assinatura semPin botao="Encerrar o rodeio" exemplo="Todas as provas concluídas e premiadas" pronto={ciente === dados.versao} falta="Confirme que leu o que está acima." recusa={recusa}
      aoAssinar={({ motivo }) => { setRecusa(""); enviar({ caminho, descricao: "ordem de encerramento", corpo: { ...identificar(dispositivo), motivo, versao_previa: dados.versao }, resposta: resultadoEncerramentoSchema }, (resposta) => {
        aoMudar(); atualizar();
        if (resposta.tipo === "RECUSADO") setRecusa(resposta.mensagem); else aoAvisar("Rodeio encerrado.");
      }); }}><label className="marcar"><input type="checkbox" disabled={ocupado} checked={ciente === dados.versao} onChange={(evento) => setCiente(evento.target.checked ? dados.versao : null)} />{dados.alertas.length ? "Li os avisos e quero encerrar o rodeio" : "Quero encerrar o rodeio"}</label></Assinatura>}
  </section>;
}

const SITUACAO = { NAO_INICIADA: "Não começou", EM_DISPUTA: "Em disputa", CONCLUIDA: "Concluída" } as const;
/** Cancelamento por chuva. Cada prova precisa de resposta própria: o sistema não decide por ninguém o que vira crédito. */
function Chuva({ aoMudar, aoAvisar }: Partes) {
  const { rodeio, dispositivo, ocupado, consultar, enviar } = usarTerminal();
  const [escolhas, setEscolhas] = useState<Readonly<Record<string, boolean | undefined>>>({}), [ciente, setCiente] = useState<string | null>(null), [recusa, setRecusa] = useState("");
  const caminho = `/api/v1/rodeios/${rodeio}/converter-creditos-chuva`;
  const ler = useMemo(() => (sinal: AbortSignal) => consultar(caminho, previaCreditosSchema, sinal), [consultar, caminho]);
  const { dados, falha, atualizar } = usarConsulta("creditos-previa", ler, { intervaloMs: 8000 });
  if (!dados) return falha ? <p className="alerta" role="alert">{falha}</p> : <p role="status">Calculando os créditos…</p>;
  const respostas = dados.modalidades.map((modalidade) => ({ ...modalidade, converter: modalidade.impedimento ? false : escolhas[modalidade.modalidade_id] }));
  const convertidas = respostas.filter(({ converter }) => converter), semResposta = respostas.some(({ converter }) => converter === undefined);
  const creditos = convertidas.reduce((soma, item) => soma + item.creditos, 0), valor = convertidas.reduce((soma, item) => soma + item.valor_centavos, 0);
  const chave = `${dados.versao}:${convertidas.map(({ modalidade_id }) => modalidade_id).join()}`;
  const falta = semResposta ? "Responda por todas as provas." : !convertidas.length ? "Escolha pelo menos uma prova para virar crédito." : ciente !== chave ? "Confirme que leu o aviso." : "";
  return <>{falha && <p className="alerta" role="alert">{falha}</p>}<p className="aviso-comissao">{dados.aviso}</p>
    {dados.alertas.length > 0 && <ul className="lancamentos">{dados.alertas.map((texto) => <li key={texto}>{texto}</li>)}</ul>}
    {dados.modalidades.length === 0 ? <p>Nenhuma prova tem inscrição paga para virar crédito.</p> : <><table><thead><tr><th scope="col">Prova</th><th scope="col">Inscrições pagas</th><th scope="col">Valor</th><th scope="col">Vira crédito?</th></tr></thead><tbody>{respostas.map(({ modalidade_id: id, nome, situacao, impedimento, inscricoes, valor_centavos, converter }) => <tr key={id}>
      <th scope="row">{nome}<span className="etiqueta">{SITUACAO[situacao]}</span></th><td className="numero">{inscricoes}</td><td className="numero">{reais(valor_centavos)}</td>
      <td>{impedimento ?? <fieldset className="sim-nao" disabled={ocupado}><legend className="oculto">{nome} vira crédito?</legend><label><input type="radio" name={`converter-${id}`} checked={converter === true} onChange={() => setEscolhas((atual) => ({ ...atual, [id]: true }))} />Sim</label><label><input type="radio" name={`converter-${id}`} checked={converter === false} onChange={() => setEscolhas((atual) => ({ ...atual, [id]: false }))} />Não</label></fieldset>}</td></tr>)}</tbody></table>
      <Assinatura botao="Cancelar o rodeio e gerar créditos" exemplo="Cancha alagada, rodeio cancelado pela patronagem" pronto={!falta} falta={falta} recusa={recusa} aoAssinar={({ pin, motivo }) => { setRecusa(""); enviar({
        caminho, descricao: "conversão em créditos", comPin: true, resposta: resultadoCreditosSchema, corpo: { ...identificar(dispositivo), pin, motivo, versao_previa: dados.versao, modalidades: respostas.map(({ modalidade_id, converter }) => ({ modalidade_id, converter: converter === true })) },
      }, (resposta) => {
        aoMudar(); atualizar();
        if (resposta.tipo === "RECUSADO") setRecusa(resposta.mensagem); else aoAvisar(`Rodeio cancelado por chuva. ${contar(resposta.dados.creditos, "crédito gerado", "créditos gerados")}, ${reais(resposta.dados.valor_centavos)} no total.`);
      }); }}>
        {convertidas.length > 0 && <div className="efeito"><p><strong>Serão gerados {contar(creditos, "crédito", "créditos")}, {reais(valor)} no total.</strong></p></div>}
        <label className="marcar"><input type="checkbox" disabled={ocupado} checked={ciente === chave} onChange={(evento) => setCiente(evento.target.checked ? chave : null)} />Li o aviso: o rodeio será cancelado e isso não pode ser desfeito</label></Assinatura></>}</>;
}

const creditosSchema = z.object({ creditos: z.array(creditoListadoSchema) });
const USO = { DISPONIVEL: "Disponível", RESERVADO: "Reservado", UTILIZADO: "Usado" } as const;
function Creditos() {
  const { rodeio, consultar } = usarTerminal();
  const ler = useMemo(() => (sinal: AbortSignal) => consultar(`/api/v1/rodeios/${rodeio}/creditos`, creditosSchema, sinal), [consultar, rodeio]);
  const { dados, falha } = usarConsulta("creditos", ler, { intervaloMs: 15_000 });
  if (!dados) return falha ? <p className="alerta" role="alert">{falha}</p> : null;
  if (!dados.creditos.length) return <p>Nenhum crédito gerado neste rodeio.</p>;
  return <table><thead><tr><th scope="col">Competidor</th><th scope="col">Inscrição</th><th scope="col">Crédito</th><th scope="col">Situação</th></tr></thead><tbody>{dados.creditos.map((credito) => <tr key={credito.id}><th scope="row">{credito.competidor}</th><td>{credito.codigo_formacao ?? (credito.saldo_de_outro_credito ? "Saldo de outro crédito" : "–")}</td><td className="numero">{reais(credito.valor_centavos)}</td><td>{USO[credito.situacao]}</td></tr>)}</tbody></table>;
}

export function Encerrar({ rodeio: { status }, ...partes }: { rodeio: PainelRodeio["rodeio"] } & Partes) {
  const { sessao: { papel } } = usarTerminal();
  const [chuva, setChuva] = useState(false), andamento = status === "EM_ANDAMENTO";
  return <>
    {status === "ENCERRADO" && <p className="confere">O rodeio está encerrado. Deixe o Hub ligado e com internet até a nuvem ficar em dia.</p>}
    {status === "CANCELADO_CHUVA" && <p className="confere">O rodeio foi cancelado por chuva.</p>}
    {andamento && podeFazer(papel, "ENCERRAR") && <Encerramento {...partes} />}
    {(andamento || status === "CANCELADO_CHUVA") && <section aria-label="Cancelamento por chuva" className="bloco"><h2>{andamento ? "Cancelar por chuva" : "Créditos gerados"}</h2>
      {!podeFazer(papel, "CHUVA") ? <p>Quem {andamento ? "cancela e gera os créditos" : "consulta os créditos"}: {quemFaz("CHUVA")}.</p> : !andamento ? <Creditos /> : chuva ? <><Chuva {...partes} /><p><button type="button" className="link" onClick={() => setChuva(false)}>Desistir</button></p></>
        : <><p>Transforma as inscrições pagas em crédito para o próximo rodeio da entidade. Não é o encerramento normal.</p><button type="button" onClick={() => setChuva(true)}>Ver o que viraria crédito…</button></>}</section>}
  </>;
}
