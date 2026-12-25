"use client";

import { Suspense, useMemo, useState } from "react";
import { computadoresSchema } from "@gestao-campeira/contracts";
import type { ComputadorInstalado } from "@gestao-campeira/contracts";
import { idDispositivo } from "../../../lib/fila-narrador";
import { NOME_PAPEL, quando } from "../../../lib/painel";
import { NOME_CONFERENCIA, nomeDoItem, resumoConferencia, SITUACAO_COMPUTADOR } from "../../../lib/parque";
import { FormularioNuvem, usarEntrada } from "../../acesso-nuvem";
import type { AcessoNuvem } from "../../acesso-nuvem";
import { PainelNuvem, usarNavegacao } from "../../painel-nuvem";
import { TerminalProvider, usarSessao, usarTerminal } from "../../terminal";
import type { Sessao } from "../../terminal";
import { usarConsulta } from "../../usar-consulta";
import { Formulario, usarFormulario } from "../cadastro/formulario";
import { Certificado } from "./certificado";
import { CodigoAberto, NovoCodigo } from "./codigo";

const ACESSO: AcessoNuvem = { papeis: ["PATRAO", "DIRETOR_CAMPEIRO"], recusa: "Quem cuida dos computadores do parque é o patrão ou o diretor campeiro." };
/** Uma página só: não há para onde navegar dentro dela. */
const AQUI = {}, semEndereco = () => "?";
const semCampos = () => ({}), nadaALer = () => ({ dados: {}, erros: {} }), sempre = () => true;
type Partes = { computador: ComputadorInstalado; aoMudar: () => void; aoAvisar: (texto: string) => void };

function Retirar({ computador: { device_id, nome }, aoMudar, aoAvisar, aoVoltar }: Partes & { aoVoltar: () => void }) {
  const { estado, salvar } = usarFormulario({ gravado: null, montar: semCampos, ler: nadaALer, exigeMotivo: sempre });
  return <Formulario rotulo={`Retirar ${nome}`} estado={estado} botao="Retirar o computador" aoVoltar={aoVoltar} motivoTexto="Motivo" motivoExemplo="O notebook foi vendido"
    aoSalvar={() => salvar(() => ({ caminho: "/api/v1/entidade/computadores/retirar", descricao: "retirada do computador", corpo: { device_id }, resposta: computadoresSchema }), () => { aoMudar(); aoAvisar(`${nome} foi retirado. A nuvem não aceita mais nada dele.`); })}>
    <p>A senha deste computador para de valer na hora, e isso não tem volta: para usar a máquina outra vez, instale de novo com outro código. O que ele já mandou para a nuvem continua guardado.</p><p>Por segurança, o próximo computador que você instalar vem com outro certificado, e os aparelhos vão precisar confiar nele.</p></Formulario>;
}

function Computador(partes: Partes) {
  const { computador, aoAvisar } = partes, { nome, maquina, versao, endereco, situacao, rodeios, conferencia, conferido_em, certificado, instalado_em, device_id } = computador;
  const { ocupado } = usarTerminal(), [aberto, setAberto] = useState<"certificado" | "retirar" | null>(null), resumo = resumoConferencia(computador), { nome: rotulo, texto } = SITUACAO_COMPUTADOR[situacao], emUso = situacao === "PRONTO" || situacao === "OPERANDO";
  return <section className="bloco" aria-label={nome}><h3>{nome} <span className={emUso ? "etiqueta etiqueta-ok" : "etiqueta"}>{rotulo}</span></h3>
    <p>{rodeios.length ? `Comanda ${rodeios.join(", ")}.` : texto} <span className="dica">Máquina {maquina}, programa {versao}, instalado em {quando(instalado_em)}.</span></p>
    {emUso && <><p className={resumo.ok ? undefined : "aviso-comissao"}>{resumo.texto}{conferido_em && ` Conferido em ${quando(conferido_em)}.`}</p>
      {conferencia && <details><summary>Ver a conferência</summary><ul>{conferencia.map(({ item, situacao: resultado, detalhe }) => <li key={item} className="ficha"><div className="ficha-texto"><h4>{nomeDoItem(item)} <span className={resultado === "OK" ? "etiqueta etiqueta-ok" : "etiqueta"}>{NOME_CONFERENCIA[resultado]}</span></h4><p>{detalhe}</p></div></li>)}</ul><p className="dica">Para conferir de novo, rode <span className="endereco">sudo campeira conferir</span> no computador do parque.</p></details>}
      {endereco && <p>Telas do parque em <a className="endereco" href={`${endereco}/painel`}>{endereco}</a>, só na rede do parque.</p>}</>}
    {aberto === "certificado" && certificado && <Certificado device_id={device_id} nome={nome} numero={certificado} />}
    {aberto === "retirar" ? <Retirar {...partes} aoVoltar={() => setAberto(null)} /> : emUso || situacao === "TROCADO" ? <div className="botoes">
      {emUso && certificado && <button type="button" aria-expanded={aberto === "certificado"} onClick={() => setAberto(aberto ? null : "certificado")}>{aberto === "certificado" ? "Esconder o certificado" : "Certificado para os aparelhos"}</button>}
      {situacao !== "OPERANDO" && <button type="button" className="link" disabled={ocupado} onClick={() => { aoAvisar(""); setAberto("retirar"); }}>Retirar este computador…</button>}</div> : null}</section>;
}

function Painel({ sessao, aoTrocarSessao, aoSair }: { sessao: Sessao; aoTrocarSessao: (sessao: Sessao) => void; aoSair: () => void }) {
  const [dispositivo] = useState(idDispositivo), [recado, setRecado] = useState(""), [esperando, setEsperando] = useState(false);
  const envio = usarSessao(sessao, aoTrocarSessao), { enviar, consultar, ocupado } = envio, navegacao = usarNavegacao(AQUI, semEndereco, ocupado);
  // Com código aberto, alguém está instalando: a tela pergunta mais vezes para mostrar o computador assim que ele aparecer.
  const ler = useMemo(() => async (sinal: AbortSignal) => { const lido = await consultar("/api/v1/entidade/computadores", computadoresSchema, sinal); setEsperando(lido.codigos.length > 0); return lido; }, [consultar]);
  const { dados, falha, atualizar } = usarConsulta("computadores", ler, { intervaloMs: esperando ? 4_000 : 15_000, servico: "NUVEM" }), conectado = dados !== null && falha === null;
  const terminal = useMemo(() => ({ rodeio: "", sessao, dispositivo, ocupado, conectado, consultar, enviar }), [sessao, dispositivo, ocupado, conectado, consultar, enviar]);
  const aoMudar = () => { setRecado(""); atualizar(); }, ativos = dados?.computadores.filter(({ situacao }) => situacao !== "RETIRADO") ?? [], retirados = dados?.computadores.filter(({ situacao }) => situacao === "RETIRADO") ?? [];
  return <TerminalProvider value={terminal}>
    <PainelNuvem titulo="Computadores do parque" detalhe={`Gestão Campeira · ${NOME_PAPEL[sessao.papel]}`} acesso={ACESSO} sessao={sessao} envio={envio} falha={falha} carregado={dados !== null} navegacao={navegacao} recado={recado} aoFecharRecado={() => setRecado("")} aoSair={aoSair}>
      <div className="area">{!dados ? <p role="status">{falha ? "Tentando de novo…" : "Carregando…"}</p> : <><h2>Computadores do parque</h2><p>Um computador comanda o rodeio dentro do parque, mesmo sem internet. Instale um para o dia e, se puder, outro de reserva: se o primeiro se perder, a troca leva minutos.</p>
        {dados.codigos.map((codigo) => <CodigoAberto key={codigo.id} codigo={codigo} aoMudar={aoMudar} aoAvisar={setRecado} />)}
        {ativos.map((computador) => <Computador key={computador.device_id} computador={computador} aoMudar={aoMudar} aoAvisar={setRecado} />)}
        <section className="bloco" aria-label="Instalar um computador"><h3>Instalar um computador</h3>{dados.disponivel ? <><p>Gere um código aqui e use no computador do parque. Ninguém precisa mexer em arquivo de configuração.</p><NovoCodigo sugestao="Notebook da secretaria" aoGerar={aoMudar} /></>
          : <p>Esta nuvem ainda não está preparada para instalar com código. A administração do sistema é quem liga isso.</p>}</section>
        {retirados.length > 0 && <details><summary>Computadores retirados ({retirados.length})</summary><ul>{retirados.map(({ device_id, nome, maquina, retirado_em }) => <li key={device_id} className="ficha"><div className="ficha-texto"><h4>{nome}</h4><p>Máquina {maquina}{retirado_em && `, retirado em ${quando(retirado_em)}`}.</p></div></li>)}</ul></details>}
      </>}</div></PainelNuvem>
  </TerminalProvider>;
}

function Pagina() {
  const [sessao, setSessao] = usarEntrada(ACESSO.papeis);
  if (sessao) return <Painel sessao={sessao} aoTrocarSessao={setSessao} aoSair={() => setSessao(null)} />;
  return <main className="terminal painel terminal-acesso"><h1>Computadores do parque</h1><p className="desenvolvimento">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
    <p>Entrada de patrão e diretor campeiro, pela internet.</p><FormularioNuvem botao="Entrar" acesso={ACESSO} aoEntrar={(nova) => { setSessao(nova); return null; }} /></main>;
}
export default function PaginaComputadores() { return <Suspense fallback={<main className="terminal painel"><p>Carregando…</p></main>}><Pagina /></Suspense>; }
