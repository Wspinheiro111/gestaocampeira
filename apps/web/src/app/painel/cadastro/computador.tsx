"use client";

import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { v7 } from "uuid";
import { computadoresSchema, computadorParqueSchema } from "@gestao-campeira/contracts";
import type { ComputadorParque, RodeioConfigurado } from "@gestao-campeira/contracts";
import { cadastroAberto, comandoDoHub, esperaComputadorNovo, listar } from "../../../lib/cadastro";
import { quando } from "../../../lib/painel";
import { codigoDaTroca } from "../../../lib/parque";
import { usarRascunho } from "../../rascunho";
import { usarTerminal } from "../../terminal";
import { usarConsulta } from "../../usar-consulta";
import { Assinatura } from "../assinatura";
import { CodigoAberto, NovoCodigo } from "../computadores/codigo";
import { Copiavel } from "../copiavel";
import { EstadoLeitura, usarCadastro, usarLeitura } from "./contexto";
import { Opcoes } from "./formulario";

type EmUso = NonNullable<ComputadorParque["atual"]>;
type Situacao = RodeioConfigurado["status"];
const recebido = ({ ultima_seq, ultimo_registro_em }: EmUso) => ultima_seq === 0 ? "ainda não recebeu nenhum registro" : `recebeu até o registro nº ${ultima_seq}${ultimo_registro_em ? `, de ${quando(ultimo_registro_em)}` : ""}`;

/** No computador instalado com código, um comando só resolve: ele pergunta à nuvem quais rodeios são dele e se é começo ou troca. */
const COMANDO_CARREGAR = "sudo campeira carregar", OUTRO = "OUTRO", PAGINA_COMPUTADORES = "/painel/computadores";
type Passo = { titulo: string; texto: ReactNode };
const Passos = ({ itens }: { itens: readonly Passo[] }) => <ol className="passos">{itens.map(({ titulo, texto }) => <li key={titulo} className="ficha"><div className="ficha-texto"><h4>{titulo}</h4>{texto}</div></li>)}</ol>;

/** O que a pessoa viu ao abrir fica preso aqui: se a nuvem receber algo novo no meio, o computador antigo está vivo e a troca para. */
function Trocar({ atual, reservas, instalacao, aoTrocar, aoVoltar }: { atual: EmUso; reservas: ComputadorParque["reservas"]; instalacao: boolean; aoTrocar: () => void; aoVoltar: () => void }) {
  const { rodeio, ocupado, enviar } = usarTerminal(), [visto, setVisto] = useState(atual), [novo] = useState(() => v7()), [desligado, setDesligado] = useState(false), [recusa, setRecusa] = useState(""), mudou = atual.ultima_seq !== visto.ultima_seq || atual.device_id !== visto.device_id;
  // Com uma reserva só, ela já vem marcada. Com mais de uma, quem está no parque é que sabe qual vai entrar.
  const [escolhido, setEscolhido] = useState(reservas.length === 1 ? reservas[0]?.device_id ?? "" : reservas.length ? "" : OUTRO);
  const opcoes = [...reservas.map(({ device_id, nome, maquina }) => ({ valor: device_id, nome, texto: `Já instalado, na máquina ${maquina}.` })), { valor: OUTRO, nome: "Outro computador", texto: "A instalação é feita depois da troca, com um código." }];
  const entra = escolhido === OUTRO ? novo : opcoes.find(({ valor }) => valor === escolhido)?.valor ?? "";
  usarRascunho(desligado);
  return <Assinatura semPin botao="Trocar o computador" exemplo="Notebook caiu na água e não liga mais" pronto={desligado && !mudou && entra !== ""} falta={mudou ? undefined : entra ? "Marque que o computador antigo está desligado para continuar." : "Escolha o computador que vai entrar."} recusa={recusa} aoVoltar={aoVoltar}
    aoAssinar={({ motivo }) => { setRecusa(""); enviar({ caminho: `/api/v1/rodeios/${rodeio}/trocar-hub`, descricao: "troca do computador do parque", corpo: { client_mutation_id: v7(), device_novo: entra, ultima_seq: visto.ultima_seq, motivo }, resposta: computadorParqueSchema }, (resposta) => {
      if (resposta.tipo === "RECUSADO") { setRecusa(resposta.campos[0]?.mensagem ?? resposta.mensagem); return; }
      aoTrocar();
    }); }}>
    <p>A nuvem <strong>{recebido(visto)}</strong>. O que o computador antigo gravou depois disso <strong>não vai para o novo</strong>. As armadas continuam nos tablets dos jurados, que oferecem o reenvio. Inscrição, pagamento e chamada feitos depois desse ponto precisam ser refeitos.</p>
    {instalacao && !mudou && <Opcoes rotulo="Quem vai entrar no lugar dele" caminho="device_novo" valor={escolhido} opcoes={opcoes} travado={ocupado} aoMudar={setEscolhido} />}
    {mudou ? <div className="alerta" role="alert"><p>Chegou registro novo depois que você abriu esta tela: o computador atual ainda está funcionando. Se ele voltou, não troque.</p><p><button type="button" disabled={ocupado} onClick={() => { setVisto(atual); setDesligado(false); }}>Conferir de novo</button></p></div>
      : <label className="marcar"><input type="checkbox" checked={desligado} disabled={ocupado} onChange={(evento) => setDesligado(evento.target.checked)} />O computador antigo está desligado e não vai mais ser usado neste rodeio.</label>}
  </Assinatura>;
}

const DESLIGADO: Passo = { titulo: "Deixe o antigo desligado", texto: <p>Sem internet ele não fica sabendo da troca e continuaria aceitando armadas que ninguém vai receber.</p> };
const CONFERIR: Passo = { titulo: "Confira antes de seguir", texto: <p>Cada tablet de jurado avisa que o Hub mudou, mostra as armadas que faltam e oferece reenviar. Depois compare a brete de cada cancha com o que o narrador tem.</p> };

function PreparoManual({ atual }: { atual: EmUso }) {
  const { rodeio } = usarTerminal(), { avisar } = usarCadastro();
  return <Passos itens={[DESLIGADO,
    { titulo: "Configure o novo", texto: <><p>Banco vazio, as mesmas chaves do antigo e esta identificação em <strong>HUB_DEVICE_ID</strong>:</p><Copiavel rotulo="identificação do computador novo" valor={atual.device_id} aoAvisar={avisar} /></> },
    { titulo: "Ligue o Hub no lugar do antigo", texto: <p>Com internet e no mesmo endereço da rede do parque, para os tablets e as telas acharem sozinhos.</p> },
    { titulo: "Refaça o rodeio", texto: <><p>Com o Hub ligado, rode este comando no computador novo:</p><Copiavel rotulo="comando de recuperação" valor={comandoDoHub("recuperar", rodeio)} aoAvisar={avisar} /></> }, CONFERIR]} />;
}

/** O computador que entra ainda não existe para a nuvem: o código abaixo já nasce com a identificação que a troca escolheu. */
function InstalarNovo({ atual }: { atual: EmUso }) {
  const { consultar } = usarTerminal(), { avisar } = usarCadastro();
  const ler = useMemo(() => (sinal: AbortSignal) => consultar("/api/v1/entidade/computadores", computadoresSchema, sinal), [consultar]), consulta = usarConsulta("computadores", ler, { intervaloMs: 5_000, servico: "NUVEM" });
  const codigo = consulta.dados && codigoDaTroca(consulta.dados.codigos, atual.device_id);
  return <EstadoLeitura consultas={[consulta]}>{codigo ? <><CodigoAberto codigo={codigo} aoMudar={consulta.atualizar} aoAvisar={avisar} /><p>No fim, o próprio comando refaz o rodeio a partir da cópia da nuvem.</p></>
    : <><p>Gere o código e use no computador que vai entrar. Se tiver um <a href={PAGINA_COMPUTADORES}>computador de reserva</a> já instalado, dá para trocar outra vez e escolher ele.</p><NovoCodigo device_id={atual.device_id} sugestao="Notebook reserva" aoGerar={consulta.atualizar} /></>}</EstadoLeitura>;
}

function Preparar({ atual, instalacao }: { atual: EmUso; instalacao: boolean }) {
  const { avisar } = usarCadastro();
  return <section className="bloco" aria-label="Preparar o computador novo"><h3>Preparar o computador novo</h3><p>A troca está registrada, e o computador novo ainda não mandou nenhum registro. {instalacao ? "Siga estes passos:" : "Quem cuida da instalação segue estes passos:"}</p>
    {atual.nome !== null ? <Passos itens={[DESLIGADO,
      { titulo: `Ligue ${atual.nome}`, texto: <p>Com internet e na mesma rede dos tablets. Ele assume sozinho o endereço do antigo, e os aparelhos continuam no mesmo link.</p> },
      { titulo: "Refaça o rodeio", texto: <><p>Abra o Terminal nele e rode:</p><Copiavel rotulo="comando de recuperação" valor={COMANDO_CARREGAR} aoAvisar={avisar} /></> }, CONFERIR]} />
      : instalacao ? <><Passos itens={[DESLIGADO, { titulo: "Instale o computador novo", texto: <InstalarNovo atual={atual} /> }, CONFERIR]} /><details><summary>Instalar à mão, sem o código</summary><PreparoManual atual={atual} /></details></> : <PreparoManual atual={atual} />}
    <p className="dica">Este quadro some quando chegar o primeiro registro do computador novo.</p></section>;
}

/** Entre iniciar a operação e o computador assumir, ninguém escreve: nem a nuvem, nem o parque. */
function Carregar({ situacao, instalacao }: { situacao: Situacao; instalacao: boolean }) {
  const { rodeio } = usarTerminal(), { avisar } = usarCadastro();
  if (situacao !== "EM_ANDAMENTO") return <p>{cadastroAberto(situacao) ? <>Nenhum computador assumiu ainda, e está certo: isso vem depois do pré-voo aprovado e de iniciar a operação. <a href={`/painel/pre-voo?rodeio=${rodeio}`}>Ir para o pré-voo</a></> : "Nenhum computador do parque assumiu este rodeio."}</p>;
  const manual = <Copiavel rotulo="comando para carregar o rodeio" valor={comandoDoHub("carregar", rodeio)} aoAvisar={avisar} />;
  return <section className="bloco" aria-label="Carregar o rodeio no computador"><h3>Falta carregar o rodeio no computador</h3><p>A operação foi iniciada e nenhum computador do parque assumiu. Até lá não entra inscrição no balcão nem armada. {instalacao ? "Com internet, abra o Terminal no computador do parque e rode:" : "Com o Hub ligado e com internet, rode no computador do parque:"}</p>
    {instalacao ? <><Copiavel rotulo="comando para carregar o rodeio" valor={COMANDO_CARREGAR} aoAvisar={avisar} /><p>Ainda não instalou nenhum? <a href={PAGINA_COMPUTADORES}>Instalar um computador do parque</a></p></> : manual}
    <p className="dica">Esta tela muda sozinha quando ele assumir. Depois disso, outro computador só entra por uma troca.</p>
    {instalacao && <details><summary>O computador foi instalado à mão</summary>{manual}</details>}</section>;
}

/** Quem comanda o rodeio no parque, e a troca quando ele se perde. Quem entra é a direção; a nuvem confere tudo de novo. */
export function Computador({ situacao }: { situacao: Situacao }) {
  const { ocupado, conectado } = usarTerminal(), { avisar } = usarCadastro(), consulta = usarLeitura("hub", computadorParqueSchema, 5_000), [trocando, setTrocando] = useState(false);
  const { dados } = consulta, atual = dados?.atual ?? null, preparando = dados !== null && esperaComputadorNovo(dados);
  return <section aria-label="Computador do parque"><h2>Computador do parque</h2><p>O computador que comanda o rodeio funciona sem internet e manda uma cópia de cada registro para a nuvem. Se ele quebrar ou for roubado, outro refaz o rodeio a partir dessa cópia.</p>
    <EstadoLeitura consultas={[consulta]}>{dados && !atual && <Carregar situacao={situacao} instalacao={dados.instalacao} />}
      {dados && atual && <><section className="bloco" aria-label="Computador em uso"><h3>{preparando ? "Escolhido para assumir" : "Em uso agora"}{atual.nome !== null && `: ${atual.nome}`}</h3><p>{preparando ? `Indicado em ${quando(atual.assumiu_em)}, ainda sem mandar nada.` : `Assumiu o rodeio em ${quando(atual.assumiu_em)}.`} A nuvem {recebido(atual)}.</p><p className="dica">Identificação: <span className="endereco">{atual.device_id}</span></p>
        {dados.outros_rodeios.length > 0 && <p className="aviso-comissao">Este computador também comanda: {listar(dados.outros_rodeios)}. Cada rodeio pede a própria troca, para um computador diferente.</p>}</section>
        {preparando && <Preparar atual={atual} instalacao={dados.instalacao} />}
        <section className="bloco" aria-label="Trocar de computador"><h3>Trocar de computador</h3>{dados.impedimento ? <p>{dados.impedimento}</p> : trocando
          ? <Trocar atual={atual} reservas={dados.reservas} instalacao={dados.instalacao} aoVoltar={() => setTrocando(false)} aoTrocar={() => { setTrocando(false); consulta.atualizar(); avisar("Troca registrada. O computador antigo não é mais aceito."); }} />
          : <><p>{preparando ? "Só troque outra vez se o computador novo também se perder." : "Só para quando o computador atual não volta mais. Falta de internet não é motivo: ele continua funcionando e envia tudo quando ela voltar. Se ele não liga mas o disco ainda abre, chame quem cuida da instalação antes: copiar o banco para outro computador não perde nada."}</p><div className="botoes"><button type="button" disabled={ocupado || !conectado} onClick={() => setTrocando(true)}>Trocar o computador…</button></div></>}</section>
        {dados.trocas.length > 0 && <section className="bloco" aria-label="Trocas feitas"><h3>Trocas feitas</h3><ul>{dados.trocas.map((troca) => <li key={troca.device_novo} className="ficha"><div className="ficha-texto"><h4>{quando(troca.criado_em)}, por {troca.por}</h4><p>{troca.motivo}</p><p className="dica">{troca.ultima_seq === 0 ? "A nuvem ainda não tinha nenhum registro." : `A nuvem tinha até o registro nº ${troca.ultima_seq}.`}</p></div></li>)}</ul></section>}</>}
    </EstadoLeitura></section>;
}
