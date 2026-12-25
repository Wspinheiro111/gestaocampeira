"use client";

import { useState } from "react";
import { v7 } from "uuid";
import { computadorParqueSchema } from "@gestao-campeira/contracts";
import type { ComputadorParque, RodeioConfigurado } from "@gestao-campeira/contracts";
import { cadastroAberto, comandoDoHub, esperaComputadorNovo, listar } from "../../../lib/cadastro";
import { quando } from "../../../lib/painel";
import { usarRascunho } from "../../rascunho";
import { usarTerminal } from "../../terminal";
import { Assinatura } from "../assinatura";
import { EstadoLeitura, usarCadastro, usarLeitura } from "./contexto";

type EmUso = NonNullable<ComputadorParque["atual"]>;
type Situacao = RodeioConfigurado["status"];
const recebido = ({ ultima_seq, ultimo_registro_em }: EmUso) => ultima_seq === 0 ? "ainda não recebeu nenhum registro" : `recebeu até o registro nº ${ultima_seq}${ultimo_registro_em ? `, de ${quando(ultimo_registro_em)}` : ""}`;

function Copiavel({ rotulo, valor }: { rotulo: string; valor: string }) {
  const { avisar } = usarCadastro();
  async function copiar() {
    try { await navigator.clipboard.writeText(valor); avisar(`Copiado: ${rotulo}.`); }
    catch { avisar(`Não deu para copiar. Selecione e copie à mão: ${valor}`); }
  }
  return <><p className="endereco">{valor}</p><button type="button" className="link" aria-label={`Copiar: ${rotulo}`} onClick={() => { void copiar(); }}>Copiar</button></>;
}

/** O que a pessoa viu ao abrir fica preso aqui: se a nuvem receber algo novo no meio, o computador antigo está vivo e a troca para. */
function Trocar({ atual, aoTrocar, aoVoltar }: { atual: EmUso; aoTrocar: () => void; aoVoltar: () => void }) {
  const { rodeio, ocupado, enviar } = usarTerminal(), [visto, setVisto] = useState(atual), [novo] = useState(() => v7()), [desligado, setDesligado] = useState(false), [recusa, setRecusa] = useState(""), mudou = atual.ultima_seq !== visto.ultima_seq || atual.device_id !== visto.device_id;
  usarRascunho(desligado);
  return <Assinatura semPin botao="Trocar o computador" exemplo="Notebook caiu na água e não liga mais" pronto={desligado && !mudou} falta={mudou ? undefined : "Marque que o computador antigo está desligado para continuar."} recusa={recusa} aoVoltar={aoVoltar}
    aoAssinar={({ motivo }) => { setRecusa(""); enviar({ caminho: `/api/v1/rodeios/${rodeio}/trocar-hub`, descricao: "troca do computador do parque", corpo: { client_mutation_id: v7(), device_novo: novo, ultima_seq: visto.ultima_seq, motivo }, resposta: computadorParqueSchema }, (resposta) => {
      if (resposta.tipo === "RECUSADO") { setRecusa(resposta.campos[0]?.mensagem ?? resposta.mensagem); return; }
      aoTrocar();
    }); }}>
    <p>A nuvem <strong>{recebido(visto)}</strong>. O que o computador antigo gravou depois disso <strong>não vai para o novo</strong>. As armadas continuam nos tablets dos jurados, que oferecem o reenvio. Inscrição, pagamento e chamada feitos depois desse ponto precisam ser refeitos.</p>
    {mudou ? <div className="alerta" role="alert"><p>Chegou registro novo depois que você abriu esta tela: o computador atual ainda está funcionando. Se ele voltou, não troque.</p><p><button type="button" disabled={ocupado} onClick={() => { setVisto(atual); setDesligado(false); }}>Conferir de novo</button></p></div>
      : <label className="marcar"><input type="checkbox" checked={desligado} disabled={ocupado} onChange={(evento) => setDesligado(evento.target.checked)} />O computador antigo está desligado e não vai mais ser usado neste rodeio.</label>}
  </Assinatura>;
}

function Preparar({ atual }: { atual: EmUso }) {
  const { rodeio } = usarTerminal();
  return <section className="bloco" aria-label="Preparar o computador novo"><h3>Preparar o computador novo</h3><p>A troca está registrada, e o computador novo ainda não mandou nenhum registro. Quem cuida da instalação segue estes passos:</p>
    <ol className="passos"><li className="ficha"><div className="ficha-texto"><h4>Deixe o antigo desligado</h4><p>Sem internet ele não fica sabendo da troca e continuaria aceitando armadas que ninguém vai receber.</p></div></li>
      <li className="ficha"><div className="ficha-texto"><h4>Configure o novo</h4><p>Banco vazio, as mesmas chaves do antigo e esta identificação em <strong>HUB_DEVICE_ID</strong>:</p><Copiavel rotulo="identificação do computador novo" valor={atual.device_id} /></div></li>
      <li className="ficha"><div className="ficha-texto"><h4>Ligue o Hub no lugar do antigo</h4><p>Com internet e no mesmo endereço da rede do parque, para os tablets e as telas acharem sozinhos.</p></div></li>
      <li className="ficha"><div className="ficha-texto"><h4>Refaça o rodeio</h4><p>Com o Hub ligado, rode este comando no computador novo:</p><Copiavel rotulo="comando de recuperação" valor={comandoDoHub("recuperar", rodeio)} /></div></li>
      <li className="ficha"><div className="ficha-texto"><h4>Confira antes de seguir</h4><p>Cada tablet de jurado avisa que o Hub mudou, mostra as armadas que faltam e oferece reenviar. Depois compare a brete de cada cancha com o que o narrador tem.</p></div></li></ol>
    <p className="dica">Este quadro some quando chegar o primeiro registro do computador novo.</p></section>;
}

/** Entre iniciar a operação e o computador assumir, ninguém escreve: nem a nuvem, nem o parque. */
function Carregar({ situacao }: { situacao: Situacao }) {
  const { rodeio } = usarTerminal();
  if (situacao !== "EM_ANDAMENTO") return <p>{cadastroAberto(situacao) ? <>Nenhum computador assumiu ainda, e está certo: isso vem depois do pré-voo aprovado e de iniciar a operação. <a href={`/painel/pre-voo?rodeio=${rodeio}`}>Ir para o pré-voo</a></> : "Nenhum computador do parque assumiu este rodeio."}</p>;
  return <section className="bloco" aria-label="Carregar o rodeio no computador"><h3>Falta carregar o rodeio no computador</h3><p>A operação foi iniciada e nenhum computador do parque assumiu. Até lá não entra inscrição no balcão nem armada. Com o Hub ligado e com internet, rode no computador do parque:</p><Copiavel rotulo="comando para carregar o rodeio" valor={comandoDoHub("carregar", rodeio)} />
    <p className="dica">Esta tela muda sozinha quando ele assumir. Depois disso, outro computador só entra por uma troca.</p></section>;
}

/** Quem comanda o rodeio no parque, e a troca quando ele se perde. Quem entra é a direção; a nuvem confere tudo de novo. */
export function Computador({ situacao }: { situacao: Situacao }) {
  const { ocupado, conectado } = usarTerminal(), { avisar } = usarCadastro(), consulta = usarLeitura("hub", computadorParqueSchema, 5_000), [trocando, setTrocando] = useState(false);
  const { dados } = consulta, atual = dados?.atual ?? null, preparando = dados !== null && esperaComputadorNovo(dados);
  return <section aria-label="Computador do parque"><h2>Computador do parque</h2><p>O computador que comanda o rodeio funciona sem internet e manda uma cópia de cada registro para a nuvem. Se ele quebrar ou for roubado, outro refaz o rodeio a partir dessa cópia.</p>
    <EstadoLeitura consultas={[consulta]}>{dados && !atual && <Carregar situacao={situacao} />}
      {dados && atual && <><section className="bloco" aria-label="Computador em uso"><h3>{preparando ? "Escolhido para assumir" : "Em uso agora"}</h3><p>{preparando ? `Indicado em ${quando(atual.assumiu_em)}, ainda sem mandar nada.` : `Assumiu o rodeio em ${quando(atual.assumiu_em)}.`} A nuvem {recebido(atual)}.</p><p className="dica">Identificação: <span className="endereco">{atual.device_id}</span></p>
        {dados.outros_rodeios.length > 0 && <p className="aviso-comissao">Este computador também comanda: {listar(dados.outros_rodeios)}. Cada rodeio pede a própria troca, para um computador diferente.</p>}</section>
        {preparando && <Preparar atual={atual} />}
        <section className="bloco" aria-label="Trocar de computador"><h3>Trocar de computador</h3>{dados.impedimento ? <p>{dados.impedimento}</p> : trocando
          ? <Trocar atual={atual} aoVoltar={() => setTrocando(false)} aoTrocar={() => { setTrocando(false); consulta.atualizar(); avisar("Troca registrada. O computador antigo não é mais aceito."); }} />
          : <><p>{preparando ? "Só troque outra vez se o computador novo também se perder." : "Só para quando o computador atual não volta mais. Falta de internet não é motivo: ele continua funcionando e envia tudo quando ela voltar. Se ele não liga mas o disco ainda abre, chame quem cuida da instalação antes: copiar o banco para outro computador não perde nada."}</p><div className="botoes"><button type="button" disabled={ocupado || !conectado} onClick={() => setTrocando(true)}>Trocar o computador…</button></div></>}</section>
        {dados.trocas.length > 0 && <section className="bloco" aria-label="Trocas feitas"><h3>Trocas feitas</h3><ul>{dados.trocas.map((troca) => <li key={troca.device_novo} className="ficha"><div className="ficha-texto"><h4>{quando(troca.criado_em)}, por {troca.por}</h4><p>{troca.motivo}</p><p className="dica">A nuvem tinha {troca.ultima_seq === 0 ? "nenhum registro" : `até o registro nº ${troca.ultima_seq}`}.</p></div></li>)}</ul></section>}</>}
    </EstadoLeitura></section>;
}
