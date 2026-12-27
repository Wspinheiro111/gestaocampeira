"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, KeyboardEvent as TeclaReact, SetStateAction } from "react";
import { codigoCurtoSchema, previaBalcaoSchema } from "@gestao-campeira/contracts";
import type { Balcao, ModalidadeRodeio, PreviaBalcao } from "@gestao-campeira/contracts";
import { METODOS, calcularPagamento, faixaDaCategoria, pendenciasDoRecebimento, reais, situacaoPorteira } from "../../lib/balcao-secretaria";
import { consultaDo, montarPedido, rascunhoEmUso, rascunhoVazio, trocarIntegrante, trocarModalidade, trocarParceria } from "../../lib/rascunho-balcao";
import type { Rascunho } from "../../lib/rascunho-balcao";
import { Comprovante } from "../comprovante";
import { Conferencia } from "./conferencia";
import { CampoIntegrante, CavaloCompartilhado } from "./integrante";
import { usarTerminal } from "../terminal";
import { usarConsulta } from "../usar-consulta";

type Recebida = { inscricao_id: string; codigo: string; equipe: string; detalhe: string };
type Pessoa = { cpf: string; nome: string };
const GUARDADAS = 6;
const equipesNaFrente = (quantas: number) => quantas === 0 ? "próxima a entrar" : `${quantas} ${quantas === 1 ? "equipe" : "equipes"} na frente`;
/** Campos em que um número digitado é texto, e não atalho da forma de pagamento. */
const digitavel = (alvo: EventTarget | null) => alvo instanceof HTMLSelectElement || alvo instanceof HTMLTextAreaElement || (alvo instanceof HTMLInputElement && !["radio", "checkbox"].includes(alvo.type));

function Lugar({ previa, modalidade }: { previa: PreviaBalcao | null; modalidade: ModalidadeRodeio | null }) {
  const encaixe = previa?.encaixe;
  if (encaixe) return <p className="porteira porteira-aberta"><strong>Porteira aberta</strong> Entra na {encaixe.numero_volta}ª volta, posição {encaixe.posicao}: {equipesNaFrente(encaixe.equipes_na_frente)}.</p>;
  if (previa) return <p className="porteira porteira-aberta"><strong>Porteira aberta</strong> A posição sai no sorteio da primeira volta.</p>;
  if (!modalidade) return <p className="porteira">Escolha a modalidade ou digite um código para ver a porteira.</p>;
  const { aberta, texto } = situacaoPorteira(modalidade);
  return <p className={`porteira ${aberta ? "porteira-aberta" : "porteira-fechada"}`}><strong>{texto}</strong></p>;
}

type Propriedades = { balcao: Balcao; modalidades: ModalidadeRodeio[]; rascunho: Rascunho; aoMudar: Dispatch<SetStateAction<Rascunho>>; visivel: boolean; aoIrAoCaixa: () => void };
/** Modo turbo: código ou CPF, forma de pagamento e F2. O foco anda sozinho até o próximo dado que falta. */
export function Turbo({ balcao, modalidades, rascunho, aoMudar, visivel, aoIrAoCaixa }: Propriedades) {
  const { rodeio, dispositivo, ocupado, conectado, consultar, enviar } = usarTerminal();
  const [codigo, setCodigo] = useState("");
  const [avisoCodigo, setAvisoCodigo] = useState("");
  const [tentou, setTentou] = useState(false);
  const [recusa, setRecusa] = useState("");
  const [descarte, setDescarte] = useState(false);
  const [recebidas, setRecebidas] = useState<Recebida[]>([]);
  const [equipe, setEquipe] = useState<{ origem: string; pessoas: Pessoa[] } | null>(null);
  const [foco, setFoco] = useState<{ alvo: "codigo" | "pendente"; vez: number }>({ alvo: "codigo", vez: 0 });
  const formulario = useRef<HTMLFormElement>(null), campoCodigo = useRef<HTMLInputElement>(null), botao = useRef<HTMLButtonElement>(null);

  const { origem } = rascunho, digitada = origem.tipo === "DIGITADA", dataInicio = balcao.rodeio.data_inicio;
  const lembrada = modalidades.find(({ id }) => id === rascunho.modalidadeId) ?? null, modalidade = digitada ? lembrada : null;
  const categoria = modalidade?.categorias.find(({ id }) => id === rascunho.categoriaId) ?? null;
  const { faltas, corpo } = consultaDo(rascunho, modalidade, dataInicio), chave = JSON.stringify(corpo);
  // A chave é o próprio corpo: enquanto ele não muda, a consulta periódica continua a mesma.
  const ler = useMemo(() => corpo ? (sinal: AbortSignal) => consultar(`/api/v1/rodeios/${rodeio}/inscricoes/previa-balcao`, previaBalcaoSchema, sinal, corpo) : null, [chave, consultar, rodeio]);
  const previa = usarConsulta(chave, visivel && !ocupado ? ler : null, { intervaloMs: 5000, atrasoMs: digitada ? 250 : 0 }), { dados } = previa;
  const pagamento = calcularPagamento(dados?.valor_centavos ?? 0, dados?.creditos ?? [], rascunho.creditos);

  // Uma recusa da prévia não pode sumir com a equipe: é nela que se desfaz a escolha que causou a recusa.
  const chaveOrigem = JSON.stringify(origem);
  useEffect(() => { if (dados && !digitada) setEquipe({ origem: chaveOrigem, pessoas: dados.integrantes }); }, [dados, digitada, chaveOrigem]);
  const pessoas: Pessoa[] = digitada ? rascunho.integrantes : equipe?.origem === chaveOrigem ? equipe.pessoas : [];
  const nomeDe = (cpf: string) => pessoas.find((pessoa) => pessoa.cpf === cpf)?.nome ?? "integrante";
  const divergentes = dados?.integrantes.filter(({ situacao }) => situacao === "CONFERIR") ?? [];

  const impedimentos = !rascunhoEmUso(rascunho) ? ["Digite o código da pré-fila ou o CPF do laçador."] : faltas.length ? faltas : [
    // Sem o Hub, o pedido ficaria sem resposta. Melhor avisar antes de a pessoa entregar o dinheiro.
    ...(!conectado ? ["Sem conexão com o Hub. A equipe continua na tela; receba quando ele voltar."] : previa.falha ? [previa.falha] : !dados ? ["Aguarde o Hub calcular o valor."] : []),
    ...(balcao.turno ? [] : ["Abra o caixa para receber."]),
    ...(dados ? pendenciasDoRecebimento({ previa: dados, metodo: rascunho.metodo, pagamento, aceitouDescanso: rascunho.aceitouDescanso }) : []),
  ];

  const focar = (alvo: "codigo" | "pendente") => setFoco(({ vez }) => ({ alvo, vez: vez + 1 }));
  const pendentes = () => [...formulario.current?.querySelectorAll<HTMLElement>("[data-exigido]") ?? []];
  useEffect(() => {
    if (ocupado || !visivel || document.querySelector("dialog[open]")) return;
    // Quem chega para uma recompra já trouxe a equipe da aba Inscrições: só falta o pagamento.
    if (foco.alvo === "codigo" && origem.tipo !== "RECOMPRA") campoCodigo.current?.focus(); else (pendentes()[0] ?? botao.current)?.focus();
  }, [foco, ocupado, visivel]);

  function recomecar() { aoMudar(rascunhoVazio(lembrada)); setCodigo(""); setAvisoCodigo(""); setTentou(false); setRecusa(""); setDescarte(false); focar("codigo"); }
  function abrirCodigo() {
    if (!codigo) { focar("pendente"); return; }
    const lido = codigoCurtoSchema.safeParse(codigo);
    if (!lido.success) { setAvisoCodigo(codigo.length < 4 ? "O código tem quatro letras ou números." : "O código não usa as letras I e O nem os números 0 e 1. Confira com a pessoa."); return; }
    if (rascunhoEmUso(rascunho) && digitada) { setAvisoCodigo("Há uma equipe digitada. Aperte Esc para descartar antes de abrir o código."); return; }
    aoMudar({ ...rascunhoVazio(lembrada), origem: { tipo: "PRE_FILA", codigo: lido.data } });
    setAvisoCodigo(""); setTentou(false); setRecusa(""); focar("pendente");
  }
  function confirmar() {
    if (ocupado) return;
    setTentou(true); setRecusa("");
    if (impedimentos.length || !dados || !corpo || !balcao.turno) { focar("pendente"); return; }
    const pedido = montarPedido({ rodeio, dispositivo, turnoId: balcao.turno.sessao_id, rascunho, consulta: corpo, previa: dados });
    const forma = [...(pagamento.usados.length ? ["crédito por chuva"] : []), ...(pagamento.exigeMetodo ? [METODOS.find(({ metodo }) => metodo === rascunho.metodo)?.rotulo ?? ""] : [])].join(" e ");
    enviar(pedido, (resposta) => {
      if (resposta.tipo === "CONFIRMADO") {
        const { inscricao_id, codigo_formacao, posicao } = resposta.dados;
        setRecebidas((atuais) => [{ inscricao_id, codigo: codigo_formacao, equipe: dados.integrantes.map(({ nome }) => nome).join(" e "),
          detalhe: `${dados.modalidade} · ${reais(dados.valor_centavos)} · ${forma}${posicao === null ? "" : ` · posição ${posicao}`}` }, ...atuais].slice(0, GUARDADAS));
        recomecar(); return;
      }
      setRecusa(resposta.mensagem);
      // O cadastro mudou entre a prévia e o pagamento: a decisão antiga foi dada para outros dados.
      const revistas = new Set(resposta.conferir.map(({ cpf }) => cpf));
      if (revistas.size) aoMudar((atual) => ({ ...atual, conferencias: Object.fromEntries(Object.entries(atual.conferencias).filter(([cpf]) => !revistas.has(cpf))) }));
      previa.atualizar(); focar("pendente");
    });
  }
  function desistir() {
    if (ocupado) return;
    if (digitada && rascunhoEmUso(rascunho) && !descarte) { setDescarte(true); return; }
    recomecar();
  }
  useEffect(() => { if (!descarte) return; const prazo = setTimeout(() => setDescarte(false), 5000); return () => clearTimeout(prazo); }, [descarte]);

  const atalhos = useRef<(evento: KeyboardEvent) => void>(() => undefined);
  atalhos.current = (evento) => {
    if (evento.defaultPrevented || evento.ctrlKey || evento.altKey || evento.metaKey || document.querySelector("dialog[open]")) return;
    if (evento.key === "F2") { evento.preventDefault(); if (!evento.repeat) confirmar(); return; }
    if (evento.key === "Escape") { evento.preventDefault(); if (!evento.repeat) desistir(); return; }
    const escolha = METODOS[Number(evento.key) - 1];
    if (!escolha || digitavel(evento.target) || ocupado || !pagamento.exigeMetodo) return;
    evento.preventDefault(); aoMudar((atual) => ({ ...atual, metodo: escolha.metodo })); focar("pendente");
  };
  useEffect(() => {
    if (!visivel) return;
    const ouvir = (evento: KeyboardEvent) => atalhos.current(evento);
    window.addEventListener("keydown", ouvir);
    return () => window.removeEventListener("keydown", ouvir);
  }, [visivel]);
  // Escolher alguém troca o campo de busca pelos dados da pessoa. O foco segue para o que ainda falta na equipe.
  const dividir = (cpf: string, com: Pessoa | null) => { aoMudar((atual) => trocarParceria(atual, cpf, com)); focar("pendente"); };
  /** Enter leva ao próximo dado obrigatório que falta. Os opcionais ficam para o Tab. */
  function avancar(evento: TeclaReact<HTMLFormElement>) {
    const { target: alvo } = evento;
    if (evento.key !== "Enter" || evento.defaultPrevented || !(alvo instanceof HTMLInputElement || alvo instanceof HTMLSelectElement)) return;
    evento.preventDefault();
    const lista = pendentes().filter((campo) => campo !== alvo);
    (lista.find((campo) => alvo.compareDocumentPosition(campo) & Node.DOCUMENT_POSITION_FOLLOWING) ?? (alvo.dataset.exigido ? null : lista[0] ?? botao.current))?.focus();
  }

  const mostrarFaltas = tentou && impedimentos.length > 0;
  return <div className="turbo">
    <form ref={formulario} className="turbo-formulario" onKeyDown={avancar} onSubmit={(evento) => { evento.preventDefault(); }}>
      <fieldset className="semborda" disabled={ocupado}><legend className="oculto">Inscrição no balcão</legend>
        <div className="codigo"><label htmlFor="codigo-prefila">Código Pré-Fila (4 dígitos)</label>
          <div><input id="codigo-prefila" ref={campoCodigo} value={codigo} maxLength={4} autoComplete="off" autoCapitalize="characters" spellCheck={false} aria-describedby="codigo-aviso" onChange={(evento) => { setCodigo(evento.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "")); setAvisoCodigo(""); }}
            onKeyDown={(evento) => { if (evento.key === "Enter") { evento.preventDefault(); abrirCodigo(); } }} /><button type="button" onClick={abrirCodigo}>Abrir código</button></div>
          <p id="codigo-aviso" role="status" className={avisoCodigo ? "busca-aviso" : "dica"}>{avisoCodigo || "Digite e aperte Enter. Sem código, aperte Enter vazio e siga pelo CPF."}</p></div>

        {!digitada && <section className="equipe-pronta" aria-label="Equipe"><h2>{origem.tipo === "PRE_FILA" ? `Pré-fila ${origem.codigo}` : `Recompra de ${origem.codigo}`}</h2>
          {!pessoas.length && !previa.falha && <p role="status">Consultando o Hub…</p>}
          <ul>{pessoas.map((pessoa) => <li key={pessoa.cpf}><strong>{pessoa.nome}</strong>
            {origem.tipo === "PRE_FILA" && dados?.tipo !== "RECOMPRA" && <CavaloCompartilhado pessoa={pessoa} colegas={pessoas.filter(({ cpf }) => cpf !== pessoa.cpf)} parceria={rascunho.parcerias.find(({ cpf }) => cpf === pessoa.cpf)} aoMudar={(com) => dividir(pessoa.cpf, com)} />}</li>)}</ul></section>}

        {digitada && <><div className="prova"><label>Modalidade<select data-exigido={!modalidade || undefined} value={modalidade?.id ?? ""} onChange={({ target: { value } }) => { const nova = modalidades.find(({ id }) => id === value) ?? null; aoMudar((atual) => trocarModalidade(atual, nova)); setTentou(false); }}>
            <option value="">Escolha</option>{modalidades.map(({ id, nome, porteira_fechada_em }) => <option key={id} value={id} disabled={porteira_fechada_em !== null}>{nome}{porteira_fechada_em && " (porteira fechada)"}</option>)}</select></label>
          {modalidade !== null && modalidade.categorias.length > 0 && <label>Categoria<select data-exigido={!categoria || undefined} value={rascunho.categoriaId} onChange={({ target: { value } }) => aoMudar((atual) => ({ ...atual, categoriaId: value }))}>
            <option value="">Escolha</option>{modalidade.categorias.map((opcao) => <option key={opcao.id} value={opcao.id}>{opcao.nome}, {faixaDaCategoria(opcao)}</option>)}</select></label>}</div>
          {rascunho.integrantes.map((integrante, indice) => <CampoIntegrante key={indice} indice={indice} total={rascunho.integrantes.length} integrante={integrante} categoria={categoria} dataInicio={dataInicio} entidades={balcao.entidades}
            colegas={rascunho.integrantes.filter(({ cpf, nome }) => cpf !== "" && nome.trim() !== "" && cpf !== integrante.cpf)} parceria={rascunho.parcerias.find(({ cpf }) => cpf === integrante.cpf)}
            aoMudar={(novo) => { aoMudar((atual) => trocarIntegrante(atual, indice, novo)); if (novo.cpf !== integrante.cpf) focar("pendente"); }} aoParceria={(com) => dividir(integrante.cpf, com)} />)}</>}

        {divergentes.map(({ cpf, nome, conferir }) => <Conferencia key={cpf} pessoa={{ cpf, nome, campos: conferir }} origem={origem} digitado={rascunho.integrantes.find((integrante) => integrante.cpf === cpf)}
          aoDecidir={(decisao) => { aoMudar((atual) => ({ ...atual, conferencias: { ...atual.conferencias, [cpf]: decisao } })); focar("pendente"); }} />)}
        {Object.entries(rascunho.conferencias).map(([cpf, decisao]) => <p key={cpf} className="decidido">{nomeDe(cpf)}: {decisao === "MANTER_CADASTRO" ? "fica valendo o cadastro." : "o cadastro será corrigido com o informado."}{" "}
          <button type="button" className="link" onClick={() => aoMudar((atual) => ({ ...atual, conferencias: Object.fromEntries(Object.entries(atual.conferencias).filter(([outro]) => outro !== cpf)) }))}>Rever</button></p>)}
      </fieldset>

      <fieldset className="pagamento" disabled={ocupado}><legend>Pagamento</legend>
        <Lugar previa={dados} modalidade={modalidade} />
        <p className="valor" role="status">{dados ? <>{dados.modalidade}{dados.categoria && `, ${dados.categoria}`}<strong>{reais(pagamento.receber)}</strong>{pagamento.usados.length > 0 && <span>de {reais(dados.valor_centavos)}, com crédito por chuva{pagamento.sobra > 0 && `. Sobram ${reais(pagamento.sobra)} para outra inscrição`}</span>}</> : previa.falha ? "" : <span>O valor aparece quando a equipe estiver completa.</span>}</p>
        {previa.falha && <p className="alerta" role="alert">{previa.falha}{dados && " O valor e a posição acima podem ter mudado."}</p>}
        {dados?.creditos.map(({ id, titular, valor_centavos }) => <label key={id} className="marcar"><input type="checkbox" checked={rascunho.creditos.includes(id)} disabled={!rascunho.creditos.includes(id) && !pagamento.exigeMetodo}
          onChange={(evento) => { const marcar = evento.target.checked; aoMudar((atual) => ({ ...atual, creditos: marcar ? [...atual.creditos, id] : atual.creditos.filter((outro) => outro !== id) })); }} />Usar crédito por chuva de {titular}: {reais(valor_centavos)}</label>)}
        {dados?.encaixe?.descanso_reduzido && <label className="marcar descanso"><input type="checkbox" data-exigido={!rascunho.aceitouDescanso || undefined} checked={rascunho.aceitouDescanso} onChange={(evento) => { const aceitou = evento.target.checked; aoMudar((atual) => ({ ...atual, aceitouDescanso: aceitou })); }} />
          Não há posição com o descanso configurado entre as armadas desta equipe ou deste cavalo. Encaixar mesmo assim; a decisão fica registrada em seu nome.</label>}
        {pagamento.exigeMetodo ? <div className="metodos" role="radiogroup" aria-label="Forma de pagamento">{METODOS.map(({ metodo, rotulo }, indice) => <label key={metodo} className={rascunho.metodo === metodo ? "metodo metodo-ativo" : "metodo"}>
          <input type="radio" name="metodo" data-exigido={(!rascunho.metodo && indice === 0) || undefined} checked={rascunho.metodo === metodo} onChange={() => aoMudar((atual) => ({ ...atual, metodo }))} /><kbd aria-hidden="true">{indice + 1}</kbd>{rotulo}</label>)}</div>
          : <p>O crédito por chuva cobre o valor inteiro.</p>}
        {!balcao.turno && <p className="alerta">O caixa está fechado. <button type="button" onClick={aoIrAoCaixa}>Abrir caixa</button></p>}
        {recusa && <p className="alerta" role="alert">{recusa}</p>}
        {mostrarFaltas && <ul className="faltas" role="alert">{impedimentos.map((falta, indice) => <li key={indice}>{falta}</li>)}</ul>}
        {tentou && !recusa && !ocupado && impedimentos.length === 0 && <p className="confere" role="status">Agora está completo. Confira o valor e aperte F2.</p>}
        <button ref={botao} type="button" className="principal receber" onClick={confirmar}>{ocupado ? "Aguardando o Hub…" : "Receber e imprimir"} <kbd>F2</kbd></button>
        {rascunhoEmUso(rascunho) && <button type="button" className="link" onClick={desistir}>{descarte ? "Aperte Esc de novo para descartar a equipe digitada" : "Começar outra (Esc)"}</button>}
      </fieldset>
    </form>

    <section className="recebidas" aria-label="Últimas recebidas"><h2>Últimas recebidas</h2>
      {recebidas.length === 0 ? <p className="dica">As inscrições recebidas nesta tela aparecem aqui, com o estado da impressão.</p>
        : <ol>{recebidas.map(({ inscricao_id, codigo: numero, equipe: nomes, detalhe }, indice) => <li key={inscricao_id}><p role={indice === 0 ? "status" : undefined}><strong>{numero}</strong> {nomes}<span>{detalhe}</span></p>
          <Comprovante automatico tipo="INSCRICAO" registroId={inscricao_id} nome={numero} /></li>)}</ol>}</section>
  </div>;
}
