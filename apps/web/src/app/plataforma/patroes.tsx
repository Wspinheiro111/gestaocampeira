"use client";

import { useState } from "react";
import { v7 } from "uuid";
import { flagSchema, linkGeradoSchema, patraoCadastroSchema, patraoIncluidoSchema, patraoSalvoSchema } from "@gestao-campeira/contracts";
import type { LinkAcesso, PessoaEntidade } from "@gestao-campeira/contracts";
import { conferir, flag } from "../../lib/cadastro";
import { lerPatrao, situacaoDoPatrao } from "../../lib/entidade";
import { NOME_PAPEL, quando } from "../../lib/painel";
import { LinkDeAcesso } from "../link-acesso";
import { Formulario, Marcar, Texto, usarFormulario } from "../painel/cadastro/formulario";
import { usarTerminal } from "../terminal";

const edicaoSchema = patraoCadastroSchema.extend({ ativo: flagSchema }), sempre = () => true;
type Partes = { base: string; aoVoltar: () => void };

function Incluir({ base, aoVoltar, aoIncluir }: Partes & { aoIncluir: (texto: string, pessoa: PessoaEntidade, link: LinkAcesso | null) => void }) {
  const { estado, valores: v, mudar, salvar } = usarFormulario({ gravado: null, montar: () => ({ nome: "", email: "" }), ler: lerPatrao, exigeMotivo: sempre });
  return <Formulario rotulo="Incluir patrão" estado={estado} botao="Incluir" aoVoltar={aoVoltar} motivoTexto="Motivo da inclusão" motivoExemplo="Nova patronagem eleita em dezembro"
    aoSalvar={() => salvar((patrao) => ({ caminho: `${base}/patroes`, descricao: "inclusão do patrão", corpo: { patrao }, resposta: patraoIncluidoSchema, prefixo: "patrao" }), ({ pessoa, era_da_equipe: era, link }) => aoIncluir(era ? `${pessoa.nome} já era da equipe, como ${NOME_PAPEL[era]}, e passou a patrão${link ? "" : ". Entra com a senha que já tinha"}.` : `${pessoa.nome} incluído.`, pessoa, link))}>
    <div className="grade"><Texto rotulo="Nome" caminho="nome" valor={v.nome} maxLength={120} autoFocus autoCapitalize="words" aoMudar={(nome) => mudar({ nome })} /><Texto rotulo="E-mail" caminho="email" tipo="email" valor={v.email} maxLength={254} dica="Se a pessoa já for da equipe do CTG, use o e-mail dela: a conta é a mesma." aoMudar={(email) => mudar({ email })} /></div></Formulario>;
}

function Alterar({ base, pessoa, aoVoltar, aoSalvar }: Partes & { pessoa: PessoaEntidade; aoSalvar: (texto: string) => void }) {
  const { estado, valores: v, mudar, salvar } = usarFormulario({ gravado: pessoa, montar: ({ nome, email, ativo }) => ({ nome, email: email ?? "", ativo: ativo === 1 }), ler: ({ ativo, ...dados }) => conferir(edicaoSchema, { ...dados, ativo: flag(ativo) }), exigeMotivo: sempre, maisNovo: (novo, anterior) => novo.versao !== anterior.versao });
  return <Formulario rotulo={`Alterar ${pessoa.nome}`} estado={estado} botao="Salvar" aoVoltar={aoVoltar} impedido={!estado.alterado} motivoExemplo="Patrão trocou de e-mail"
    aoSalvar={() => salvar((patrao, anterior) => ({ caminho: `${base}/patroes/${pessoa.id}/editar`, descricao: "mudança do patrão", corpo: { patrao, versao_esperada: anterior.versao }, resposta: patraoSalvoSchema, prefixo: "patrao" }), ({ pessoa: salva }) => aoSalvar(`${salva.nome}: cadastro salvo.`))}>
    <div className="grade"><Texto rotulo="Nome" caminho="nome" valor={v.nome} maxLength={120} autoFocus autoCapitalize="words" aoMudar={(nome) => mudar({ nome })} /><Texto rotulo="E-mail" caminho="email" tipo="email" valor={v.email} maxLength={254} dica="Mudar o e-mail cancela o link que ainda não foi usado." aoMudar={(email) => mudar({ email })} />
      <Marcar rotulo="Pode entrar no sistema" caminho="ativo" marcado={v.ativo} aoMudar={(ativo) => mudar({ ativo })} dica="Desmarcado, a senha e o PIN param de funcionar. O nome continua no que a pessoa já assinou." /></div></Formulario>;
}

type Aberta = { tipo: "INCLUIR" } | { tipo: "ALTERAR"; id: string } | { tipo: "LINK"; id: string; nome: string; link: LinkAcesso } | null;
export function Patroes({ base, pessoas, ativo, aoMudar, aoAvisar }: { base: string; pessoas: readonly PessoaEntidade[]; ativo: boolean; aoMudar: () => void; aoAvisar: (texto: string) => void }) {
  const { ocupado, conectado, enviar } = usarTerminal(), [aberta, setAberta] = useState<Aberta>(null), [falha, setFalha] = useState(""), parado = ocupado || !conectado;
  const fechar = (texto: string) => { setAberta(null); aoMudar(); aoAvisar(texto); }, voltar = () => setAberta(null);
  function gerar({ id, nome }: PessoaEntidade) {
    setFalha("");
    enviar({ caminho: `${base}/patroes/${id}/link`, descricao: "criação do link", corpo: { client_mutation_id: v7() }, resposta: linkGeradoSchema }, (resposta) => {
      if (resposta.tipo === "RECUSADO") { setFalha(resposta.mensagem); return; }
      setAberta({ tipo: "LINK", id, nome, link: resposta.dados.link }); aoMudar();
    });
  }
  const entrega = aberta?.tipo === "LINK" && <LinkDeAcesso link={aberta.link} nome={aberta.nome} aoEntregar={() => fechar(`Falta ${aberta.nome} abrir o link e criar a senha.`)} />;
  return <section aria-label="Patrões"><div className="titulo-acao"><h3>Patrões</h3>{aberta === null && <button type="button" disabled={parado} onClick={() => setAberta({ tipo: "INCLUIR" })}>Incluir patrão</button>}</div>
    {falha && <p className="alerta" role="alert">{falha}</p>}
    {aberta?.tipo === "INCLUIR" && <div className="bloco"><Incluir base={base} aoVoltar={voltar} aoIncluir={(texto, pessoa, link) => { if (link) { setAberta({ tipo: "LINK", id: pessoa.id, nome: pessoa.nome, link }); aoMudar(); aoAvisar(texto); } else fechar(texto); }} /></div>}
    {entrega && !pessoas.some(({ id }) => aberta?.tipo === "LINK" && id === aberta.id) && entrega}
    <ul>{pessoas.map((pessoa) => { const situacao = situacaoDoPatrao(pessoa, quando);
      return <li key={pessoa.id} className="ficha ficha-alta"><div className="ficha-texto"><h4>{pessoa.nome}</h4><p>{pessoa.email ?? "Sem e-mail"} <span className={situacao.ok ? "etiqueta etiqueta-ok" : "etiqueta"}>{situacao.texto}</span></p></div>
        {aberta === null && <div className="botoes"><button type="button" disabled={parado} aria-label={`Alterar ${pessoa.nome}`} onClick={() => setAberta({ tipo: "ALTERAR", id: pessoa.id })}>Alterar</button>
          {pessoa.ativo === 1 && ativo && pessoa.email && <button type="button" disabled={parado} aria-label={`${pessoa.tem_senha ? "Link para senha nova" : "Novo convite"} de ${pessoa.nome}`} onClick={() => gerar(pessoa)}>{pessoa.tem_senha ? "Link para senha nova" : "Novo convite"}</button>}</div>}
        {aberta?.tipo === "ALTERAR" && aberta.id === pessoa.id && <Alterar base={base} pessoa={pessoa} aoVoltar={voltar} aoSalvar={fechar} />}
        {aberta?.tipo === "LINK" && aberta.id === pessoa.id && entrega}</li>; })}</ul></section>;
}
