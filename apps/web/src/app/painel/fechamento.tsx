"use client";

import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { fechamentoFinanceiroSchema, resultadoConferenciaSchema, resultadoErpSchema } from "@gestao-campeira/contracts";
import type { FechamentoFinanceiro } from "@gestao-campeira/contracts";
import { v7 } from "uuid";
import { reais } from "../../lib/balcao-secretaria";
import { buscarArquivo, salvarArquivo } from "../../lib/contingencia-narrador";
import { quando } from "../../lib/painel";
import { usarTerminal } from "../terminal";
import { usarConsulta } from "../usar-consulta";
import { Assinatura } from "./assinatura";

type Aviso = FechamentoFinanceiro["avisos"][number];
const SITUACAO = { PARCIAL: "Parcial: ainda pode mudar", CONFERIR: "Rodeio terminado, com assunto a resolver", FECHADO: "Fechado" } as const;
const FORMAS = [["DINHEIRO", "Dinheiro"], ["PIX", "Pix"], ["CARTAO_CREDITO", "Cartão de crédito"], ["CARTAO_DEBITO", "Cartão de débito"]] as const;

function Tabela({ titulo, linhas, children }: { titulo: string; linhas: readonly (readonly [string, number] | null)[]; children?: ReactNode }) {
  return <section className="bloco"><h3>{titulo}</h3><table className="valores"><tbody>{linhas.map((linha) => linha && <tr key={linha[0]}><th scope="row">{linha[0]}</th><td>{reais(linha[1])}</td></tr>)}</tbody></table>{children}</section>;
}

/** Baixa de um aviso que só uma pessoa resolve, como contestação de cartão. Não muda lançamento nenhum. */
function BaixaAviso({ aviso, caminho, aoMudar, aoAvisar }: { aviso: Aviso; caminho: string; aoMudar: () => void; aoAvisar: (texto: string) => void }) {
  const { ocupado, enviar } = usarTerminal();
  const [aberto, setAberto] = useState(false), [recusa, setRecusa] = useState("");
  const id = aviso.aviso_provedor_id;
  if (!id) return null;
  if (!aberto) return <button type="button" disabled={ocupado} onClick={() => { setRecusa(""); setAberto(true); }}>Já conferi com o provedor…</button>;
  return <Assinatura semPin focar botao="Dar baixa no aviso" exemplo="Conferido no extrato do provedor em 12/05" recusa={recusa} aoVoltar={() => setAberto(false)}
    aoAssinar={({ motivo }) => { setRecusa(""); enviar({ caminho: `${caminho}/avisos/${id}/conferir`, descricao: "conferência do aviso", corpo: { client_mutation_id: v7(), motivo }, resposta: resultadoConferenciaSchema }, (resposta) => { aoMudar(); if (resposta.tipo === "RECUSADO") setRecusa(resposta.mensagem); else { setAberto(false); aoAvisar("Aviso conferido. Nenhum lançamento foi alterado."); } }); }}><p>A baixa só registra que alguém conferiu. Se faltar devolver dinheiro ou corrigir algo, faça isso no provedor.</p></Assinatura>;
}

function Contabilidade({ erp, situacao, caminho, aoMudar, aoAvisar }: Pick<FechamentoFinanceiro, "erp" | "situacao"> & { caminho: string; aoMudar: () => void; aoAvisar: (texto: string) => void }) {
  const { ocupado, conectado, enviar } = usarTerminal();
  const [confirmando, setConfirmando] = useState(false), [recusa, setRecusa] = useState("");
  return <section className="bloco"><h3>Contabilidade</h3>
    {!erp.configurado ? <p>Nenhum sistema de contabilidade configurado. O arquivo CSV acima serve para importar em outro sistema.</p> : <><p>{erp.enviado_em ? `Enviado pela última vez em ${quando(erp.enviado_em)}.` : "Ainda não foi enviado."} Vão os totais do rodeio, sem nome de competidor nem de operador.</p>
      {situacao === "PARCIAL" ? <p className="dica">O envio abre quando o rodeio terminar e o Hub entregar tudo à nuvem.</p> : !confirmando ? <button type="button" disabled={ocupado || !conectado} onClick={() => { setRecusa(""); setConfirmando(true); }}>{erp.enviado_em ? "Enviar de novo…" : "Enviar à contabilidade…"}</button> : <div className="confirmacao"><p>{situacao === "CONFERIR" ? "Ainda há assunto a resolver nos avisos. Enviar assim mesmo?" : "Enviar o fechamento ao sistema de contabilidade agora?"}</p>
        <div className="botoes"><button type="button" className="principal" autoFocus disabled={ocupado || !conectado} onClick={() => { enviar({ caminho: `${caminho}/enviar-erp`, descricao: "remessa à contabilidade", corpo: { client_mutation_id: v7() }, resposta: resultadoErpSchema }, (resposta) => { aoMudar(); setConfirmando(false); if (resposta.tipo === "RECUSADO") setRecusa(resposta.mensagem); else aoAvisar(`Fechamento enviado à contabilidade em ${quando(resposta.dados.enviado_em)}.`); }); }}>Enviar</button><button type="button" className="link" disabled={ocupado} onClick={() => setConfirmando(false)}>Voltar</button></div></div>}</>}
    {recusa && <p className="alerta" role="alert">{recusa}</p>}</section>;
}

/** Prestação de contas. No Hub é um retrato do que ele conhece; o fechamento que vale é o da nuvem, que junta o online e o balcão. */
export function Fechamento({ aoAvisar }: { aoAvisar: (texto: string) => void }) {
  const { rodeio, sessao, consultar } = usarTerminal(), { servico, token, base } = sessao;
  const [baixando, setBaixando] = useState(false), [erroArquivo, setErroArquivo] = useState("");
  const caminho = `/api/v1/relatorios/rodeios/${rodeio}/fechamento-financeiro`;
  const ler = useMemo(() => (sinal: AbortSignal) => consultar(caminho, fechamentoFinanceiroSchema, sinal), [consultar, caminho]);
  const { dados, falha, atualizar } = usarConsulta("fechamento", ler, { intervaloMs: 10_000, servico });
  async function baixar(formato: "csv" | "pdf") {
    setBaixando(true); setErroArquivo("");
    try { salvarArquivo(await buscarArquivo(`${caminho}?formato=${formato}`, formato, token, base, { semResposta: "O arquivo não chegou. Confira a conexão e tente de novo.", recusa: "O arquivo não pôde ser gerado.", origem: servico === "HUB" ? "O Hub" : "A nuvem" }), `fechamento-financeiro.${formato}`); }
    catch (erro) { setErroArquivo(erro instanceof Error ? erro.message : "O arquivo não pôde ser gerado."); }
    finally { setBaixando(false); }
  }
  if (!dados) return <section aria-label="Fechamento"><h2>Fechamento financeiro</h2>{falha ? <p className="alerta" role="alert">{falha}</p> : <p role="status">Somando os lançamentos…</p>}</section>;
  const { online, balcao, creditos, piso, premios, saldo, avisos } = dados, resolver = avisos.filter(({ exige_acao }) => exige_acao), informar = avisos.filter(({ exige_acao }) => !exige_acao);
  return <section aria-label="Fechamento"><h2>Fechamento financeiro</h2>{falha && <p className="alerta" role="alert">{falha}</p>}
    <p><span className={dados.situacao === "FECHADO" ? "etiqueta etiqueta-ok" : "etiqueta"}>{SITUACAO[dados.situacao]}</span> {dados.fonte === "HUB" ? "Retrato deste Hub. O fechamento final é o da nuvem, que junta as vendas online e o balcão." : dados.dados_do_hub_ate ? `Com o que o Hub enviou até ${quando(dados.dados_do_hub_ate)}.` : "O Hub ainda não enviou nada."}</p>
    <div className="botoes"><button type="button" disabled={baixando} onClick={() => { void baixar("pdf"); }}>Baixar PDF</button><button type="button" disabled={baixando} onClick={() => { void baixar("csv"); }}>Baixar CSV para planilha</button></div>
    {erroArquivo && <p className="alerta" role="alert">{erroArquivo}</p>}
    {resolver.length > 0 && <section aria-label="A resolver"><h3>{resolver.length === 1 ? "1 assunto a resolver" : `${resolver.length} assuntos a resolver`}</h3><ul>{resolver.map((aviso) => <li key={`${aviso.codigo}${aviso.aviso_provedor_id ?? aviso.mensagem}`} className="ficha ficha-alta"><div className="ficha-texto"><p><strong>{aviso.mensagem}</strong>{aviso.valor_centavos !== null && ` ${reais(aviso.valor_centavos)}`}</p>{aviso.inscricoes.length > 0 && <p className="dica">Inscrições: {aviso.inscricoes.join(", ")}</p>}</div>
      {servico === "NUVEM" && <BaixaAviso aviso={aviso} caminho={caminho} aoMudar={atualizar} aoAvisar={aoAvisar} />}</li>)}</ul></section>}
    {informar.length > 0 && <ul className="lancamentos">{informar.map((aviso) => <li key={`${aviso.codigo}${aviso.mensagem}`}>{aviso.mensagem}{aviso.valor_centavos !== null && ` ${reais(aviso.valor_centavos)}`}</li>)}</ul>}
    <div className="blocos">
      <Tabela titulo="Resultado do rodeio" linhas={[["Entrou menos o que já saiu", saldo.realizado_centavos], saldo.a_cair_centavos ? ["Desse valor, cartão que ainda não caiu na conta", saldo.a_cair_centavos] : null, ["Prêmios a pagar", -saldo.premios_a_pagar_centavos], ["Complemento do piso", -saldo.piso_complementar_centavos], ["A devolver", -saldo.a_devolver_centavos], ["Saldo previsto", saldo.previsto_centavos]]}>{saldo.a_cair_centavos > 0 && <p className="dica">No cartão, o provedor libera cada parcela cerca de 32 dias depois da anterior. Esse dinheiro é do CTG, mas não está disponível para pagar prêmio agora.</p>}</Tabela>
      <Tabela titulo="Vendas online" linhas={[[`Recebido (${online.recebido.quantidade})`, online.recebido.bruto_centavos], ["Taxas do provedor", -online.recebido.taxa_gateway_centavos], ["Taxa da plataforma", -online.recebido.taxa_plataforma_centavos], [`Estornado (${online.estornado.quantidade})`, -online.estornado.liquido_centavos], ["Líquido", online.liquido_centavos]]} />
      <Tabela titulo={`Secretaria (${balcao.quantidade})`} linhas={[...FORMAS.map(([forma, nome]) => [nome, balcao.metodos_centavos[forma]] as const), ["Total", balcao.total_centavos]]} />
      <Tabela titulo="Prêmios" linhas={[["Assinados", premios.homologados_centavos], ["Pagos", premios.pagos_centavos], ["A pagar", premios.a_pagar_centavos]]} />
      <Tabela titulo="Outros" linhas={[["Patrocínio", dados.patrocinio_centavos], ["Créditos de chuva usados", creditos.usados_centavos], ["Créditos de chuva gerados", creditos.gerados_centavos]]} />
      {piso.aplicavel && <Tabela titulo="Piso da plataforma" linhas={[["Mínimo contratado", piso.minimo_centavos], ["Já retido nas vendas online", piso.split_online_centavos], ["Complemento", piso.complementar_centavos]]} />}
    </div>
    <h3>Por prova</h3><div className="rolagem"><table className="valores"><thead><tr><th scope="col">Prova</th><th scope="col">Inscrições</th><th scope="col">Recompras</th><th scope="col">Online</th><th scope="col">Secretaria</th><th scope="col">Créditos</th><th scope="col">Prêmios</th></tr></thead><tbody>{dados.modalidades.map((item) => <tr key={item.modalidade_id}><th scope="row">{item.nome}</th><td>{item.inscricoes}</td><td>{item.recompras}</td><td>{reais(item.online_centavos)}</td><td>{reais(item.balcao_centavos)}</td><td>{reais(item.creditos_usados_centavos)}</td><td>{reais(item.premios_centavos)}</td></tr>)}</tbody></table></div>
    {dados.turnos.length > 0 && <><h3>Turnos de caixa</h3><div className="rolagem"><table className="valores"><thead><tr><th scope="col">Operador</th><th scope="col">Abriu</th><th scope="col">Fechou</th><th scope="col">Esperado</th><th scope="col">Contado</th><th scope="col">Diferença</th></tr></thead><tbody>{dados.turnos.map((turno) => <tr key={turno.sessao_id}><th scope="row">{turno.operador}</th><td>{quando(turno.aberto_em)}</td><td>{turno.fechado_em ? quando(turno.fechado_em) : "Aberto"}</td><td>{reais(turno.esperado_centavos)}</td><td>{turno.declarado_centavos === null ? "–" : reais(turno.declarado_centavos)}</td><td>{turno.diferenca_centavos === null ? "–" : reais(turno.diferenca_centavos)}</td></tr>)}</tbody></table></div></>}
    {servico === "NUVEM" && <Contabilidade erp={dados.erp} situacao={dados.situacao} caminho={caminho} aoMudar={atualizar} aoAvisar={aoAvisar} />}
  </section>;
}
