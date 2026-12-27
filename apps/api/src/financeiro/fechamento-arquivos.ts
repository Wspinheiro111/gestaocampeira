import type { FechamentoFinanceiro } from "@gestao-campeira/contracts";
import { emReais, escreverCsv } from "../documentos/csv.js";
import type { Celula } from "../documentos/csv.js";
import { criarFolha } from "../documentos/pdf.js";
import type { LancamentoDoRodeio } from "./fechamento.js";

const NOMES: Readonly<Record<string, string>> = {
  INSCRICAO: "Inscrição", RECOMPRA: "Recompra", PREMIO_PAGO: "Prêmio pago", PATROCINIO: "Patrocínio", ESTORNO: "Estorno", CREDITO_CHUVA: "Crédito de chuva gerado",
  ONLINE: "Online", SECRETARIA: "Secretaria", PIX: "Pix", CARTAO_CREDITO: "Cartão de crédito", CARTAO_DEBITO: "Cartão de débito", DINHEIRO: "Dinheiro", CREDITO: "Crédito de chuva",
  PENDENTE: "Não pago", PAGO: "Pago", PARCIAL: "Pago em parte", CANCELADO: "Cancelado", ESTORNADO: "Pago e depois estornado", CONVERTIDO_CREDITO: "Convertido em crédito",
  SPLIT_COM_PISO: "Split com piso", PACOTE_EVENTO: "Pacote por evento", CORTESIA: "Cortesia",
};
const rotulo = (valor: string) => NOMES[valor] ?? valor;
const SITUACAO = {
  PARCIAL: "PARCIAL: os valores ainda podem mudar.", CONFERIR: "CONFERIR: o rodeio acabou, mas há pendências listadas no fim.", FECHADO: "FECHADO: o rodeio acabou e nada ficou pendente.",
} as const;
const relogio = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "medium" });
const horaLocal = (utc: string) => relogio.format(new Date(utc)).replace(",", "");
const dia = (civil: string) => civil.split("-").reverse().join("/");
/** Com ponto de milhar, para leitura no papel. A planilha recebe `emReais`. */
const reais = (centavos: number) => `${centavos < 0 ? "-" : ""}R$ ${emReais(Math.abs(centavos)).replace(/\B(?=(\d{3})+,)/gu, ".")}`;

/** Um lançamento por linha. A soma da última coluna é o saldo realizado do fechamento. */
export function gerarCsvFechamento(lancamentos: readonly LancamentoDoRodeio[]): Uint8Array {
  const linhas: Celula[][] = [["Data e hora (Brasília)", "Lançamento", "Origem", "Forma de pagamento", "Situação", "Inscrição", "Modalidade", "Valor cobrado", "Taxa do provedor", "Taxa da plataforma", "Valor da entidade", "Efeito no saldo", "Identificador"]];
  for (const item of lancamentos) {
    if (item.status !== "PAGO" && item.status !== "ESTORNADO") continue;
    linhas.push([horaLocal(item.criado_em), rotulo(item.tipo), rotulo(item.origem), rotulo(item.metodo), rotulo(item.status), item.inscricao, item.modalidade,
      { centavos: item.valor_bruto_centavos }, { centavos: item.taxa_gateway_centavos }, { centavos: item.taxa_plataforma_centavos }, { centavos: item.valor_liquido_ctg_centavos }, { centavos: item.efeito_centavos }, item.id]);
  }
  return escreverCsv(linhas);
}

export async function gerarPdfFechamento(dados: FechamentoFinanceiro): Promise<Uint8Array> {
  const { escrever, secao, valor, salvar } = await criarFolha("GESTÃO CAMPEIRA — FECHAMENTO FINANCEIRO");
  const { rodeio, online, balcao, creditos, piso, premios, saldo } = dados;
  escrever(`${rodeio.entidade}${rodeio.cnpj ? ` | CNPJ ${rodeio.cnpj}` : ""}`);
  escrever(`${rodeio.nome} | ${dia(rodeio.data_inicio)} a ${dia(rodeio.data_fim)}`);
  escrever(`Gerado em ${horaLocal(dados.gerado_em)} (Brasília) ${dados.fonte === "HUB" ? "no Hub da cancha" : "na nuvem"}`);
  escrever(SITUACAO[dados.situacao], true);
  if (dados.fonte === "HUB") escrever("O Hub não recebe pagamentos e estornos online depois do encerramento. Para a prestação de contas final, use o relatório da nuvem.");
  else if (dados.dados_do_hub_ate) escrever(`Dados do Hub da cancha recebidos até ${horaLocal(dados.dados_do_hub_ate)}.`);

  secao("SALDO DA ENTIDADE");
  valor("Inscrições online, já sem taxas e estornos", reais(online.liquido_centavos));
  valor("Inscrições na secretaria", reais(balcao.total_centavos));
  if (dados.patrocinio_centavos) valor("Patrocínios", reais(dados.patrocinio_centavos));
  valor("Prêmios pagos", reais(0 - premios.pagos_centavos));
  valor("Saldo realizado", reais(saldo.realizado_centavos), true);
  if (saldo.a_cair_centavos) valor("Desse saldo, cartão que ainda não caiu na conta", reais(saldo.a_cair_centavos));
  valor("Prêmios assinados a pagar", reais(0 - saldo.premios_a_pagar_centavos));
  valor("Piso da plataforma a completar", reais(0 - saldo.piso_complementar_centavos));
  valor("Pagamentos online a devolver (parte da entidade)", reais(0 - saldo.a_devolver_centavos));
  valor("Saldo previsto", reais(saldo.previsto_centavos), true);

  secao("INSCRIÇÕES ONLINE");
  valor(`Pagamentos recebidos (${online.recebido.quantidade})`, reais(online.recebido.bruto_centavos));
  valor("Taxa do provedor de pagamento", reais(0 - online.recebido.taxa_gateway_centavos));
  valor("Taxa da plataforma (split)", reais(0 - online.recebido.taxa_plataforma_centavos));
  valor(`Parte da entidade nos pagamentos estornados (${online.estornado.quantidade})`, reais(0 - online.estornado.liquido_centavos));
  valor("Líquido da entidade", reais(online.liquido_centavos), true);

  secao("SECRETARIA");
  for (const [metodo, centavos] of Object.entries(balcao.metodos_centavos)) valor(rotulo(metodo), reais(centavos));
  valor(`Total (${balcao.quantidade} ${balcao.quantidade === 1 ? "pagamento" : "pagamentos"})`, reais(balcao.total_centavos), true);

  secao("PISO DA PLATAFORMA");
  valor("Modelo de cobrança", rotulo(piso.modelo_cobranca));
  if (piso.aplicavel) {
    valor("Piso do rodeio", reais(piso.minimo_centavos));
    valor("Split já retido nas inscrições online", reais(piso.split_online_centavos));
    valor("Diferença a completar", reais(piso.complementar_centavos), true);
  } else escrever("O piso não se aplica a este modelo.");

  secao("PRÊMIOS");
  valor("Assinados", reais(premios.homologados_centavos));
  valor("Pagos", reais(premios.pagos_centavos));
  valor("A pagar", reais(premios.a_pagar_centavos), true);

  if (creditos.usados_centavos || creditos.gerados_centavos) {
    secao("CRÉDITOS DE CHUVA (FORA DO SALDO)");
    if (creditos.gerados_centavos) valor("Gerados por este rodeio, a honrar em inscrições futuras", reais(creditos.gerados_centavos));
    if (creditos.usados_centavos) valor("Usados em inscrições deste rodeio, recebidos em rodeio anterior", reais(creditos.usados_centavos));
  }

  secao("POR MODALIDADE");
  for (const prova of dados.modalidades) {
    valor(`${prova.nome} — ${prova.inscricoes} ${prova.inscricoes === 1 ? "inscrição paga" : "inscrições pagas"}${prova.recompras ? ` e ${prova.recompras} ${prova.recompras === 1 ? "recompra" : "recompras"}` : ""}`, reais(prova.online_centavos + prova.balcao_centavos));
    escrever(`Online ${reais(prova.online_centavos)} | Secretaria ${reais(prova.balcao_centavos)}${prova.creditos_usados_centavos ? ` | Créditos usados ${reais(prova.creditos_usados_centavos)}` : ""} | Prêmios assinados ${reais(prova.premios_centavos)}`);
  }

  if (dados.turnos.length) secao("TURNOS DE CAIXA (DINHEIRO)");
  for (const turno of dados.turnos) {
    escrever(`${turno.operador} — ${horaLocal(turno.aberto_em)} a ${turno.fechado_em ? horaLocal(turno.fechado_em) : "agora (aberto)"}`);
    valor(`Troco inicial ${reais(turno.saldo_inicial_centavos)} | Esperado ${reais(turno.esperado_centavos)} | Contado ${turno.declarado_centavos === null ? "—" : reais(turno.declarado_centavos)}`, turno.diferenca_centavos === null ? "—" : `Diferença ${reais(turno.diferenca_centavos)}`);
  }

  secao("PENDÊNCIAS E OBSERVAÇÕES");
  if (!dados.avisos.length) escrever("Nenhuma.");
  for (const aviso of dados.avisos) {
    valor(`${aviso.exige_acao ? "RESOLVER" : "Informação"}: ${aviso.mensagem}`, aviso.valor_centavos === null ? "" : reais(aviso.valor_centavos));
    if (aviso.inscricoes.length) escrever(`${aviso.inscricoes.join(", ")}`);
  }
  return salvar();
}
