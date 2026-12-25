"use client";

import { useState } from "react";
import { entidadeCriadaSchema, entidadeGravadaSchema, UFS } from "@gestao-campeira/contracts";
import type { CtgEncontrado, EntidadeGravada, LinkAcesso } from "@gestao-campeira/contracts";
import { z } from "zod";
import { slugDoNome } from "../../lib/cadastro";
import { COBRANCAS, entidadeExigeMotivo, entidadeNova, exemploDaTaxa, formularioDaEntidade, lerEntidade, lerNovaEntidade, preencherDoCtg, preencherPatrao } from "../../lib/entidade";
import type { FormularioEntidade } from "../../lib/entidade";
import { LinkDeAcesso } from "../link-acesso";
import { Escolha, Formulario, Marcar, Opcoes, Secao, Texto, usarFormulario } from "../painel/cadastro/formulario";
import { Voltar } from "../painel/voltar";
import { BuscaCtg, SEM_AUTORIZACAO } from "./gestaoctg";

const ESTADOS = UFS.map((uf) => [uf, uf] as const);
const entidadeSalvaSchema = z.object({ entidade: entidadeGravadaSchema });

/** `caminho` é o começo do endereço de cada campo no pedido: na criação, o CTG e o patrão vão juntos. */
function Campos({ valores, mudar, caminho = "" }: { valores: FormularioEntidade; mudar: (parte: Partial<FormularioEntidade>) => void; caminho?: string }) {
  const acompanha = valores.slug === slugDoNome(valores.nome);
  return <>
    <Secao titulo="O CTG">
      <Texto rotulo="Nome do CTG" caminho={`${caminho}nome_entidade`} valor={valores.nome} maxLength={120} placeholder="CTG Querência da Serra" largo autoFocus={caminho !== ""} aoMudar={(nome) => mudar({ nome, ...(acompanha ? { slug: slugDoNome(nome) } : {}) })} />
      <Texto rotulo="Identificador" caminho={`${caminho}slug`} valor={valores.slug} maxLength={80} autoCapitalize="none" dica="Nome curto que separa um CTG do outro. Letras minúsculas, números e traços." aoMudar={(slug) => mudar({ slug: slug.toLowerCase() })} />
      <Texto rotulo="CNPJ (opcional)" caminho={`${caminho}cnpj`} valor={valores.cnpj} maxLength={30} autoCapitalize="characters" dica="Necessário para o CTG receber pagamentos pela internet." aoMudar={(cnpj) => mudar({ cnpj })} />
      <Texto rotulo="Cidade" caminho={`${caminho}cidade`} valor={valores.cidade} maxLength={80} aoMudar={(cidade) => mudar({ cidade })} />
      <Escolha rotulo="Estado" caminho={`${caminho}uf`} valor={valores.uf} opcoes={ESTADOS} curto aoMudar={(uf) => mudar({ uf })} />
      <Texto rotulo="Região tradicionalista (opcional)" caminho={`${caminho}regiao_tradicionalista`} valor={valores.regiao} maxLength={60} placeholder="3ª RT" aoMudar={(regiao) => mudar({ regiao })} />
    </Secao>
    <Secao titulo="Acordo com o CTG" texto="Vale para os rodeios criados daqui em diante. A forma de cobrança e o mínimo ficam gravados em cada rodeio.">
      <Opcoes rotulo="Forma de cobrança" caminho={`${caminho}modelo_cobranca_padrao`} valor={valores.modelo} opcoes={COBRANCAS} aoMudar={(modelo) => mudar({ modelo })} />
      {valores.modelo === "SPLIT_COM_PISO" && <><Texto rotulo="Taxa por inscrição, em %" caminho={`${caminho}taxa_split_padrao_bps`} valor={valores.taxa} numerico="decimal" maxLength={5} curto dica={exemploDaTaxa(valores.taxa) || "De 0 a 30."} aoMudar={(taxa) => mudar({ taxa })} />
        <Texto rotulo="Mínimo por evento, em reais" caminho={`${caminho}piso_minimo_rodeio_centavos`} valor={valores.piso} numerico="decimal" maxLength={12} curto aoMudar={(piso) => mudar({ piso })} /></>}
      <Marcar rotulo="O competidor paga as taxas" caminho={`${caminho}repassar_taxa_competidor`} marcado={valores.repassar} aoMudar={(repassar) => mudar({ repassar })} dica="Marcado, as taxas somam ao preço da inscrição pela internet. Desmarcado, saem do valor que o CTG recebe." />
    </Secao></>;
}

/** `gestaoctg`: esta instalação sabe procurar o CTG no GestãoCTG. Sem ele, ou sem resposta dele, o cadastro é digitado. */
export function NovoCtg({ gestaoctg, aoVoltar, aoCriar }: { gestaoctg: boolean; aoVoltar: () => void; aoCriar: (entidade: EntidadeGravada) => void }) {
  const [origem, setOrigem] = useState<CtgEncontrado | null>(null);
  const [entregar, setEntregar] = useState<{ link: LinkAcesso; nome: string; entidade: EntidadeGravada } | null>(null);
  const { estado, valores, mudar, adotar, salvar } = usarFormulario({ gravado: null, montar: entidadeNova, ler: lerNovaEntidade });
  if (entregar) return <section aria-label="CTG cadastrado"><h2>{entregar.entidade.nome_entidade} cadastrado</h2><p>Agora mande o convite. O patrão cria a própria senha e já entra para montar o primeiro rodeio.</p>
    <LinkDeAcesso link={entregar.link} nome={entregar.nome} aoEntregar={() => aoCriar(entregar.entidade)} /></section>;
  return <section aria-label="Novo CTG"><Voltar titulo="Novo CTG" texto="Voltar aos CTGs" aoVoltar={aoVoltar} />
    {gestaoctg && <section className="bloco" aria-label="Trazer do GestãoCTG"><h3>O CTG já usa o GestãoCTG?</h3>
      {origem ? <p role="status">Dados de <strong>{origem.nome}</strong> preenchidos abaixo. Confira antes de cadastrar: os dois sistemas ficam ligados. <button type="button" className="link" onClick={() => setOrigem(null)}>Não ligar</button></p>
        : <><p>Procure pelo CNPJ ou pelo e-mail do patrão e o cadastro vem preenchido. Se não usa, siga direto para o formulário.</p><BuscaCtg botao="Usar este cadastro" aoEscolher={(ctg) => { setOrigem(ctg); mudar(preencherDoCtg(ctg)); }} /></>}</section>}
    <Formulario rotulo="Cadastro do CTG" estado={estado} botao="Cadastrar e gerar o convite" aoVoltar={aoVoltar} aoSalvar={() => salvar((dados) => ({ caminho: "/api/v1/plataforma/entidades", descricao: "criação do CTG", corpo: { ...dados, ...(origem ? { gestaoctg_id: origem.id } : {}) }, resposta: entidadeCriadaSchema }), ({ entidade, link }) => {
      const nome = valores.patrao_nome.trim(); adotar(null); setEntregar({ link, nome, entidade });
    })}>
      <Campos valores={valores} mudar={mudar} caminho="entidade." />
      <Secao titulo="O patrão" texto="É quem cuida do CTG no sistema: monta os rodeios, cadastra a equipe e acompanha o dinheiro. Ele recebe um link e cria a própria senha.">
        {origem && !origem.autorizado && <p className="campo-largo" role="note">{SEM_AUTORIZACAO} Enquanto isso, digite o nome e o e-mail abaixo.</p>}
        {origem && origem.patroes.length > 1 && <div className="campo-largo acoes-linha" role="group" aria-label="Patrões no GestãoCTG"><span>No GestãoCTG:</span>{origem.patroes.map((patrao) => <button key={`${patrao.nome} ${patrao.email ?? ""}`} type="button" onClick={() => mudar(preencherPatrao(patrao))}>{patrao.nome}</button>)}</div>}
        <Texto rotulo="Nome do patrão" caminho="patrao.nome" valor={valores.patrao_nome} maxLength={120} autoCapitalize="words" aoMudar={(patrao_nome) => mudar({ patrao_nome })} />
        <Texto rotulo="E-mail do patrão" caminho="patrao.email" tipo="email" valor={valores.patrao_email} maxLength={254} dica="É com ele que o patrão entra." aoMudar={(patrao_email) => mudar({ patrao_email })} />
      </Secao></Formulario></section>;
}

export function DadosCtg({ entidade, aoSalvar }: { entidade: EntidadeGravada; aoSalvar: (texto: string) => void }) {
  const { estado, valores, mudar, adotar, salvar } = usarFormulario({ gravado: entidade, montar: formularioDaEntidade, ler: lerEntidade, exigeMotivo: entidadeExigeMotivo, maisNovo: (novo, base) => novo.updated_at > base.updated_at });
  return <Formulario rotulo="Cadastro do CTG" estado={estado} botao="Salvar o cadastro" impedido={!estado.alterado} motivoTexto="Motivo da mudança do acordo ou da identificação" motivoExemplo="Taxa combinada por telefone com o patrão"
    aoSalvar={() => salvar((dados, base) => ({ caminho: `/api/v1/plataforma/entidades/${base.id}/editar`, descricao: "mudança do cadastro", corpo: { entidade: dados, versao_esperada: base.updated_at }, resposta: entidadeSalvaSchema, prefixo: "entidade" }), ({ entidade: salva }) => { adotar(salva); aoSalvar("Cadastro salvo."); })}>
    <Campos valores={valores} mudar={mudar} /></Formulario>;
}

const semCampos = () => ({}), nadaALer = () => ({ dados: {}, erros: {} }), sempre = () => true;
/** Suspender corta a entrada de todos e tira do ar a página dos rodeios. Nada é apagado. */
export function Situacao({ entidade, aoSalvar }: { entidade: EntidadeGravada; aoSalvar: (texto: string) => void }) {
  const [aberta, setAberta] = useState(false), ativo = entidade.ativo === 1;
  const { estado, salvar } = usarFormulario({ gravado: entidade, montar: semCampos, ler: nadaALer, exigeMotivo: sempre, maisNovo: (novo, base) => novo.updated_at > base.updated_at });
  return <section className="bloco" aria-label="Situação do CTG"><h3>{ativo ? "Suspender o CTG" : "CTG suspenso"}</h3>
    <p>{ativo ? "Ninguém do CTG entra mais e a página dos rodeios sai do ar, com a inscrição pela internet. Nada é apagado e dá para voltar atrás." : "Ninguém do CTG entra e a página dos rodeios está fora do ar. Reativar devolve tudo como estava."}</p>
    {aberta ? <Formulario rotulo={ativo ? "Suspender o CTG" : "Reativar o CTG"} estado={estado} botao={ativo ? "Suspender" : "Reativar"} motivoTexto={ativo ? "Motivo da suspensão" : "Motivo da reativação"} motivoExemplo={ativo ? "Contrato encerrado a pedido do CTG" : "Contrato renovado"} aoVoltar={() => setAberta(false)}
      aoSalvar={() => salvar((_dados, base) => ({ caminho: `/api/v1/plataforma/entidades/${base.id}/situacao`, descricao: ativo ? "suspensão do CTG" : "reativação do CTG", corpo: { ativo: ativo ? 0 : 1, versao_esperada: base.updated_at }, resposta: entidadeSalvaSchema }), () => { setAberta(false); aoSalvar(ativo ? "CTG suspenso." : "CTG reativado."); })}>{null}</Formulario>
      : <button type="button" onClick={() => setAberta(true)}>{ativo ? "Suspender o CTG…" : "Reativar o CTG…"}</button>}</section>;
}
