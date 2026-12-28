"use client";

import { useState } from "react";
import { v7 } from "uuid";
import { z } from "zod";
import { equipeRodeioSchema, linkGeradoSchema, membroEquipeSchema, pinNovoSchema, senhaNovaSchema } from "@gestao-campeira/contracts";
import type { LinkAcesso, MembroEquipe } from "@gestao-campeira/contracts";
import { conferir, faltasDaEquipe, formularioDoMembro, FUNCOES, lerMembro, membroExigeMotivo, sortearPin } from "../../../lib/cadastro";
import { quemFaz } from "../../../lib/painel";
import { LinkDeAcesso } from "../../link-acesso";
import { usarTerminal } from "../../terminal";
import { canchasSchema } from "./canchas";
import { EstadoLeitura, usarCadastro, usarLeitura } from "./contexto";
import { Formulario, Marcar, Opcoes, Texto, usarFormulario } from "./formulario";

const membroSalvoSchema = z.object({ membro: membroEquipeSchema });
const pinDigitadoSchema = z.object({ pin: pinNovoSchema }), senhaDigitadaSchema = z.object({ senha: senhaNovaSchema });
const funcaoDe = (papel: MembroEquipe["papel"]) => FUNCOES.find((funcao) => funcao.papel === papel);
const OPCOES = FUNCOES.map(({ papel, nome, faz }) => ({ valor: papel, nome, texto: faz }));
type Tela = "DADOS" | "PIN" | "SENHA";
type Partes = { pessoa: MembroEquipe; aoTerminar: (texto: string) => void; aoVoltar: () => void };

function Dados({ pessoa, eu, aoSalvar, aoVoltar }: { pessoa: MembroEquipe | null; eu: boolean; aoSalvar: (membro: MembroEquipe) => void; aoVoltar: () => void }) {
  const { rodeio } = usarTerminal(), { estado, valores: v, mudar, salvar } = usarFormulario({ gravado: pessoa, montar: formularioDoMembro, ler: lerMembro, exigeMotivo: (atual, novo) => atual !== null && membroExigeMotivo(atual, novo), maisNovo: (novo, base) => novo?.versao !== base?.versao });
  return <Formulario rotulo={pessoa ? `Alterar ${pessoa.nome}` : "Pessoa nova"} estado={estado} botao={pessoa ? "Salvar" : "Incluir na equipe"} aoVoltar={aoVoltar} impedido={pessoa !== null && !estado.alterado} motivoTexto="Motivo da mudança de função ou de acesso" motivoExemplo="Vai narrar no lugar do titular"
    aoSalvar={() => salvar((membro, base) => { const { ativo, ...novo } = membro; return { caminho: `/api/v1/rodeios/${rodeio}/equipe${base ? `/${base.id}/editar` : ""}`, descricao: base ? "mudança na equipe" : "inclusão na equipe", corpo: base ? { membro: { ...novo, ativo }, versao_esperada: base.versao } : { membro: novo }, resposta: membroSalvoSchema, prefixo: "membro" }; }, ({ membro }) => aoSalvar(membro))}>
    <div className="grade"><Texto rotulo="Nome" caminho="nome" valor={v.nome} maxLength={120} autoFocus aoMudar={(nome) => mudar({ nome })} />
      <Texto rotulo="E-mail (opcional)" caminho="email" tipo="email" valor={v.email} maxLength={254} dica="Só faz falta para quem entra pela internet, com senha: patrão, diretor e tesoureiro." aoMudar={(email) => mudar({ email })} />
      {eu ? <p className="dica campo-largo">Esta pessoa é você. Sua função e seu acesso só podem ser mudados por outro patrão.</p> : <><Opcoes rotulo="Função" caminho="papel" valor={v.papel} opcoes={OPCOES} aoMudar={(papel) => mudar({ papel })} />
        {pessoa && <Marcar rotulo="Pode entrar no sistema" caminho="ativo" marcado={v.ativo} aoMudar={(ativo) => mudar({ ativo })} dica="Desmarcado, o PIN e a senha param de funcionar. O nome continua no que a pessoa já assinou." />}</>}</div></Formulario>;
}

/** O PIN aparece só aqui, uma vez, para quem vai entregá-lo. O sistema guarda apenas a impressão dele. */
function DefinirPin({ pessoa, aoGravar, aoTerminar, aoVoltar }: Partes & { aoGravar: () => void }) {
  const { rodeio, ocupado, enviar } = usarTerminal(), [visivel, setVisivel] = useState(false), [entregar, setEntregar] = useState(""), [falha, setFalha] = useState("");
  const { estado, valores, mudar, adotar, salvar } = usarFormulario({ gravado: "", montar: (pin: string) => ({ pin }), ler: (digitado) => conferir(pinDigitadoSchema, digitado) });
  const caminho = `/api/v1/rodeios/${rodeio}/equipe/${pessoa.id}/pin`;
  if (entregar) return <div className="confirmacao" role="group" aria-label={`PIN de ${pessoa.nome}`}><p>PIN de <strong>{pessoa.nome}</strong> gravado. Entregue agora, ele não aparece de novo:</p><p className="pin-novo">{entregar.slice(0, 3)} {entregar.slice(3)}</p><div className="botoes"><button type="button" className="principal" autoFocus onClick={() => aoTerminar(`${pessoa.nome} já pode entrar com o PIN.`)}>Já entreguei</button></div></div>;
  return <Formulario rotulo={`PIN de ${pessoa.nome}`} estado={estado} botao="Gravar o PIN" aoVoltar={aoVoltar} aoSalvar={() => salvar(({ pin }) => ({ caminho, descricao: "definição do PIN", corpo: { pin }, resposta: membroSalvoSchema }), () => { const { pin } = valores; adotar(""); if (visivel) { setEntregar(pin); aoGravar(); } else aoTerminar(`PIN de ${pessoa.nome} gravado.`); })}>
    <p>{pessoa.tem_pin ? "O PIN atual para de valer assim que o novo for gravado." : "Com o PIN, a pessoa entra nos terminais do parque e assina decisões."} São seis números, sem sequência nem repetição fácil.</p>
    <div className="grade"><Texto rotulo="PIN novo" caminho="pin" tipo={visivel ? "text" : "password"} valor={valores.pin} numerico="numeric" maxLength={6} curto autoFocus autoComplete="new-password" aoMudar={(texto) => { setVisivel(false); mudar({ pin: texto.replace(/\D/g, "") }); }} /></div>
    <div className="botoes"><button type="button" onClick={() => { mudar({ pin: sortearPin() }); setVisivel(true); }}>Sortear um PIN</button>
      {pessoa.tem_pin && <button type="button" className="link" disabled={ocupado} onClick={() => { setFalha(""); enviar({ caminho, descricao: "retirada do PIN", corpo: { client_mutation_id: v7(), pin: null }, resposta: membroSalvoSchema }, (resposta) => { if (resposta.tipo === "RECUSADO") setFalha(resposta.mensagem); else aoTerminar(`${pessoa.nome} ficou sem PIN.`); }); }}>Retirar o PIN atual</button>}</div>
    {falha && <p className="alerta" role="alert">{falha}</p>}</Formulario>;
}

/** Melhor que o patrão inventar a senha é a própria pessoa criar a dela, pelo link. Definir aqui serve a quem está do lado. */
function DefinirSenha({ pessoa, eu, aoGerar, aoTerminar, aoVoltar }: Partes & { eu: boolean; aoGerar: () => void }) {
  const { rodeio, ocupado, enviar } = usarTerminal(), [visivel, setVisivel] = useState(false), [falha, setFalha] = useState(""), [link, setLink] = useState<LinkAcesso | null>(null);
  const { estado, valores, mudar, salvar } = usarFormulario({ gravado: "", montar: (senha: string) => ({ senha }), ler: (digitada) => conferir(senhaDigitadaSchema, digitada) });
  const caminho = `/api/v1/rodeios/${rodeio}/equipe/${pessoa.id}/senha`;
  if (link) return <LinkDeAcesso link={link} nome={pessoa.nome} aoEntregar={() => aoTerminar(`Falta ${pessoa.nome} abrir o link e criar a senha.`)} />;
  return <Formulario rotulo={`Senha de ${pessoa.nome}`} estado={estado} botao="Gravar a senha" aoVoltar={aoVoltar} aoSalvar={() => salvar(({ senha }) => ({ caminho, descricao: "definição da senha", corpo: { senha }, resposta: membroSalvoSchema }), () => aoTerminar(`Senha de ${pessoa.nome} gravada. A entrada é com ${pessoa.email ?? "o e-mail"}.`))}>
    {pessoa.ativo === 1 && !eu && <><p>O melhor é a própria pessoa criar a senha. Gere um link e mande para ela, ou defina a senha aqui embaixo.</p>
      <div className="botoes"><button type="button" disabled={ocupado} onClick={() => { setFalha(""); enviar({ caminho: `/api/v1/rodeios/${rodeio}/equipe/${pessoa.id}/link`, descricao: "criação do link", corpo: { client_mutation_id: v7() }, resposta: linkGeradoSchema }, (resposta) => { if (resposta.tipo === "RECUSADO") setFalha(resposta.mensagem); else { setLink(resposta.dados.link); aoGerar(); } }); }}>Gerar um link para {pessoa.nome}</button></div></>}
    <p>Serve para entrar pela internet, com o e-mail {pessoa.email}. Pelo menos 10 caracteres. {eu ? "Depois de gravar, você entra de novo com a senha nova." : "Quem estiver dentro com a senha antiga precisa entrar de novo."}</p>
    <div className="grade"><Texto rotulo="Senha nova" caminho="senha" tipo={visivel ? "text" : "password"} valor={valores.senha} autoFocus autoComplete="new-password" aoMudar={(senha) => mudar({ senha })} /><Marcar rotulo="Mostrar a senha" marcado={visivel} aoMudar={setVisivel} /></div>
    {pessoa.tem_senha && !eu && <button type="button" className="link" disabled={ocupado} onClick={() => { setFalha(""); enviar({ caminho, descricao: "retirada da senha", corpo: { client_mutation_id: v7(), senha: null }, resposta: membroSalvoSchema }, (resposta) => { if (resposta.tipo === "RECUSADO") setFalha(resposta.mensagem); else aoTerminar(`${pessoa.nome} não entra mais pela internet.`); }); }}>Retirar a senha atual</button>}
    {falha && <p className="alerta" role="alert">{falha}</p>}</Formulario>;
}

export function Equipe() {
  const { ocupado, conectado } = usarTerminal(), { aberto, avisar } = usarCadastro(), consulta = usarLeitura("equipe", equipeRodeioSchema), consultaCanchas = usarLeitura("canchas?todas=1", canchasSchema), { dados, atualizar } = consulta;
  const [aberta, setAberta] = useState<{ id: string; tela: Tela } | null>(null);
  const terminar = (texto: string) => { setAberta(null); atualizar(); avisar(texto); }, voltar = () => setAberta(null);
  const ativas = consultaCanchas.dados?.canchas.filter(({ ativa }) => ativa === 1).length ?? 0, faltas = dados && consultaCanchas.dados ? faltasDaEquipe(dados.equipe, ativas) : [];
  const edita = dados?.pode_editar === true, parado = ocupado || !conectado;
  return <section aria-label="Equipe"><div className="titulo-acao"><h2>Equipe</h2>{edita && aberta === null && <button type="button" className="principal" disabled={parado} onClick={() => setAberta({ id: "", tela: "DADOS" })}>Incluir pessoa</button>}</div>
    <p>A equipe é da entidade e vale para todos os rodeios dela. {!aberto && "Com o parque na internet, tirar ou devolver um acesso e trocar um PIN chegam lá em instantes. Pessoa nova e mudança de função só valem no próximo rodeio."}</p>
    {dados && !edita && <p className="dica">Quem altera a equipe: {quemFaz("EQUIPE")}.</p>}
    <EstadoLeitura consultas={[consulta]}>{dados && <>
      {faltas.length > 0 && aberto && <ul className="faltas" aria-label="O que falta na equipe">{faltas.map((texto) => <li key={texto}>{texto}</li>)}</ul>}
      {aberta?.id === "" && <section className="bloco" aria-label="Incluir pessoa"><h3>Incluir pessoa</h3><Dados pessoa={null} eu={false} aoVoltar={voltar} aoSalvar={(membro) => { atualizar(); avisar(`${membro.nome} entrou na equipe. Falta definir o PIN.`); setAberta({ id: membro.id, tela: "PIN" }); }} /></section>}
      <ul>{dados.equipe.map((pessoa) => { const tela = aberta?.id === pessoa.id ? aberta.tela : null, eu = pessoa.id === dados.eu, funcao = funcaoDe(pessoa.papel), abrir = (qual: Tela) => setAberta({ id: pessoa.id, tela: qual });
        return <li key={pessoa.id} className="ficha ficha-alta"><div className="ficha-texto"><h3>{pessoa.nome}{eu && " (você)"}</h3><p>{funcao?.nome}{pessoa.email && ` · ${pessoa.email}`}</p>
            <p>{pessoa.ativo === 0 && <span className="etiqueta">Sem acesso</span>} <span className={pessoa.tem_pin ? "etiqueta etiqueta-ok" : "etiqueta"}>{pessoa.tem_pin ? "Com PIN" : "Sem PIN"}</span> {(funcao?.entrada === "AMBOS" || pessoa.tem_senha) && <span className={pessoa.tem_senha ? "etiqueta etiqueta-ok" : "etiqueta"}>{pessoa.tem_senha ? "Com senha" : "Sem senha"}</span>}</p></div>
          {edita && aberta === null && <div className="botoes"><button type="button" disabled={parado} aria-label={`Alterar ${pessoa.nome}`} onClick={() => abrir("DADOS")}>Alterar</button><button type="button" disabled={parado} aria-label={`PIN de ${pessoa.nome}`} onClick={() => abrir("PIN")}>{pessoa.tem_pin ? "Trocar PIN" : "Definir PIN"}</button>
            {pessoa.email && (funcao?.entrada === "AMBOS" || pessoa.tem_senha) && <button type="button" disabled={parado} aria-label={`Senha de ${pessoa.nome}`} onClick={() => abrir("SENHA")}>{pessoa.tem_senha ? "Trocar senha" : "Definir senha"}</button>}</div>}
          {tela === "DADOS" && <Dados pessoa={pessoa} eu={eu} aoVoltar={voltar} aoSalvar={(membro) => terminar(`${membro.nome}: cadastro salvo.`)} />}
          {tela === "PIN" && <DefinirPin pessoa={pessoa} aoGravar={() => { atualizar(); avisar(`PIN de ${pessoa.nome} gravado.`); }} aoTerminar={terminar} aoVoltar={voltar} />}{tela === "SENHA" && <DefinirSenha pessoa={pessoa} eu={eu} aoGerar={atualizar} aoTerminar={terminar} aoVoltar={voltar} />}</li>; })}</ul></>}</EstadoLeitura></section>;
}
