"use client";

import { useEffect, useRef, useState } from "react";
import { cobrancaPublicaSchema } from "@gestao-campeira/contracts";
import type { CobrancaPublica, EntidadeOpcao, RodeioPublico } from "@gestao-campeira/contracts";
import { faixaDaCategoria, integranteVazio, reais } from "../../../../lib/balcao-secretaria";
import { FORMAS, avisoDoCartao, avisoDoLote, caminhoPublico, categoriaDoFormulario, enviarAoPortal, formacao, guardarInscricao, inscricoesGuardadas, insistir, montarInscricao, opcoesDePagamento, pagadorDoIntegrante, pagadoresPossiveis, pedidoPortal, precoDe, vendaDaModalidade } from "../../../../lib/portal";
import type { FormaEscolhida, InscricaoGuardada, ModalidadePublica, PedidoPortal, Pessoa, RascunhoPortal } from "../../../../lib/portal";
import { CampoCpf, CampoEntidade, Lacador } from "./campos";
import { Recompra } from "./recompra";

type Propriedades = { slug: string; base: string; rodeio: RodeioPublico; aoRecusar: () => void; aoInscrever: (inscricaoId: string) => void };
const OUTRA = "OUTRA", NINGUEM: Pessoa = { cpf: "", nome: "" };
type QuemPagaParte = { quem: string; outra: Pessoa };
/** O texto do cartão depende do provedor do CTG: ver `avisoDoCartao`. */
const ROTULOS: Readonly<Record<FormaEscolhida, { nome: string; texto: string }>> = {
  PIX: { nome: "Pix", texto: "Recomendado. Disponível até o rodeio começar, com confirmação na hora." },
  PIX_DIVIDIDO: { nome: "Pix dividido pela equipe", texto: "Cada integrante paga a parte dele. A equipe só está inscrita quando todos pagarem." },
  PIX_PARCELADO: { nome: "Pix em parcelas", texto: "Um código por mês. A equipe só está inscrita depois da última parcela." },
  CARTAO: { nome: "Cartão de crédito", texto: "" },
  CARTAO_PARCELADO: { nome: "Cartão parcelado", texto: "Pagamento na página segura do provedor. A inscrição vale assim que o cartão é aprovado." },
};

export function Inscricao(propriedades: Propriedades) {
  const { slug, base, rodeio } = propriedades;
  const [guardadas, setGuardadas] = useState<InscricaoGuardada[]>([]);
  useEffect(() => { try { setGuardadas(inscricoesGuardadas(localStorage, slug)); } catch { /* navegador sem armazenamento */ } }, [slug]);
  const aceitaCodigo = (rodeio.status === "INSCRICOES_ABERTAS" || rodeio.status === "EM_ANDAMENTO") && rodeio.modalidades.some(({ porteira_aberta }) => porteira_aberta);
  const preFila = <p><a className="secundario" href={`/r/${slug}/pre-fila`}>Gerar código para pagar na secretaria</a></p>;
  return <>
    {guardadas.length > 0 && <section className="cartao" aria-label="Inscrições feitas neste aparelho"><h2>Feitas neste aparelho</h2><ul className="guardadas">{guardadas.map(({ inscricao_id, codigo, modalidade }) => <li key={inscricao_id}><a href={`?inscricao=${inscricao_id}`}><strong>{codigo}</strong> {modalidade}</a></li>)}</ul></section>}
    {rodeio.status === "INSCRICOES_ABERTAS" ? <Formulario {...propriedades} /> : <section className="cartao"><h2>{rodeio.status === "EM_ANDAMENTO" ? "O rodeio já começou" : rodeio.status === "CANCELADO_CHUVA" ? "Rodeio cancelado por chuva" : "Rodeio encerrado"}</h2>
      <p>{rodeio.status === "EM_ANDAMENTO" ? "A inscrição pela internet encerrou." : rodeio.status === "CANCELADO_CHUVA" ? "Quem já tinha pago deve procurar a organização para saber do crédito." : "As inscrições terminaram. Obrigado por participar."}</p>
      {rodeio.status === "EM_ANDAMENTO" && aceitaCodigo && <><p>As provas de porteira aberta ainda recebem equipes no balcão. Adiante os dados por aqui e pague lá.</p>{preFila}</>}</section>}
    {rodeio.status === "EM_ANDAMENTO" && rodeio.modalidades.some(({ recompra }) => recompra !== null) && <Recompra slug={slug} base={base} rodeio={rodeio} />}
    {rodeio.status === "INSCRICOES_ABERTAS" && aceitaCodigo && <section className="cartao"><h2>Prefere pagar no parque?</h2><p>Preencha os dados antes, receba um código de quatro letras e números e pague na secretaria sem precisar ditar tudo.</p>{preFila}</section>}
  </>;
}

const vazio = (): RascunhoPortal => ({ modalidadeId: "", categoriaId: "", integrantes: [], palavrasCavalo: [], entidadeId: null, metodo: "PIX", pagador: null, emailPagador: "", aceitouTermo: false, cienteSemReembolso: false });

function Formulario({ slug, base, rodeio, aoRecusar, aoInscrever }: Propriedades) {
  const [rascunho, setRascunho] = useState(vazio), [entidade, setEntidade] = useState<EntidadeOpcao | null>(null);
  const [quemPaga, setQuemPaga] = useState(""), [outra, setOutra] = useState<Pessoa>(NINGUEM), [partes, setPartes] = useState<readonly QuemPagaParte[]>([]);
  const [formaPedida, setForma] = useState<FormaEscolhida>("PIX"), [parcelas, setParcelas] = useState<Partial<Record<FormaEscolhida, number>>>({});
  const [faltas, setFaltas] = useState<string[]>([]), [recusa, setRecusa] = useState("");
  const [envio, setEnvio] = useState<"PARADO" | "ENVIANDO" | { duvida: string }>("PARADO");
  const pedido = useRef<PedidoPortal<CobrancaPublica> | null>(null), avisos = useRef<HTMLDivElement>(null);
  const modalidade = rodeio.modalidades.find(({ id }) => id === rascunho.modalidadeId) ?? null;
  const categoria = modalidade?.categorias.find(({ id }) => id === rascunho.categoriaId) ?? null;
  const preso = envio !== "PARADO", opcoes = pagadoresPossiveis(rascunho.integrantes, rodeio.data_inicio);
  // Enquanto ninguém escolhe, paga o primeiro adulto digitado. Se quem pagava saiu da equipe, volta a valer a mesma regra.
  const pagador = quemPaga === OUTRA ? outra : opcoes.find(({ cpf }) => cpf === quemPaga) ?? opcoes[0] ?? null;
  const preco = modalidade && precoDe(modalidade, rascunho.categoriaId), ofertas = preco ? opcoesDePagamento(preco) : [];
  // A forma escolhida pode sair de cena quando o preço é relido. Aí volta a valer o Pix de uma vez.
  const daForma = (forma: FormaEscolhida) => ofertas.filter((oferta) => oferta.forma === forma), escolhida = (forma: FormaEscolhida) => daForma(forma).find((oferta) => oferta.parcelas === parcelas[forma]) ?? daForma(forma)[0] ?? null;
  const opcao = escolhida(formaPedida) ?? escolhida("PIX"), dividido = opcao?.forma === "PIX_DIVIDIDO";
  const pagadores = rascunho.integrantes.map((integrante, indice): Pessoa | null => { const parte = partes[indice]; return parte?.quem === OUTRA ? parte.outra : opcoes.find(({ cpf }) => cpf === parte?.quem) ?? pagadorDoIntegrante(integrante, rodeio.data_inicio) ?? opcoes[0] ?? null; });
  const mudarParte = (indice: number, parte: Partial<QuemPagaParte>) => setPartes(rascunho.integrantes.map((_, i) => ({ ...(partes[i] ?? { quem: "", outra: NINGUEM }), ...(i === indice ? parte : {}) })));
  const mudar = (parte: Partial<RascunhoPortal>) => { setRascunho((atual) => ({ ...atual, ...parte })); setFaltas([]); setRecusa(""); };
  useEffect(() => { if (faltas.length || recusa || typeof envio === "object") avisos.current?.focus(); }, [faltas, recusa, envio]);
  // Sair no meio do envio deixaria a pessoa sem saber se a inscrição foi feita.
  useEffect(() => { if (!preso) return; const segurar = (evento: BeforeUnloadEvent) => evento.preventDefault(); window.addEventListener("beforeunload", segurar); return () => window.removeEventListener("beforeunload", segurar); }, [preso]);

  function escolherModalidade(nova: ModalidadePublica) {
    mudar({ modalidadeId: nova.id, categoriaId: nova.categorias.length === 1 ? nova.categorias[0]?.id ?? "" : "", integrantes: Array.from({ length: nova.tamanho_equipe }, (_, indice) => rascunho.integrantes[indice] ?? integranteVazio()) });
  }
  async function enviar() {
    if (!pedido.current) return;
    const atual = pedido.current;
    setEnvio("ENVIANDO"); setRecusa("");
    const resposta = await insistir(() => enviarAoPortal(atual, base));
    if (resposta.tipo === "INCERTO") { setEnvio({ duvida: resposta.mensagem }); return; }
    pedido.current = null; setEnvio("PARADO");
    if (resposta.tipo === "RECUSADO") { setRecusa(resposta.mensagem); aoRecusar(); return; }
    try { guardarInscricao(localStorage, slug, resposta.dados); } catch { /* navegador sem armazenamento */ }
    aoInscrever(resposta.dados.inscricao_id);
  }
  function conferir() {
    const { faltas: pendencias, corpo } = montarInscricao(rodeio, { ...rascunho, opcao, pagador: dividido ? pagadores[0] ?? null : pagador, demaisPagadores: pagadores.slice(1), entidadeId: entidade?.id ?? null });
    setFaltas(pendencias); setRecusa("");
    if (!corpo) return;
    pedido.current = pedidoPortal(caminhoPublico(slug, "/checkout"), corpo, cobrancaPublicaSchema);
    void enviar();
  }

  const total = opcao?.total_centavos ?? 0;
  const escolheuTudo = modalidade !== null && (modalidade.categorias.length === 0 || categoria !== null);
  return <form className="cartao inscricao" noValidate onSubmit={(evento) => { evento.preventDefault(); conferir(); }}>
    <h2>Inscreva a equipe</h2>
    {rodeio.pagamento_online.demonstracao && <p className="aviso aviso-atencao">Demonstração: nenhuma cobrança é real. Não use dados verdadeiros nem pague.</p>}
    <fieldset className="semborda" disabled={preso}>
      <fieldset className="opcoes"><legend>Prova</legend>{rodeio.modalidades.map((item) => {
        const { online, motivo } = vendaDaModalidade(rodeio, item), precos = item.categorias.length ? item.categorias.map((faixa) => faixa.preco) : [item.preco];
        const valores = precos.flatMap(({ total_pix_centavos }) => total_pix_centavos === null ? [] : [total_pix_centavos]), menor = Math.min(...valores);
        return <label key={item.id} className="opcao"><input type="radio" name="modalidade" disabled={!online} checked={item.id === rascunho.modalidadeId} onChange={() => escolherModalidade(item)} />
          <span><strong>{item.nome}</strong><small>{formacao(item.tamanho_equipe)}{motivo ? `. ${motivo}` : ""}</small></span>{online && <b>{valores.some((valor) => valor !== menor) && <small>a partir de </small>}{reais(menor)}</b>}</label>;
      })}</fieldset>
      {modalidade && modalidade.categorias.length > 0 && <fieldset className="opcoes"><legend>Categoria</legend>{modalidade.categorias.map((item) => <label key={item.id} className="opcao"><input type="radio" name="categoria" checked={item.id === rascunho.categoriaId} disabled={item.preco.total_pix_centavos === null} onChange={() => mudar({ categoriaId: item.id })} />
        <span><strong>{item.nome}</strong><small>{faixaDaCategoria(item)}{item.preco.total_pix_centavos === null ? ". Inscrição só na secretaria do rodeio." : ""}</small></span>{item.preco.total_pix_centavos !== null && <b>{reais(item.preco.total_pix_centavos)}</b>}</label>)}</fieldset>}
      {modalidade && escolheuTudo && <>
        {rascunho.integrantes.map((integrante, indice) => <Lacador key={indice} indice={indice} total={rascunho.integrantes.length} integrante={integrante} categoria={categoria && categoriaDoFormulario(categoria)} dataInicio={rodeio.data_inicio} palavraCavalo={rascunho.palavrasCavalo[indice] ?? ""}
          aoMudar={(novo) => mudar({ integrantes: rascunho.integrantes.map((atual, i) => i === indice ? novo : atual) })} aoPalavra={(palavra) => mudar({ palavrasCavalo: rascunho.integrantes.map((_, i) => i === indice ? palavra : rascunho.palavrasCavalo[i] ?? "") })} />)}
        <CampoEntidade base={base} escolhida={entidade} aoEscolher={setEntidade} />
        <fieldset className="opcoes"><legend>Forma de pagamento</legend>
          {FORMAS.map((forma) => {
            const oferta = escolhida(forma), variacoes = daForma(forma), marcada = opcao?.forma === forma, { nome, texto } = ROTULOS[forma];
            // Só o cartão explica por que não está: as outras formas são escolha de cada rodeio.
            if (!oferta && forma !== "CARTAO") return null;
            return <div key={forma}><label className={`opcao${forma === "PIX" ? " opcao-destaque" : ""}`}><input type="radio" name="metodo" disabled={!oferta} checked={marcada} onChange={() => { setForma(forma); setRecusa(""); }} /><span><strong>{nome}</strong><small>{oferta ? forma === "CARTAO" ? avisoDoCartao(rodeio.pagamento_online) : texto : rodeio.pagamento_online.motivo_bloqueio_cartao ?? "Não disponível para esta prova."}</small></span>{oferta && <b>{reais(oferta.total_centavos)}</b>}</label>
              {marcada && variacoes.length > 1 && <label>Em quantas vezes<select value={String(oferta?.parcelas)} onChange={(evento) => { setParcelas({ ...parcelas, [forma]: Number(evento.target.value) }); setRecusa(""); }}>{variacoes.map((item) => <option key={item.parcelas} value={String(item.parcelas)}>{forma === "CARTAO_PARCELADO" ? item.detalhe : `${item.parcelas} parcelas`}</option>)}</select></label>}
              {marcada && oferta?.detalhe && <p className="nota">{oferta.detalhe}.</p>}</div>;
          })}
          {preco && total > preco.inscricao_centavos && <p className="nota">Inscrição {reais(preco.inscricao_centavos)} mais {reais(total - preco.inscricao_centavos)} de taxas do pagamento pela internet.</p>}
          {preco?.lote && <p className="nota">{avisoDoLote(preco)}</p>}
        </fieldset>
        <fieldset className="opcoes"><legend>Quem paga</legend>
          {dividido ? pagadores.map((pessoa, indice) => { const quem = partes[indice]?.quem === OUTRA ? OUTRA : pessoa?.cpf ?? ""; return <div key={indice}><label>Parte {indice + 1}, {reais(preco?.pix_dividido?.valores_centavos[indice] ?? 0)}<select value={quem} onChange={(evento) => mudarParte(indice, { quem: evento.target.value })}>{quem === "" && <option value="">Escolha quem paga</option>}{opcoes.map(({ cpf, nome }) => <option key={cpf} value={cpf}>{nome}</option>)}<option value={OUTRA}>Outra pessoa</option></select></label>
            {quem === OUTRA && <div className="dois-campos"><label>Nome de quem paga a parte {indice + 1}<input autoComplete="off" maxLength={200} value={partes[indice]?.outra.nome ?? ""} onChange={(evento) => mudarParte(indice, { outra: { ...(partes[indice]?.outra ?? NINGUEM), nome: evento.target.value } })} /></label><CampoCpf rotulo={`CPF de quem paga a parte ${indice + 1}`} valor={partes[indice]?.outra.cpf ?? ""} aoMudar={(cpf) => mudarParte(indice, { outra: { ...(partes[indice]?.outra ?? NINGUEM), cpf } })} /></div>}</div>; }) : <>
          {opcoes.map(({ cpf, nome }) => <label key={cpf} className="opcao opcao-simples"><input type="radio" name="pagador" checked={quemPaga !== OUTRA && pagador?.cpf === cpf} onChange={() => setQuemPaga(cpf)} /><span>{nome}</span></label>)}
          <label className="opcao opcao-simples"><input type="radio" name="pagador" checked={quemPaga === OUTRA} onChange={() => setQuemPaga(OUTRA)} /><span>Outra pessoa</span></label>
          {quemPaga === OUTRA && <div className="dois-campos"><label>Nome de quem paga<input autoComplete="name" maxLength={200} value={outra.nome} onChange={(evento) => setOutra({ ...outra, nome: evento.target.value })} /></label><CampoCpf rotulo="CPF de quem paga" valor={outra.cpf} aoMudar={(cpf) => setOutra({ ...outra, cpf })} /></div>}
          </>}
          {rodeio.pagamento_online.exige_email && <label>E-mail de quem paga<input type="email" inputMode="email" autoComplete="email" autoCapitalize="none" maxLength={254} value={rascunho.emailPagador} onChange={(evento) => mudar({ emailPagador: evento.target.value })} /></label>}
          <p className="nota">Usado só para emitir a cobrança. O sistema do rodeio não guarda estes dados.</p>
        </fieldset>
        <fieldset className="opcoes"><legend>Termo de inscrição</legend><p id="termo-inscricao">{rodeio.termo.texto}</p>
          <label className="marcar"><input type="checkbox" aria-describedby="termo-inscricao" checked={rascunho.aceitouTermo} onChange={(evento) => mudar({ aceitouTermo: evento.target.checked })} />Li e aceito o termo de inscrição</label>
          <label className="marcar"><input type="checkbox" checked={rascunho.cienteSemReembolso} onChange={(evento) => mudar({ cienteSemReembolso: evento.target.checked })} />Estou ciente de que não há reembolso depois do início da prova</label>
        </fieldset>
      </>}
    </fieldset>
    <div ref={avisos} tabIndex={-1} className="avisos">
      {faltas.length > 0 && <div className="aviso aviso-atencao" role="alert"><strong>Falta resolver:</strong><ul>{faltas.map((falta) => <li key={falta}>{falta}</li>)}</ul></div>}
      {recusa && <p className="aviso aviso-atencao" role="alert">{recusa}</p>}
      {typeof envio === "object" && <div className="aviso aviso-atencao" role="alert"><strong>Ainda sem confirmação</strong><p>{envio.duvida}</p><p>A inscrição pode já ter sido guardada. Tentar de novo confere isso e nunca cobra duas vezes.</p>
        <div className="botoes"><button type="button" className="principal" onClick={() => void enviar()}>Tentar de novo</button><button type="button" className="link" onClick={() => { pedido.current = null; setEnvio("PARADO"); }}>Corrigir os dados</button></div></div>}
    </div>
    {modalidade && escolheuTudo && typeof envio !== "object" && <button type="submit" className="principal enviar" disabled={preso}>{envio === "ENVIANDO" ? "Gerando a cobrança…" : opcao?.metodo === "CARTAO_CREDITO" ? `Pagar ${reais(total)} no cartão` : opcao && opcao.parcelas > 1 ? `Gerar ${opcao.parcelas} códigos Pix, ${reais(total)} no total` : `Gerar Pix de ${reais(total)}`}</button>}
  </form>;
}
