"use client";

import { useState } from "react";
import { z } from "zod";
import { configuracaoRodeioSchema, MAXIMO_PARCELAS, rodeioConfiguradoSchema, UFS } from "@gestao-campeira/contracts";
import type { RodeioConfigurado } from "@gestao-campeira/contracts";
import { origemDoPortal } from "../../../lib/api";
import { lerDataDigitada, mostrarData, reais } from "../../../lib/balcao-secretaria";
import { diaPorExtenso, formularioDoRodeio, lerRodeio, rodeioExigeMotivo, rodeioNovo, slugDoNome, ultimoDiaDoCartao } from "../../../lib/cadastro";
import type { FormularioRodeio } from "../../../lib/cadastro";
import { usarTerminal } from "../../terminal";
import { Voltar } from "../voltar";
import { EstadoLeitura, usarCadastro, usarLeitura } from "./contexto";
import { Escolha, Formulario, Marcar, Secao, Texto, usarFormulario } from "./formulario";

const rodeioSalvoSchema = z.object({ rodeio: rodeioConfiguradoSchema });
const ESTADOS = UFS.map((uf) => [uf, uf] as const);
const PARCELAS = Array.from({ length: MAXIMO_PARCELAS }, (_, indice) => [String(indice + 1), indice ? `Em até ${indice + 1} vezes` : "Não parcelar"] as const);
const COBRANCA: Record<RodeioConfigurado["modelo_cobranca"], string> = { SPLIT_COM_PISO: "taxa por inscrição, com mínimo por evento", PACOTE_EVENTO: "pacote por evento", CORTESIA: "cortesia" };

function Campos({ valores, mudar, enderecoTravado }: { valores: FormularioRodeio; mudar: (parte: Partial<FormularioRodeio>) => void; enderecoTravado: boolean }) {
  const { data_inicio: inicio, data_fim: fim, corte, cartao } = valores, ultimo = ultimoDiaDoCartao(inicio, corte);
  // O endereço acompanha o nome até a pessoa escolher outro.
  const acompanha = !enderecoTravado && valores.slug === slugDoNome(valores.nome);
  return <>
    <Secao titulo="O rodeio">
      <Texto rotulo="Nome do rodeio" caminho="nome" valor={valores.nome} maxLength={120} placeholder="12º Rodeio Crioulo da Querência" largo aoMudar={(nome) => mudar({ nome, ...(acompanha ? { slug: slugDoNome(nome) } : {}) })} />
      <Texto rotulo="Endereço na internet" caminho="slug" valor={valores.slug} maxLength={80} largo autoCapitalize="none" readOnly={enderecoTravado} aoMudar={(slug) => mudar({ slug: slug.toLowerCase() })}
        dica={enderecoTravado ? <>As inscrições já abriram e o endereço foi divulgado: ele não muda mais. <strong>{origemDoPortal()}/r/{valores.slug}</strong></> : <>O público abre <strong>{origemDoPortal()}/r/{valores.slug || "…"}</strong>. Depois de abrir as inscrições, não muda mais.</>} />
      <Texto rotulo="Parque" caminho="local_parque" valor={valores.local_parque} maxLength={120} aoMudar={(local_parque) => mudar({ local_parque })} />
      <Texto rotulo="Cidade" caminho="cidade" valor={valores.cidade} maxLength={80} aoMudar={(cidade) => mudar({ cidade })} />
      <Escolha rotulo="Estado" caminho="uf" valor={valores.uf} opcoes={ESTADOS} curto aoMudar={(uf) => mudar({ uf })} />
    </Secao>
    <Secao titulo="Datas" texto="A idade de cada competidor é contada no primeiro dia do rodeio.">
      <Texto rotulo="Primeiro dia" caminho="data_inicio" valor={mostrarData(inicio)} numerico="numeric" maxLength={10} placeholder="dia/mês/ano" dica={diaPorExtenso(inicio)} aoMudar={(texto) => mudar({ data_inicio: lerDataDigitada(texto) })} />
      <Texto rotulo="Último dia" caminho="data_fim" valor={mostrarData(fim)} numerico="numeric" maxLength={10} placeholder="dia/mês/ano" dica={diaPorExtenso(fim)} aoMudar={(texto) => mudar({ data_fim: lerDataDigitada(texto) })} />
    </Secao>
    <Secao titulo="Pagamento pela internet" texto="O Pix fica sempre disponível enquanto a inscrição pela internet estiver aberta.">
      <Marcar rotulo="Aceitar cartão de crédito" caminho="aceitar_cartao_online" marcado={cartao} aoMudar={(marcado) => mudar({ cartao: marcado })} dica="O cartão pode ser contestado depois da prova. Por isso fecha alguns dias antes." />
      {cartao && <Texto rotulo="Dias antes do início em que o cartão fecha" caminho="cartao_cutoff_dias_antes" valor={corte} numerico="numeric" maxLength={2} curto aoMudar={(novo) => mudar({ corte: novo })} dica={ultimo ? <>Último dia para pagar com cartão: <strong>{ultimo}</strong>.</> : "No mínimo 5 dias."} />}
      {cartao && <Escolha rotulo="Parcelar no cartão" caminho="cartao_parcelas_max" valor={valores.cartao_parcelas} opcoes={PARCELAS} aoMudar={(cartao_parcelas) => mudar({ cartao_parcelas })} />}
      {cartao && valores.cartao_parcelas !== "1" && <p className="lembrete campo-largo">Com conta no Asaas, o dinheiro do parcelado cai aos poucos: uma parcela a cada 32 dias, a primeira cerca de 32 dias depois da compra. Boa parte entra depois do rodeio, então não conte com esse valor para pagar os prêmios. Com conta no Mercado Pago, o laçador paga os juros do parcelamento e o CTG recebe tudo de uma vez, no prazo escolhido na conta dele. O fechamento mostra separado o que ainda vai cair.</p>}
      <Marcar rotulo="Dividir o Pix entre os integrantes da equipe" caminho="pix_dividido" marcado={valores.pix_dividido} aoMudar={(pix_dividido) => mudar({ pix_dividido })} dica="Cada integrante paga a parte dele com um código próprio. A equipe só entra no sorteio quando todos pagarem." />
      <Escolha rotulo="Parcelar no Pix, uma parcela por mês" caminho="pix_parcelas_max" valor={valores.pix_parcelas} opcoes={PARCELAS} aoMudar={(pix_parcelas) => mudar({ pix_parcelas })} />
      {(valores.pix_dividido || valores.pix_parcelas !== "1") && <p className="lembrete campo-largo">Cada código Pix paga uma taxa do provedor. No Pix em parcelas, só aparecem as opções que terminam antes do rodeio. Se faltar alguma parte no dia, a secretaria recebe a diferença no caixa ou marca para devolver.</p>}
    </Secao>
    <Secao titulo="Telão e transmissão">
      <Texto rotulo="Troca de patrocinador, em segundos" caminho="midia.intervaloRotacaoSegundos" valor={valores.rotacao} numerico="numeric" maxLength={3} curto aoMudar={(rotacao) => mudar({ rotacao })} dica="Patrocinador com mais peso aparece mais vezes, não por mais tempo." />
      <Texto rotulo="Espera antes de a armada ir ao ar, em segundos" caminho="midia.broadcastDelayMs" valor={valores.conferencia} numerico="decimal" maxLength={4} curto aoMudar={(conferencia) => mudar({ conferencia })} dica="É o tempo que o jurado tem para desfazer um toque errado sem que ele apareça na transmissão." />
      <Marcar rotulo="Mostrar patrocinadores na transmissão" caminho="midia.mostrarPatrocinadoresOverlay" marcado={valores.patrocinadores_transmissao} aoMudar={(patrocinadores_transmissao) => mudar({ patrocinadores_transmissao })} />
    </Secao></>;
}

export function NovoRodeio({ aoVoltar }: { aoVoltar: () => void }) {
  const { concluir, avisar } = usarCadastro(), { estado, valores, mudar, salvar } = usarFormulario({ gravado: null, montar: rodeioNovo, ler: lerRodeio });
  return <section aria-label="Novo rodeio"><Voltar titulo="Novo rodeio" texto="Voltar aos rodeios" aoVoltar={aoVoltar} />
    <p>O rodeio nasce como rascunho: ninguém de fora vê até você abrir as inscrições.</p>
    <Formulario rotulo="Dados do rodeio novo" estado={estado} botao="Criar o rodeio" aoVoltar={aoVoltar} aoSalvar={() => salvar((rodeio) => ({ caminho: "/api/v1/rodeios", descricao: "criação do rodeio", corpo: { rodeio }, resposta: rodeioSalvoSchema, prefixo: "rodeio" }), ({ rodeio }) => {
      concluir({ area: "preparacao", rodeio: rodeio.id }); avisar(`${rodeio.nome} criado. Agora faltam as canchas, as provas e a equipe.`);
    })}><Campos valores={valores} mudar={mudar} enderecoTravado={false} /></Formulario></section>;
}

function Edicao({ rodeio: gravado, inscricoes, aoMudar }: { rodeio: RodeioConfigurado; inscricoes: number; aoMudar: () => void }) {
  const { rodeio } = usarTerminal(), { aberto, avisar } = usarCadastro();
  const { estado, valores, mudar, adotar, salvar } = usarFormulario({ gravado, montar: formularioDoRodeio, ler: lerRodeio, exigeMotivo: rodeioExigeMotivo, maisNovo: (novo, base) => novo.updated_at > base.updated_at });
  return <Formulario rotulo="Dados do rodeio" estado={estado} editavel={aberto} botao="Salvar os dados" motivoTexto="Motivo da mudança de data, lugar ou cartão" motivoExemplo="Parque pediu para adiar uma semana" impedido={!estado.alterado}
    antesDosBotoes={!estado.alterado && <p className="dica">Nada mudou desde a última gravação.</p>}
    aoSalvar={() => salvar((dados, base) => ({ caminho: `/api/v1/rodeios/${rodeio}/configuracao`, descricao: "mudança dos dados do rodeio", corpo: { rodeio: dados, versao_esperada: base.updated_at }, resposta: rodeioSalvoSchema, prefixo: "rodeio" }), ({ rodeio: salvo }) => { adotar(salvo); aoMudar(); avisar("Dados do rodeio salvos."); })}>
    {inscricoes > 0 && aberto && <p className="aviso-comissao">{inscricoes === 1 ? "Já há 1 equipe inscrita" : `Já há ${inscricoes} equipes inscritas`}. Mudar a data muda a idade contada para as categorias, e quem já se programou precisa ser avisado por você.</p>}
    <Campos valores={valores} mudar={mudar} enderecoTravado={gravado.status !== "RASCUNHO"} /></Formulario>;
}

export function DadosRodeio() {
  const consulta = usarLeitura("configuracao", configuracaoRodeioSchema), { dados, atualizar } = consulta;
  return <section aria-label="Dados do rodeio"><h2>Dados do rodeio</h2><EstadoLeitura consultas={[consulta]}>{dados && <>
    <Edicao rodeio={dados.rodeio} inscricoes={dados.inscricoes} aoMudar={atualizar} />
    <Contrato rodeio={dados.rodeio} /></>}</EstadoLeitura></section>;
}
/** Vem do contrato com a plataforma e do regulamento de base. Ninguém muda por aqui. */
function Contrato({ rodeio: { regulamento_base, modelo_cobranca, piso_minimo_centavos } }: { rodeio: RodeioConfigurado }) {
  const [aberto, setAberto] = useState(false);
  return <details open={aberto} onToggle={(evento) => setAberto(evento.currentTarget.open)}><summary>Regulamento de base e contrato com a plataforma</summary>
    <p>Regulamento de base: {regulamento_base}.</p><p>Cobrança da plataforma: {COBRANCA[modelo_cobranca]}{modelo_cobranca === "SPLIT_COM_PISO" && ` de ${reais(piso_minimo_centavos)}`}.</p><p className="dica">Estes dois só mudam com a administração do sistema.</p></details>;
}
