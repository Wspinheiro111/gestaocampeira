import type { FechamentoFinanceiro, LancamentoFinanceiro } from "@gestao-campeira/contracts";
import { calculatePisoComplementar } from "./finance.js";

const RODEIO_EM_CURSO: readonly string[] = ["RASCUNHO", "INSCRICOES_ABERTAS", "EM_ANDAMENTO"];
export const rodeioEmCurso = (status: string): boolean => RODEIO_EM_CURSO.includes(status);

function somar<T>(itens: readonly T[], valorDe: (item: T) => number): number {
  const total = Number(itens.reduce((soma, item) => soma + BigInt(valorDe(item)), 0n));
  if (!Number.isSafeInteger(total)) throw new RangeError("Total financeiro excede o limite suportado.");
  return total;
}

const movimentou = ({ status }: LancamentoFinanceiro) => status === "PAGO" || status === "ESTORNADO";
const deInscricao = ({ tipo }: LancamentoFinanceiro) => tipo === "INSCRICAO" || tipo === "RECOMPRA";

/** Devolução parcial repartida pelo provedor na proporção de cada parte. */
export const parteDaEntidade = (liquidoCentavos: number, estornadoCentavos: number, brutoCentavos: number): number => brutoCentavos > 0 ? Number((BigInt(liquidoCentavos) * BigInt(estornadoCentavos) * 2n + BigInt(brutoCentavos)) / (BigInt(brutoCentavos) * 2n)) : 0;
/** Devolvido só em parte. Depois do estorno inteiro, que tem lançamento próprio, a devolução parcial já está contada nele. */
const devolvidoEmParte = ({ status, estornado_centavos }: LancamentoFinanceiro) => status === "PAGO" && estornado_centavos > 0;
/** O que continua com a entidade de um lançamento pago. */
export const liquidoQueRestou = (lancamento: LancamentoFinanceiro): number => lancamento.valor_liquido_ctg_centavos - (devolvidoEmParte(lancamento) ? lancamento.estornado_entidade_centavos : 0);

/**
 * Quanto o lançamento muda o dinheiro da entidade. Um pagamento estornado conta como entrada e o estorno, em lançamento próprio, como saída.
 * Crédito de chuva não movimenta dinheiro: o valor entrou quando a inscrição original foi paga.
 */
export function efeitoNoSaldo(lancamento: LancamentoFinanceiro): number {
  if (!movimentou(lancamento) || lancamento.metodo === "CREDITO") return 0;
  switch (lancamento.tipo) {
    case "INSCRICAO": case "RECOMPRA": case "PATROCINIO": return liquidoQueRestou(lancamento);
    case "ESTORNO": case "PREMIO_PAGO": return 0 - lancamento.valor_liquido_ctg_centavos;
    case "CREDITO_CHUVA": return 0;
  }
}

/** Dinheiro recebido online de quem não está na prova. Com o rodeio em curso a comissão ainda pode incluir a equipe; depois, só resta devolver. */
export function pagamentoSemProva(lancamento: LancamentoFinanceiro, statusRodeio: string): "SEM_DECISAO" | "A_DEVOLVER" | null {
  if (lancamento.origem !== "ONLINE" || !deInscricao(lancamento) || lancamento.status !== "PAGO") return null;
  if (lancamento.status_inscricao === "PENDENTE" || lancamento.status_inscricao === "PARCIAL") return rodeioEmCurso(statusRodeio) ? "SEM_DECISAO" : "A_DEVOLVER";
  return lancamento.status_inscricao === "CANCELADO" || lancamento.status_inscricao === "ESTORNADO" ? "A_DEVOLVER" : null;
}

type Modalidade = FechamentoFinanceiro["modalidades"][number];
type Totais = Pick<FechamentoFinanceiro, "online" | "balcao" | "patrocinio_centavos" | "creditos" | "piso" | "premios" | "saldo" | "modalidades">;

/** Consolida os lançamentos do rodeio. Regime de caixa: vale o que foi pago, não o que foi combinado. */
export function consolidarFechamento(entrada: {
  /** Instante da conta: separa o dinheiro do cartão que já caiu do que ainda tem dia para cair. */
  agora: string;
  status_rodeio: string;
  modelo_cobranca: FechamentoFinanceiro["piso"]["modelo_cobranca"];
  piso_minimo_centavos: number;
  lancamentos: readonly LancamentoFinanceiro[];
  /** O que entrou além do preço combinado de quem está na prova; é devido de volta. */
  pago_a_mais_centavos?: number;
  premios: readonly { modalidade_id: string; valor_centavos: number; pago: boolean }[];
  modalidades: readonly Pick<Modalidade, "modalidade_id" | "nome" | "inscricoes" | "recompras">[];
}): Totais {
  const validos = entrada.lancamentos.filter(movimentou);
  const online = validos.filter(({ origem }) => origem === "ONLINE"), secretaria = validos.filter(({ origem, metodo }) => origem === "SECRETARIA" && metodo !== "CREDITO");
  const deProva = (lancamento: LancamentoFinanceiro) => deInscricao(lancamento) || lancamento.tipo === "ESTORNO";
  const parcela = (itens: readonly LancamentoFinanceiro[]) => ({
    quantidade: itens.length, bruto_centavos: somar(itens, (item) => item.valor_bruto_centavos), taxa_gateway_centavos: somar(itens, (item) => item.taxa_gateway_centavos),
    taxa_plataforma_centavos: somar(itens, (item) => item.taxa_plataforma_centavos), liquido_centavos: somar(itens, (item) => item.valor_liquido_ctg_centavos),
  });
  const balcao = secretaria.filter(deProva);
  // O que não saiu da entidade em uma devolução parcial saiu da plataforma ou do provedor, que não separam os dois.
  const emParte = online.filter((item) => deInscricao(item) && devolvidoEmParte(item)), inteiros = parcela(online.filter(({ tipo }) => tipo === "ESTORNO"));
  const estornado = { ...inteiros, quantidade: inteiros.quantidade + emParte.length, bruto_centavos: inteiros.bruto_centavos + somar(emParte, (item) => item.estornado_centavos),
    taxa_plataforma_centavos: inteiros.taxa_plataforma_centavos + somar(emParte, (item) => item.estornado_centavos - item.estornado_entidade_centavos), liquido_centavos: inteiros.liquido_centavos + somar(emParte, (item) => item.estornado_entidade_centavos) };
  const porMetodo = (metodo: LancamentoFinanceiro["metodo"]) => somar(balcao.filter((item) => item.metodo === metodo), efeitoNoSaldo);
  const patrocinio_centavos = somar(validos.filter(({ tipo }) => tipo === "PATROCINIO"), efeitoNoSaldo);
  const split_online_centavos = somar(online.filter((item) => deInscricao(item) && item.status === "PAGO"), (item) => item.taxa_plataforma_centavos);
  const aplicavel = entrada.modelo_cobranca === "SPLIT_COM_PISO";
  const complementar_centavos = aplicavel ? calculatePisoComplementar(entrada.piso_minimo_centavos, split_online_centavos) : 0;
  const homologados_centavos = somar(entrada.premios, ({ valor_centavos }) => valor_centavos);
  const a_pagar_centavos = somar(entrada.premios.filter(({ pago }) => !pago), ({ valor_centavos }) => valor_centavos);
  const pagos_centavos = somar(validos.filter(({ tipo }) => tipo === "PREMIO_PAGO"), (item) => item.valor_liquido_ctg_centavos);
  const realizado_centavos = somar(validos, efeitoNoSaldo);
  const a_devolver_centavos = somar(validos.filter((item) => pagamentoSemProva(item, entrada.status_rodeio) === "A_DEVOLVER"), liquidoQueRestou) + (entrada.pago_a_mais_centavos ?? 0);
  // Só o cartão demora: o Pix cai no mesmo dia. O estorno abate o que ainda cairia.
  const a_cair_centavos = somar(online.filter((item) => deInscricao(item) && item.status === "PAGO" && item.metodo === "CARTAO_CREDITO" && (item.disponivel_em === null || item.disponivel_em > entrada.agora)), liquidoQueRestou);
  const creditos = validos.filter(({ metodo }) => metodo === "CREDITO");
  return {
    online: { recebido: parcela(online.filter(deInscricao)), estornado, liquido_centavos: somar(online.filter(deProva), efeitoNoSaldo) },
    balcao: { quantidade: balcao.filter(deInscricao).length, metodos_centavos: { DINHEIRO: porMetodo("DINHEIRO"), PIX: porMetodo("PIX"), CARTAO_CREDITO: porMetodo("CARTAO_CREDITO"), CARTAO_DEBITO: porMetodo("CARTAO_DEBITO") }, total_centavos: somar(balcao, efeitoNoSaldo) },
    patrocinio_centavos,
    creditos: { usados_centavos: somar(creditos.filter(deInscricao), (item) => item.valor_bruto_centavos), gerados_centavos: somar(creditos.filter(({ tipo }) => tipo === "CREDITO_CHUVA"), (item) => item.valor_bruto_centavos) },
    piso: { modelo_cobranca: entrada.modelo_cobranca, aplicavel, minimo_centavos: entrada.piso_minimo_centavos, split_online_centavos, complementar_centavos },
    premios: { homologados_centavos, pagos_centavos, a_pagar_centavos },
    saldo: { realizado_centavos, premios_a_pagar_centavos: a_pagar_centavos, piso_complementar_centavos: complementar_centavos, a_devolver_centavos, previsto_centavos: realizado_centavos - a_pagar_centavos - complementar_centavos - a_devolver_centavos, a_cair_centavos },
    modalidades: entrada.modalidades.map((modalidade) => {
      const { modalidade_id } = modalidade, daProva = validos.filter((item) => item.modalidade_id === modalidade_id && deProva(item));
      return { ...modalidade, online_centavos: somar(daProva.filter(({ origem }) => origem === "ONLINE"), efeitoNoSaldo), balcao_centavos: somar(daProva.filter(({ origem }) => origem === "SECRETARIA"), efeitoNoSaldo),
        creditos_usados_centavos: somar(daProva.filter((item) => item.metodo === "CREDITO"), (item) => item.valor_bruto_centavos), premios_centavos: somar(entrada.premios.filter((premio) => premio.modalidade_id === modalidade_id), ({ valor_centavos }) => valor_centavos) };
    }),
  };
}
