"use client";

import { useEffect, useState } from "react";
import { v7 } from "uuid";
import { COBRANCA_TESTE_CENTAVOS, ligacaoIniciadaSchema, recebimentoSalvoSchema } from "@gestao-campeira/contracts";
import type { ContaRecebimento, Recebimento as Dados } from "@gestao-campeira/contracts";
import { reais } from "../../../lib/balcao-secretaria";
import { ENDERECOS_ASAAS, NOME, PAINEIS, TIPOS, caiuALigacao, contaNova, etapasDaConta, lembretesDaConta, lerAbertura, lerCarteira, lerEmailDoTeste, lerLigacao, podeAbrir, podeTestar, quadroDaConta, quadroDoTeste, testeEncerrado } from "../../../lib/recebimento";
import type { Etapa, FormularioCarteira, FormularioConta, Quadro } from "../../../lib/recebimento";
import { MarcaProvedor, Pix } from "../../pix";
import { usarTerminal } from "../../terminal";
import { Escolha, Formulario, Marcar, Texto, usarFormulario } from "../cadastro/formulario";

const BASE = "/api/v1/entidade/recebimento";
/** O serviço espera o provedor por até quinze segundos em cada pergunta, e a abertura faz mais de uma. */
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
    <p>No <Fora href={PAINEIS.ASAAS}>painel do Asaas</Fora>, abra o menu da conta, no canto de cima, entre em <strong>Integrações</strong> e copie o <strong>Wallet ID</strong>. Não mande chave de API nem senha do Asaas: aqui só precisa desse código.</p>
    <div className="grade"><Texto rotulo="Wallet ID" caminho="carteira" largo maxLength={60} autoCapitalize="none" valor={valores.carteira} aoMudar={(carteira) => mudar({ carteira })} dica="Confira se a conta está no CNPJ do CTG. O dinheiro das inscrições vai para ela." />
      <Senha valor={valores.senha} aoMudar={(senha) => mudar({ senha })} /></div></Formulario>;
}

const semSenha = () => ({ senha: "" });
/** A autorização acontece na página do Mercado Pago. A senha dele nunca passa por aqui. */
function Ligar({ conta, recebe, aoVoltar }: Omit<Partes, "aoSalvar">) {
  const { estado, valores, mudar, adotar, salvar } = usarFormulario({ gravado: conta, montar: semSenha, ler: lerLigacao, exigeMotivo: jaTem }), [destino, setDestino] = useState("");
  const { alterado } = estado, jaLigada = conta?.provedor === "MERCADO_PAGO";
  // Só sai da página depois que o formulário esvaziou, para o navegador não perguntar se quer perder o que digitou.
  useEffect(() => { if (!destino || alterado) return; const saida = setTimeout(() => window.location.assign(destino), 50); return () => clearTimeout(saida); }, [destino, alterado]);
  if (destino) return <p role="status">Abrindo o Mercado Pago… <a href={destino}>Abrir agora</a></p>;
  return <Formulario rotulo="Ligar a conta do Mercado Pago" estado={estado} botao="Continuar no Mercado Pago" aoVoltar={aoVoltar} motivoTexto={jaLigada ? "Motivo para ligar de novo" : "Motivo da troca de conta"} motivoExemplo={jaLigada ? "A autorização estava para vencer" : "O CTG vai receber pelo Mercado Pago"}
    aoSalvar={() => salvar((corpo) => ({ caminho: `${BASE}/mercado-pago/ligar`, descricao: "ligação com o Mercado Pago", corpo, resposta: ligacaoIniciadaSchema }), ({ url }) => { adotar(conta); setDestino(url); })}>
    {recebe && !jaLigada && <AvisoTroca ate="a conta nova passar na cobrança de teste" />}
    <ol><li>Você entra na página do Mercado Pago, <strong>com a conta do CTG</strong>, e autoriza este sistema a cobrar por ela.</li><li>O Mercado Pago traz você de volta para cá.</li><li>Você entra aqui outra vez e a conta fica ligada.</li></ol>
    <p>A senha do Mercado Pago fica só com você. Dá para retirar a autorização quando quiser, no painel dele.</p>
    <div className="grade"><Senha valor={valores.senha} aoMudar={(senha) => mudar({ senha })} /></div></Formulario>;
}

const semEmail = () => ({ email: "" });
function PedirTeste({ botao, aoMudar }: { botao: string; aoMudar: () => void }) {
  const { estado, valores, mudar, adotar, salvar } = usarFormulario({ gravado: null, montar: semEmail, ler: lerEmailDoTeste });
  return <Formulario rotulo="Pedir a cobrança de teste" estado={estado} botao={botao} aoSalvar={() => salvar((corpo) => ({ caminho: `${BASE}/teste`, descricao: "cobrança de teste", corpo, resposta: recebimentoSalvoSchema, limiteMs: ESPERA_MS }), () => { adotar(null); aoMudar(); })}>
    <div className="grade"><Texto rotulo="E-mail de quem vai pagar o teste" caminho="email" tipo="email" autoCapitalize="none" autoComplete="email" maxLength={254} valor={valores.email} aoMudar={(email) => mudar({ email })} dica="O Mercado Pago exige. Não pode ser o e-mail da conta do CTG, porque ninguém paga a si mesmo." /></div></Formulario>;
}

function Teste({ dados: { teste, conta }, aoMudar }: { dados: Dados; aoMudar: () => void }) {
  const { enviar, ocupado, conectado } = usarTerminal(), [recusa, setRecusa] = useState("");
  if (!conta || (!teste && !podeTestar(conta))) return null;
  const pagar = teste?.status === "ABERTA" && teste.pix_copia_e_cola, botao = teste ? "Gerar outra cobrança de teste" : "Gerar cobrança de teste";
  function gerar() {
    setRecusa("");
    enviar({ caminho: `${BASE}/teste`, descricao: "cobrança de teste", corpo: { client_mutation_id: v7() }, resposta: recebimentoSalvoSchema, limiteMs: ESPERA_MS }, (resposta) => { if (resposta.tipo === "RECUSADO") setRecusa(resposta.mensagem); aoMudar(); });
  }
  return <section aria-label="Cobrança de teste"><h4>Cobrança de teste</h4>
    {teste ? <QuadroSituacao quadro={quadroDoTeste(teste, conta.provedor)} /> : <p>É um Pix de verdade, de {reais(COBRANCA_TESTE_CENTAVOS)}, pelo mesmo caminho da inscrição. Você paga, a parte do CTG cai na conta dele e esta tela avisa.</p>}
    {pagar && <Pix codigo={pagar} />}
    {recusa && <p className="alerta" role="alert">{recusa}</p>}
    {testeEncerrado(teste) && podeTestar(conta) && (conta.provedor === "MERCADO_PAGO" ? <PedirTeste botao={botao} aoMudar={aoMudar} /> : <div className="botoes"><button type="button" className={teste?.repasse === "FEITO" ? undefined : "principal"} disabled={ocupado || !conectado} onClick={gerar}>{ocupado ? "Gerando…" : botao}</button></div>)}</section>;
}

export const Etapas = ({ etapas }: { etapas: readonly Etapa[] }) => etapas.length > 0 && <ul className="etapas" aria-label="O que o Asaas analisa">{etapas.map(({ nome, situacao, tom }) => <li key={nome}>{nome} <span className={tom === "CERTO" ? "etiqueta etiqueta-ok" : "etiqueta"}>{situacao}</span></li>)}</ul>;
function Situacao({ conta, recebe }: { conta: ContaRecebimento; recebe: boolean }) {
  return <><QuadroSituacao quadro={quadroDaConta(conta, recebe)} />
    {lembretesDaConta(conta).map((texto) => <p key={texto} className="aviso-comissao">{texto}</p>)}
    <Etapas etapas={etapasDaConta(conta)} />
    <p><Fora href={PAINEIS[conta.provedor]}>{`Abrir o painel do ${NOME[conta.provedor]}`}</Fora></p></>;
}

type Tela = "" | "ABRIR" | "INFORMAR" | "LIGAR";
/** Para onde vai o dinheiro das inscrições pagas pela internet. Só o patrão mexe, e com a senha. */
export function Recebimento({ dados, aoMudar, aoAvisar }: { dados: Dados; aoMudar: () => void; aoAvisar: (texto: string) => void }) {
  const { ocupado } = usarTerminal(), [escolhida, setTela] = useState<Tela>(""), { modo, conta, recebe, tem_cnpj: temCnpj, provedores } = dados;
  const pronta = conta?.pedido === "PRONTA" ? conta : null, abrindo = conta?.pedido === "CRIANDO", asaas = provedores.includes("ASAAS"), mercadoPago = provedores.includes("MERCADO_PAGO"), duas = asaas && mercadoPago;
  // A conta pode ter ficado pronta enquanto o formulário estava aberto.
  const tela = escolhida === "ABRIR" && !podeAbrir(conta) ? "" : escolhida;
  const partes = { conta, recebe, aoVoltar: () => setTela(""), aoSalvar: (texto: string) => { setTela(""); aoMudar(); aoAvisar(texto); } };
  if (modo !== "CONTA") return <section className="bloco" aria-label="Recebimento"><h3>Recebimento</h3>
    <p>{modo === "DESLIGADO" ? "Este sistema está sem cobrança pela internet. As inscrições são pagas na secretaria." : "Este sistema está em demonstração: a inscrição pela internet gera uma cobrança sem valor, e não precisa de conta."}</p></section>;
  const semUso = pronta !== null && !provedores.includes(pronta.provedor), parada = pronta !== null && (pronta.situacao === "ENCERRADA" || semUso), religar = pronta?.provedor === "MERCADO_PAGO", caiu = pronta !== null && caiuALigacao(pronta);
  const nomes = duas ? "no Mercado Pago ou no Asaas, as empresas que processam os pagamentos" : `no ${mercadoPago ? "Mercado Pago" : "Asaas"}, a empresa que processa os pagamentos`;
  return <section className="bloco recebimento" aria-label="Recebimento"><h3>Recebimento</h3>
    {pronta ? <>{semUso ? <p className="alerta" role="alert">Este sistema não cobra mais pelo {NOME[pronta.provedor]}. A inscrição pela internet está parada até o CTG ligar outra conta.</p> : <Situacao conta={pronta} recebe={recebe} />}</> : <><p>Para cobrar a inscrição pela internet, o CTG precisa de uma conta {nomes}. O dinheiro vai direto para essa conta, sem passar pela nossa.</p>
      {duas && <ul className="escolha-provedor"><li><strong>Mercado Pago:</strong> o CTG usa a conta que já tem e liga na hora. No cartão parcelado, o laçador paga os juros e o CTG recebe tudo de uma vez.</li><li><strong>Asaas:</strong> a conta é aberta por aqui, com documentos e alguns dias de análise. No cartão parcelado, o dinheiro cai uma parcela por mês.</li></ul>}
      {abrindo ? <p role="status">Abrindo a conta no Asaas…</p> : conta && <p className="alerta">O pedido de abertura não terminou. Confira os dados e mande de novo. Se o Asaas já tiver aberto a conta, ela é aproveitada.</p>}
      {!temCnpj && <p className="aviso-comissao">O cadastro do CTG está sem CNPJ. Peça à administração do sistema para completar antes de {asaas ? "abrir" : "testar"} a conta.</p>}</>}
    {tela === "ABRIR" ? <Abrir {...partes} /> : tela === "INFORMAR" ? <Informar {...partes} /> : tela === "LIGAR" ? <Ligar {...partes} /> : <>
      {pronta && !semUso && <Teste dados={dados} aoMudar={aoMudar} />}
      <div className="botoes">
        {mercadoPago && <button type="button" className={!pronta || caiu || parada ? "principal" : "link"} disabled={ocupado || abrindo} onClick={() => setTela("LIGAR")}>{caiu ? "Ligar a conta de novo" : religar ? "Ligar de novo ou trocar a conta do Mercado Pago…" : pronta ? "Receber pelo Mercado Pago…" : "Ligar a conta do Mercado Pago"}</button>}
        {asaas && podeAbrir(conta) && <button type="button" className={duas ? pronta ? "link" : undefined : pronta && !parada ? "link" : "principal"} disabled={ocupado || !temCnpj || abrindo} onClick={() => setTela("ABRIR")}>{pronta ? duas ? "Abrir uma conta nova no Asaas…" : "Abrir uma conta nova…" : conta ? "Tentar abrir de novo" : duas ? "Abrir uma conta no Asaas" : "Abrir a conta do CTG"}</button>}
        {asaas && <button type="button" className={pronta ? "link" : undefined} disabled={ocupado || abrindo} onClick={() => setTela("INFORMAR")}>{pronta ? duas ? "Usar outra conta do Asaas…" : "Trocar por outra conta…" : "O CTG já tem conta no Asaas"}</button>}</div></>}
    {(pronta ? [pronta.provedor] : provedores).map((provedor) => <MarcaProvedor key={provedor} provedor={provedor} />)}</section>;
}
