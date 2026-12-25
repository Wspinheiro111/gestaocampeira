"use client";

import { useMemo, useState } from "react";
import { computadoresSchema, computadorParqueSchema, configuracaoRodeioSchema } from "@gestao-campeira/contracts";
import type { RodeioConfigurado } from "@gestao-campeira/contracts";
import { COPIA_DO_PARQUE, origemDoPortal } from "../../../lib/api";
import { dataBrasileira } from "../../../lib/balcao-secretaria";
import { linksDoDia } from "../../../lib/cadastro";
import type { LinkDoDia } from "../../../lib/cadastro";
import { enderecoDoParque } from "../../../lib/parque";
import { Qr } from "../../qr";
import { usarTerminal } from "../../terminal";
import { usarConsulta } from "../../usar-consulta";
import { canchasSchema } from "./canchas";
import { EstadoLeitura, usarCadastro, usarLeitura } from "./contexto";
import { Opcoes } from "./formulario";

function Endereco({ link: { nome, para, url }, grupo }: { link: LinkDoDia; grupo: string }) {
  const { avisar } = usarCadastro(), [qr, setQr] = useState(false), titulo = `${nome}, ${grupo}`;
  async function copiar() {
    try { await navigator.clipboard.writeText(url); avisar(`Endereço copiado: ${titulo}.`); }
    catch { avisar(`Não deu para copiar. Selecione o endereço e copie à mão: ${url}`); }
  }
  return <li className="ficha ficha-alta"><div className="ficha-texto"><h4>{nome}</h4><p>{para}.</p><p className="endereco">{url}</p></div>
    <div className="botoes"><button type="button" aria-label={`Copiar o endereço: ${titulo}`} onClick={() => { void copiar(); }}>Copiar</button><button type="button" aria-expanded={qr} aria-label={`QR Code: ${titulo}`} onClick={() => setQr(!qr)}>{qr ? "Esconder QR Code" : "QR Code"}</button></div>
    {qr && <Qr conteudo={url} rotulo={`QR Code: ${titulo}`} />}</li>;
}

/** Uma folha A4 para a porteira e o balcão. Só leva o que é público. */
function Cartaz({ rodeio: { nome, slug, local_parque, cidade, uf, data_inicio, data_fim, status }, origem }: { rodeio: RodeioConfigurado; origem: string }) {
  const pagina = `${origem}/r/${slug}`, preFila = `${pagina}/pre-fila`;
  return <section className="cartaz" aria-label="Cartaz do rodeio"><h2>{nome}</h2><p>{data_inicio === data_fim ? dataBrasileira(data_inicio) : `${dataBrasileira(data_inicio)} a ${dataBrasileira(data_fim)}`} · {local_parque}, {cidade} ({uf})</p>
    <div className="cartaz-codigos"><figure><Qr conteudo={preFila} rotulo="QR Code da pré-fila" /><figcaption><strong>Vai se inscrever na secretaria?</strong> Preencha antes no celular e mostre o código no balcão.</figcaption></figure>
      <figure><Qr conteudo={pagina} rotulo="QR Code da página do rodeio" /><figcaption><strong>Inscrição pela internet, placar e recompra</strong> na página do rodeio.</figcaption></figure></div>
    <p className="endereco">{pagina}</p>{status === "RASCUNHO" && <p className="cartaz-rascunho">Rascunho: os códigos só abrem depois que as inscrições forem abertas.</p>}</section>;
}

type Canchas = Parameters<typeof linksDoDia>[2];
function Links({ origem, canchas }: { origem: string; canchas: Canchas }) {
  const { rodeio } = usarTerminal();
  return <>{linksDoDia(origem, rodeio, canchas).map(({ grupo, links }) => <section key={grupo} className="grupo-links" aria-label={grupo}><h3>{grupo}</h3><ul>{links.map((link) => <Endereco key={link.url} link={link} grupo={grupo} />)}</ul></section>)}</>;
}
/** Vista da internet: os links levam ao computador do parque, que tem endereço próprio na rede de lá. */
function LinksDoParque({ canchas }: { canchas: Canchas }) {
  const { consultar } = usarTerminal(), [escolhido, setEscolhido] = useState("");
  const ler = useMemo(() => (sinal: AbortSignal) => consultar("/api/v1/entidade/computadores", computadoresSchema, sinal), [consultar]);
  const computadores = usarConsulta("computadores", ler, { intervaloMs: 15_000, servico: "NUVEM" }), hub = usarLeitura("hub", computadorParqueSchema);
  const lugar = computadores.dados && hub.dados ? enderecoDoParque(computadores.dados, hub.dados.atual) : null;
  const [primeiro, ...outros] = lugar?.tipo === "INSTALADO" ? lugar.lugares : [], usado = [primeiro, ...outros].find((item) => item?.device_id === escolhido) ?? primeiro;
  return <EstadoLeitura consultas={[computadores, hub]}>{lugar?.tipo === "MANUAL" && <Links origem={window.location.origin} canchas={canchas} />}
    {lugar?.tipo === "FALTA" && <p className="aviso-comissao">{lugar.motivo} <a href="/painel/computadores">Ver os computadores do parque</a></p>}
    {lugar?.tipo === "INSTALADO" && usado && <><p>Valem só na rede do parque, e o aparelho precisa confiar no computador uma vez. <a href="/painel/computadores">Pegar o certificado</a></p>
      {outros.length > 0 && <Opcoes rotulo="Qual computador vai comandar este rodeio?" caminho="computador" valor={usado.device_id} opcoes={lugar.lugares.map(({ device_id, nome, endereco }) => ({ valor: device_id, nome, texto: endereco }))} aoMudar={setEscolhido} />}
      <Links origem={usado.endereco} canchas={canchas} /></>}</EstadoLeitura>;
}

export function Enderecos() {
  const configuracao = usarLeitura("configuracao", configuracaoRodeioSchema), canchas = usarLeitura("canchas?todas=1", canchasSchema), dados = configuracao.dados?.rodeio;
  return <section aria-label="Links e cartaz"><h2>Cartaz com QR Code</h2><EstadoLeitura consultas={[configuracao, canchas]}>{dados && <p>Imprima e deixe na porteira, no balcão e na copa. {dados.status === "RASCUNHO" && <strong>As inscrições ainda não abriram: quem ler os códigos agora não encontra a página.</strong>}</p>}
    {dados && <div className="botoes"><button type="button" className="principal" onClick={() => window.print()}>Imprimir o cartaz</button></div>}</EstadoLeitura>
    {dados && <Cartaz rodeio={dados} origem={origemDoPortal()} />}
    {canchas.dados && <section aria-label="Links do dia"><h2>Links do dia</h2><p>Um endereço para cada aparelho do parque. Eles só respondem depois que o rodeio começar no Hub, e quem entra usa o próprio PIN. O telão e a transmissão abrem sem PIN.</p>
      {COPIA_DO_PARQUE ? <Links origem={window.location.origin} canchas={canchas.dados.canchas} /> : <LinksDoParque canchas={canchas.dados.canchas} />}</section>}</section>;
}
