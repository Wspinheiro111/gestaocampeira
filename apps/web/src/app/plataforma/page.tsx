"use client";

import { Suspense, useCallback, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { entidadeDetalheSchema, entidadesPlataformaSchema } from "@gestao-campeira/contracts";
import type { EntidadeDetalhe, EntidadeResumo, RegistroEntidade } from "@gestao-campeira/contracts";
import { diaPorExtenso } from "../../lib/cadastro";
import { quemRegistrou } from "../../lib/entidade";
import { idDispositivo } from "../../lib/fila-narrador";
import { NOME_PAPEL, nomeCampo, quando, SITUACAO_RODEIO, valorCampo } from "../../lib/painel";
import { FormularioNuvem, usarEntrada } from "../acesso-nuvem";
import type { AcessoNuvem } from "../acesso-nuvem";
import { EstadoLeitura } from "../painel/cadastro/contexto";
import { Voltar } from "../painel/voltar";
import { PainelNuvem, usarNavegacao } from "../painel-nuvem";
import { TerminalProvider, usarSessao, usarTerminal } from "../terminal";
import type { Sessao } from "../terminal";
import { usarConsulta } from "../usar-consulta";
import { DadosCtg, NovoCtg, Situacao } from "./cadastro";
import { LigacaoGestaoCtg } from "./gestaoctg";
import { Patroes } from "./patroes";
import { RecebimentoCtg } from "./recebimento";

const ACESSO: AcessoNuvem = { papeis: ["SUPER_ADMIN"], recusa: "Este acesso não é da administração do sistema. Quem é do CTG entra pelo painel." };
/** CTG novo ainda não tem identificador. */
const NOVO = "novo", ENTIDADES = "/api/v1/plataforma/entidades";
type Lugar = { ctg: string };
const enderecoDe = ({ ctg }: Lugar) => ctg ? `?${new URLSearchParams({ ctg })}` : "?";
const contar = (quantidade: number, um: string, varios: string) => `${quantidade} ${quantidade === 1 ? um : varios}`;

function Lista({ itens, aoAbrir }: { itens: readonly EntidadeResumo[]; aoAbrir: (ctg: string) => void }) {
  return <section aria-label="CTGs"><div className="titulo-acao"><h2>CTGs no sistema</h2><button type="button" className="principal" onClick={() => aoAbrir(NOVO)}>Novo CTG</button></div>
    {itens.length === 0 ? <p>Nenhum CTG cadastrado. Comece pelo nome, a cidade e o e-mail do patrão.</p> : <ul>{itens.map((item) => <li key={item.id} className="ficha"><div className="ficha-texto"><h3>{item.nome_entidade}</h3>
      <p>{item.cidade} ({item.uf}) · {item.rodeios ? contar(item.rodeios, "rodeio", "rodeios") : "nenhum rodeio ainda"} {!item.ativo && <span className="etiqueta">Suspenso</span>} {item.em_andamento > 0 && <span className="etiqueta etiqueta-ok">Rodeio acontecendo</span>} {!item.patrao_entrou && <span className="etiqueta">Patrão ainda sem senha</span>}</p></div>
      <button type="button" aria-label={`Abrir ${item.nome_entidade}`} onClick={() => aoAbrir(item.id)}>Abrir</button></li>)}</ul>}</section>;
}

function Registro({ registro }: { registro: RegistroEntidade }) {
  const { mudancas, mudancas_omitidas: omitidas } = registro;
  return <li className="registro"><div className="registro-topo"><time dateTime={registro.em}>{quando(registro.em)}</time><h4>{registro.titulo}</h4></div>
    <p>{registro.alvo && <><strong>{registro.alvo}</strong>. </>}{quemRegistrou(registro)}: “{registro.motivo}”</p>
    {mudancas.length > 0 && <details><summary>O que mudou</summary><ul>{mudancas.map(({ campo, de, para }) => <li key={campo}>{nomeCampo(campo)}: {de !== null && <><s>{valorCampo(campo, de)}</s> → </>}{valorCampo(campo, para)}</li>)}{omitidas > 0 && <li>e mais {contar(omitidas, "campo", "campos")}</li>}</ul></details>}</li>;
}

function Detalhe({ dados: { entidade, patroes, rodeios, historico, gestaoctg, recebimento }, aoMudar, aoAvisar }: { dados: EntidadeDetalhe; aoMudar: () => void; aoAvisar: (texto: string) => void }) {
  const base = `${ENTIDADES}/${entidade.id}`, ativo = entidade.ativo === 1, salvar = (texto: string) => { aoMudar(); aoAvisar(texto); };
  return <div className="ficha-ctg">
    {!ativo && <p className="aviso-comissao">CTG suspenso: ninguém entra e a página dos rodeios está fora do ar.</p>}
    <Patroes base={base} pessoas={patroes} ativo={ativo} aoMudar={aoMudar} aoAvisar={aoAvisar} />
    <h3>Cadastro e acordo</h3><DadosCtg entidade={entidade} aoSalvar={salvar} />
    <section aria-label="Rodeios"><h3>Rodeios</h3>{rodeios.length === 0 ? <p>Nenhum rodeio ainda. Quem cria é o patrão, no painel do CTG.</p> : <ul>{rodeios.map((rodeio) => <li key={rodeio.id} className="ficha"><div className="ficha-texto"><h4>{rodeio.nome}</h4><p>Começa {diaPorExtenso(rodeio.data_inicio)} <span className="etiqueta">{SITUACAO_RODEIO[rodeio.status]}</span></p></div></li>)}</ul>}</section>
    <RecebimentoCtg base={base} recebimento={recebimento} aoSalvar={salvar} />
    <LigacaoGestaoCtg base={base} cnpj={entidade.cnpj} gestaoctg={gestaoctg} aoSalvar={salvar} />
    <Situacao entidade={entidade} aoSalvar={salvar} />
    <section aria-label="Histórico"><h3>Histórico</h3><p className="dica">O que foi feito no cadastro e nos acessos deste CTG. Só leitura: nada daqui pode ser apagado.</p><ul>{historico.map((registro) => <Registro key={registro.id} registro={registro} />)}</ul></section></div>;
}
function Ctg({ id, aoVoltar, aoMudar, aoAvisar }: { id: string; aoVoltar: () => void; aoMudar: () => void; aoAvisar: (texto: string) => void }) {
  const { consultar } = usarTerminal(), ler = useMemo(() => (sinal: AbortSignal) => consultar(`${ENTIDADES}/${encodeURIComponent(id)}`, entidadeDetalheSchema, sinal), [consultar, id]);
  const consulta = usarConsulta(`ctg:${id}`, ler, { intervaloMs: 15_000, servico: "NUVEM" }), { dados, atualizar } = consulta;
  return <section aria-label={dados?.entidade.nome_entidade ?? "CTG"}><Voltar titulo={dados?.entidade.nome_entidade ?? "CTG"} texto="Voltar aos CTGs" aoVoltar={aoVoltar} />
    <EstadoLeitura consultas={[consulta]}>{dados && <Detalhe dados={dados} aoMudar={() => { atualizar(); aoMudar(); }} aoAvisar={aoAvisar} />}</EstadoLeitura></section>;
}

function Painel({ sessao, aoTrocarSessao, aoSair }: { sessao: Sessao; aoTrocarSessao: (sessao: Sessao) => void; aoSair: () => void }) {
  const endereco = useSearchParams(), [dispositivo] = useState(idDispositivo), [recado, setRecado] = useState("");
  const envio = usarSessao(sessao, aoTrocarSessao), { enviar, consultar, ocupado } = envio;
  const ler = useMemo(() => (sinal: AbortSignal) => consultar(ENTIDADES, entidadesPlataformaSchema, sinal), [consultar]);
  const { dados: lista, falha, atualizar } = usarConsulta("ctgs", ler, { intervaloMs: 15_000, servico: "NUVEM" }), conectado = lista !== null && falha === null;
  const navegacao = usarNavegacao<Lugar>({ ctg: endereco.get("ctg") ?? "" }, enderecoDe, ocupado), { lugar: { ctg }, ir, descartar } = navegacao;
  const abrir = useCallback((destino: string) => { setRecado(""); ir({ ctg: destino }); }, [ir]), aLista = () => abrir("");
  const terminal = useMemo(() => ({ rodeio: "", sessao, dispositivo, ocupado, conectado, consultar, enviar }), [sessao, dispositivo, ocupado, conectado, consultar, enviar]);
  return <TerminalProvider value={terminal}>
    <PainelNuvem titulo="Administração do sistema" detalhe={`Gestão Campeira · ${NOME_PAPEL[sessao.papel]}`} acesso={ACESSO} sessao={sessao} envio={envio} falha={falha} carregado={lista !== null} navegacao={navegacao} recado={recado} aoFecharRecado={() => setRecado("")} aoSair={aoSair}>
      <div key={ctg} className="area">{!lista ? <p role="status">{falha ? "Tentando de novo…" : "Carregando os CTGs…"}</p> : !ctg ? <Lista itens={lista.entidades} aoAbrir={abrir} />
        : ctg === NOVO ? <NovoCtg gestaoctg={lista.gestaoctg} aoVoltar={aLista} aoCriar={({ id }) => { descartar(); abrir(id); atualizar(); }} /> : <Ctg id={ctg} aoVoltar={aLista} aoMudar={atualizar} aoAvisar={setRecado} />}</div></PainelNuvem>
  </TerminalProvider>;
}

function Pagina() {
  const [sessao, setSessao] = usarEntrada(ACESSO.papeis);
  if (sessao) return <Painel sessao={sessao} aoTrocarSessao={setSessao} aoSair={() => setSessao(null)} />;
  return <main className="terminal painel terminal-acesso"><h1>Administração do sistema</h1><p className="desenvolvimento">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
    <p>Cadastro dos CTGs e dos patrões. Quem é do CTG entra pelo <a href="/painel">painel</a>.</p><FormularioNuvem botao="Entrar" acesso={ACESSO} aoEntrar={(nova) => { setSessao(nova); return null; }} /></main>;
}
export default function PaginaPlataforma() { return <Suspense fallback={<main className="terminal painel"><p>Carregando…</p></main>}><Pagina /></Suspense>; }
