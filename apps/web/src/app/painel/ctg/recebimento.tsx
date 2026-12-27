"use client";

import { useState } from "react";
import { v7 } from "uuid";
import { COBRANCA_TESTE_CENTAVOS, recebimentoSalvoSchema } from "@gestao-campeira/contracts";
import type { ContaRecebimento, Recebimento as Dados } from "@gestao-campeira/contracts";
import { reais } from "../../../lib/balcao-secretaria";
import { ENDERECOS_ASAAS, TIPOS, contaNova, etapasDaConta, lembretesDaConta, lerAbertura, lerCarteira, podeAbrir, podeTestar, quadroDaConta, quadroDoTeste, testeEncerrado } from "../../../lib/recebimento";
import type { Etapa, FormularioCarteira, FormularioConta, Quadro } from "../../../lib/recebimento";
import { MarcaAsaas, Pix } from "../../pix";
import { usarTerminal } from "../../terminal";
import { Escolha, Formulario, Marcar, Texto, usarFormulario } from "../cadastro/formulario";

const BASE = "/api/v1/entidade/recebimento";
/** O serviço espera o Asaas por até quinze segundos em cada pergunta, e a abertura faz mais de uma. */
const ESPERA_MS = 45_000;
const Fora = ({ href, children }: { href: string; children: string }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
const QuadroSituacao = ({ quadro: { titulo, texto, tom } }: { quadro: Quadro }) => <div className={`situacao-conta situacao-conta-${tom.toLowerCase()}`} role="status"><h4>{titulo}</h4><p>{texto}</p></div>;

type Partes = { conta: ContaRecebimento | null; recebe: boolean; aoVoltar: () => void; aoSalvar: (texto: string) => void };
const jaTem = (conta: ContaRecebimento | null) => conta?.pedido === "PRONTA";
const AvisoTroca = ({ ate }: { ate: string }) => <p className="aviso-comissao">Hoje o CTG já recebe pela internet. Ao trocar, a inscrição pela internet para de cobrar até {ate}.</p>;
const Senha = ({ valor, aoMudar }: { valor: string; aoMudar: (senha: string) => void }) => <Texto rotulo="Sua senha deste sistema" caminho="senha" tipo="password" autoComplete="current-password" valor={valor} aoMudar={aoMudar} dica="A mesma de entrar aqui. Pedimos de novo porque é para onde vai o dinheiro." />;

function Abrir({ conta, recebe, aoVoltar, aoSalvar }: Partes) {
  const { estado, valores: v, mudar, salvar } = usarFormulario({ gravado: conta, montar: contaNova, ler: lerAbertura, exigeMotivo: jaTem });
  const texto = (campo: Exclude<keyof FormularioConta, "tipo" | "aceite">) => ({ valor: v[campo], aoMudar: (valor: string) => mudar({ [campo]: valor }) });
  return <Formulario rotulo="Abrir a conta do CTG" estado={estado} botao="Abrir a conta no Asaas" aoVoltar={aoVoltar} motivoTexto="Motivo da troca de conta" motivoExemplo="A conta antiga era de outro CNPJ"
    aoSalvar={() => salvar((corpo) => ({ caminho: `${BASE}/abrir`, descricao: "abertura da conta", corpo, resposta: recebimentoSalvoSchema, limiteMs: ESPERA_MS }), () => aoSalvar("Pedido de abertura entregue ao Asaas."))}>
    {recebe && <AvisoTroca ate="o Asaas aprovar a conta nova" />}
    <p>A conta fica no nome e no CNPJ do CTG. Estes dados vão para o Asaas e não ficam guardados aqui, só o e-mail.</p>
    <div className="grade">
      <Escolha rotulo="Tipo da entidade" caminho="conta.tipo_empresa" valor={v.tipo} opcoes={TIPOS} aoMudar={(tipo) => mudar({ tipo })} dica="Como está no cartão do CNPJ." />
      <Texto rotulo="E-mail do CTG para a conta" caminho="conta.email" tipo="email" autoCapitalize="none" maxLength={254} dica="O Asaas manda para ele a criação da senha e o pedido de documentos." {...texto("email")} />
      <Texto rotulo="Celular com DDD" caminho="conta.celular" numerico="numeric" maxLength={20} placeholder="55 99999-9999" {...texto("celular")} />
      <Texto rotulo="Quanto o CTG arrecada por mês" caminho="conta.faturamento_mensal_centavos" numerico="decimal" maxLength={20} placeholder="5.000,00" dica="Uma média, em reais. O Asaas pede para todo cliente." {...texto("faturamento")} />
      <Texto rotulo="CEP da sede" caminho="conta.cep" numerico="numeric" maxLength={10} curto {...texto("cep")} />
      <Texto rotulo="Rua ou estrada" caminho="conta.endereco" maxLength={120} {...texto("endereco")} />
      <Texto rotulo="Número" caminho="conta.numero" maxLength={20} curto dica="Sem número? Escreva S/N." {...texto("numero")} />
      <Texto rotulo="Complemento (opcional)" caminho="conta.complemento" maxLength={80} {...texto("complemento")} />
      <Texto rotulo="Bairro ou localidade" caminho="conta.bairro" maxLength={80} {...texto("bairro")} />
      <Senha valor={v.senha} aoMudar={(senha) => mudar({ senha })} />
      <Marcar rotulo="Autorizo enviar estes dados ao Asaas e abrir a conta em nome do CTG" caminho="aceite" marcado={v.aceite} aoMudar={(aceite) => mudar({ aceite })}
        dica={<>Leia antes os <Fora href={ENDERECOS_ASAAS.termos}>termos de uso do Asaas</Fora> e a <Fora href={ENDERECOS_ASAAS.privacidade}>política de privacidade dele</Fora>.</>} /></div></Formulario>;
}

const carteiraVazia = (): FormularioCarteira => ({ carteira: "", senha: "" });
function Informar({ conta, recebe, aoVoltar, aoSalvar }: Partes) {
  const { estado, valores, mudar, salvar } = usarFormulario({ gravado: conta, montar: carteiraVazia, ler: lerCarteira, exigeMotivo: jaTem });
  return <Formulario rotulo="Informar a conta do CTG" estado={estado} botao="Usar esta conta" aoVoltar={aoVoltar} motivoTexto="Motivo da troca de conta" motivoExemplo="O CTG mudou de conta no Asaas"
    aoSalvar={() => salvar((corpo) => ({ caminho: `${BASE}/informar`, descricao: "conta do CTG", corpo, resposta: recebimentoSalvoSchema }), () => aoSalvar("Conta informada. Agora faça a cobrança de teste."))}>
    {recebe && <AvisoTroca ate="a conta nova passar na cobrança de teste" />}
    <p>No <Fora href={ENDERECOS_ASAAS.painel}>painel do Asaas</Fora>, abra o menu da conta, no canto de cima, entre em <strong>Integrações</strong> e copie o <strong>Wallet ID</strong>. Não mande chave de API nem senha do Asaas: aqui só precisa desse código.</p>
    <div className="grade"><Texto rotulo="Wallet ID" caminho="carteira" largo maxLength={60} autoCapitalize="none" valor={valores.carteira} aoMudar={(carteira) => mudar({ carteira })} dica="Confira se a conta está no CNPJ do CTG. O dinheiro das inscrições vai para ela." />
      <Senha valor={valores.senha} aoMudar={(senha) => mudar({ senha })} /></div></Formulario>;
}

function Teste({ dados: { teste, conta }, aoMudar }: { dados: Dados; aoMudar: () => void }) {
  const { enviar, ocupado, conectado } = usarTerminal(), [recusa, setRecusa] = useState("");
  if (!conta || (!teste && !podeTestar(conta))) return null;
  const pagar = teste?.status === "ABERTA" && teste.pix_copia_e_cola;
  function gerar() {
    setRecusa("");
    enviar({ caminho: `${BASE}/teste`, descricao: "cobrança de teste", corpo: { client_mutation_id: v7() }, resposta: recebimentoSalvoSchema, limiteMs: ESPERA_MS }, (resposta) => { if (resposta.tipo === "RECUSADO") setRecusa(resposta.mensagem); aoMudar(); });
  }
  return <section aria-label="Cobrança de teste"><h4>Cobrança de teste</h4>
    {teste ? <QuadroSituacao quadro={quadroDoTeste(teste)} /> : <p>É um Pix de verdade, de {reais(COBRANCA_TESTE_CENTAVOS)}, pelo mesmo caminho da inscrição. Você paga, a parte do CTG cai na conta dele e esta tela avisa.</p>}
    {pagar && <Pix codigo={pagar} />}
    {recusa && <p className="alerta" role="alert">{recusa}</p>}
    {testeEncerrado(teste) && podeTestar(conta) && <div className="botoes"><button type="button" className={teste?.repasse === "FEITO" ? undefined : "principal"} disabled={ocupado || !conectado} onClick={gerar}>{ocupado ? "Gerando…" : teste ? "Gerar outra cobrança de teste" : "Gerar cobrança de teste"}</button></div>}</section>;
}

export const Etapas = ({ etapas }: { etapas: readonly Etapa[] }) => etapas.length > 0 && <ul className="etapas" aria-label="O que o Asaas analisa">{etapas.map(({ nome, situacao, tom }) => <li key={nome}>{nome} <span className={tom === "CERTO" ? "etiqueta etiqueta-ok" : "etiqueta"}>{situacao}</span></li>)}</ul>;
function Situacao({ conta, recebe }: { conta: ContaRecebimento; recebe: boolean }) {
  return <><QuadroSituacao quadro={quadroDaConta(conta, recebe)} />
    {lembretesDaConta(conta).map((texto) => <p key={texto} className="aviso-comissao">{texto}</p>)}
    <Etapas etapas={etapasDaConta(conta)} />
    <p><Fora href={ENDERECOS_ASAAS.painel}>Abrir o painel do Asaas</Fora></p></>;
}

type Tela = "" | "ABRIR" | "INFORMAR";
/** Para onde vai o dinheiro das inscrições pagas pela internet. Só o patrão mexe, e com a senha. */
export function Recebimento({ dados, aoMudar, aoAvisar }: { dados: Dados; aoMudar: () => void; aoAvisar: (texto: string) => void }) {
  const { ocupado } = usarTerminal(), [escolhida, setTela] = useState<Tela>(""), { modo, conta, recebe, tem_cnpj: temCnpj } = dados;
  const pronta = conta?.pedido === "PRONTA" ? conta : null, abrindo = conta?.pedido === "CRIANDO";
  // A conta pode ter ficado pronta enquanto o formulário estava aberto.
  const tela = escolhida === "ABRIR" && !podeAbrir(conta) ? "" : escolhida;
  const partes = { conta, recebe, aoVoltar: () => setTela(""), aoSalvar: (texto: string) => { setTela(""); aoMudar(); aoAvisar(texto); } };
  if (modo !== "CONTA") return <section className="bloco" aria-label="Recebimento"><h3>Recebimento</h3>
    <p>{modo === "DESLIGADO" ? "Este sistema está sem cobrança pela internet. As inscrições são pagas na secretaria." : "Este sistema está em demonstração: a inscrição pela internet gera uma cobrança sem valor, e não precisa de conta."}</p></section>;
  return <section className="bloco recebimento" aria-label="Recebimento"><h3>Recebimento</h3>
    {pronta ? <Situacao conta={pronta} recebe={recebe} /> : <><p>Para cobrar a inscrição pela internet, o CTG precisa de uma conta no Asaas, a empresa que processa os pagamentos. O dinheiro vai direto para essa conta, sem passar pela nossa.</p>
      {abrindo ? <p role="status">Abrindo a conta no Asaas…</p> : conta && <p className="alerta">O pedido de abertura não terminou. Confira os dados e mande de novo. Se o Asaas já tiver aberto a conta, ela é aproveitada.</p>}
      {!temCnpj && <p className="aviso-comissao">O cadastro do CTG está sem CNPJ. Peça à administração do sistema para completar antes de abrir a conta.</p>}</>}
    {tela === "ABRIR" ? <Abrir {...partes} /> : tela === "INFORMAR" ? <Informar {...partes} /> : <>
      {pronta && <Teste dados={dados} aoMudar={aoMudar} />}
      <div className="botoes">{podeAbrir(conta) && <button type="button" className={pronta && pronta.situacao !== "ENCERRADA" ? "link" : "principal"} disabled={ocupado || !temCnpj || abrindo} onClick={() => setTela("ABRIR")}>{pronta ? "Abrir uma conta nova…" : conta ? "Tentar abrir de novo" : "Abrir a conta do CTG"}</button>}
        <button type="button" className={pronta ? "link" : undefined} disabled={ocupado || abrindo} onClick={() => setTela("INFORMAR")}>{pronta ? "Trocar por outra conta…" : "O CTG já tem conta no Asaas"}</button></div></>}
    <MarcaAsaas /></section>;
}
