import { describe, expect, it } from "vitest";
import type { LancamentoFinanceiro } from "@gestao-campeira/contracts";
import { consolidarFechamento, efeitoNoSaldo, pagamentoSemProva, parteDaEntidade } from "../src/index.js";

const LACO = "018f7f11-0000-7000-8000-000000000018", DUPLA = "018f7f11-0000-7000-8000-000000000014";
const lancamento = (campos: Partial<LancamentoFinanceiro>): LancamentoFinanceiro => ({ tipo: "INSCRICAO", origem: "SECRETARIA", metodo: "DINHEIRO", status: "PAGO", valor_bruto_centavos: 0, taxa_plataforma_centavos: 0, taxa_gateway_centavos: 0, valor_liquido_ctg_centavos: 0, estornado_centavos: 0, estornado_entidade_centavos: 0, modalidade_id: LACO, status_inscricao: "PAGO", disponivel_em: null, ...campos });
const online = (liquido: number, split: number, campos: Partial<LancamentoFinanceiro> = {}) => lancamento({ origem: "ONLINE", metodo: "PIX", valor_bruto_centavos: liquido + split + 199, taxa_gateway_centavos: 199, taxa_plataforma_centavos: split, valor_liquido_ctg_centavos: liquido, ...campos });
const balcao = (valor: number, campos: Partial<LancamentoFinanceiro> = {}) => lancamento({ valor_bruto_centavos: valor, valor_liquido_ctg_centavos: valor, ...campos });
type Entrada = Parameters<typeof consolidarFechamento>[0];
const consolidar = (lancamentos: readonly LancamentoFinanceiro[], extra: Partial<Entrada> = {}) => consolidarFechamento({
  agora: "2026-12-28T12:00:00.000Z", status_rodeio: "ENCERRADO", modelo_cobranca: "SPLIT_COM_PISO", piso_minimo_centavos: 40000, lancamentos, premios: [], modalidades: [{ modalidade_id: LACO, nome: "Laço", inscricoes: 0, recompras: 0 }, { modalidade_id: DUPLA, nome: "Dupla", inscricoes: 0, recompras: 0 }], ...extra });

describe("Piso da plataforma (cenário 19)", () => {
  it("zera quando o split online chega ao piso e cobra a diferença exata quando não chega", () => {
    const comSplit = (...splits: readonly number[]) => consolidar(splits.map((split) => online(10000, split))).piso;
    expect(comSplit(20000, 20000)).toEqual({ modelo_cobranca: "SPLIT_COM_PISO", aplicavel: true, minimo_centavos: 40000, split_online_centavos: 40000, complementar_centavos: 0 });
    expect(comSplit(20000, 30001).complementar_centavos).toBe(0);
    expect(comSplit(20000, 19999).complementar_centavos).toBe(1);
    expect(comSplit(12345, 6789).complementar_centavos).toBe(20866);
    expect(comSplit().complementar_centavos).toBe(40000);
  });

  it("não conta split de pagamento estornado nem dinheiro da secretaria, e só vale para o modelo com piso", () => {
    const estornado = online(10000, 30000, { status: "ESTORNADO", status_inscricao: "ESTORNADO" });
    const { piso, saldo } = consolidar([online(10000, 15000), estornado, { ...estornado, tipo: "ESTORNO", status: "PAGO" }, balcao(500000)]);
    expect(piso).toMatchObject({ split_online_centavos: 15000, complementar_centavos: 25000 });
    expect(saldo).toMatchObject({ realizado_centavos: 510000, piso_complementar_centavos: 25000, previsto_centavos: 485000 });
    for (const modelo_cobranca of ["PACOTE_EVENTO", "CORTESIA"] as const) expect(consolidar([online(10000, 1)], { modelo_cobranca }).piso).toMatchObject({ aplicavel: false, split_online_centavos: 1, complementar_centavos: 0 });
  });
});

describe("Fechamento do rodeio", () => {
  it("soma cada lançamento uma única vez, por origem, forma de pagamento e modalidade", () => {
    const estornado = online(24000, 960, { status: "ESTORNADO", status_inscricao: "ESTORNADO", modalidade_id: DUPLA });
    const lancamentos = [
      online(12000, 480), online(10000, 400, { status_inscricao: "CANCELADO" }), estornado, { ...estornado, tipo: "ESTORNO" as const, status: "PAGO" as const },
      balcao(12000), balcao(26000, { metodo: "PIX", modalidade_id: DUPLA }), balcao(15000, { tipo: "RECOMPRA", metodo: "CARTAO_DEBITO" }),
      balcao(9000, { metodo: "CREDITO" }), balcao(12000, { tipo: "CREDITO_CHUVA", metodo: "CREDITO" }), lancamento({ ...balcao(80000), tipo: "PATROCINIO", modalidade_id: null, status_inscricao: null }),
      lancamento({ ...balcao(50000), tipo: "PREMIO_PAGO" }), online(12000, 480, { status: "PENDENTE", status_inscricao: "PENDENTE" }), online(12000, 480, { status: "CANCELADO", status_inscricao: "CANCELADO" }),
    ];
    const total = consolidar(lancamentos, { premios: [{ modalidade_id: LACO, valor_centavos: 50000, pago: true }, { modalidade_id: LACO, valor_centavos: 25000, pago: false }, { modalidade_id: DUPLA, valor_centavos: 0, pago: false }] });
    expect(total.online).toEqual({
      recebido: { quantidade: 3, bruto_centavos: 48437, taxa_gateway_centavos: 597, taxa_plataforma_centavos: 1840, liquido_centavos: 46000 },
      estornado: { quantidade: 1, bruto_centavos: 25159, taxa_gateway_centavos: 199, taxa_plataforma_centavos: 960, liquido_centavos: 24000 }, liquido_centavos: 22000 });
    expect(total.balcao).toEqual({ quantidade: 3, metodos_centavos: { DINHEIRO: 12000, PIX: 26000, CARTAO_CREDITO: 0, CARTAO_DEBITO: 15000 }, total_centavos: 53000 });
    expect(total.creditos).toEqual({ usados_centavos: 9000, gerados_centavos: 12000 });
    expect(total.premios).toEqual({ homologados_centavos: 75000, pagos_centavos: 50000, a_pagar_centavos: 25000 });
    // 22.000 online + 53.000 secretaria + 80.000 patrocínio - 50.000 prêmio.
    expect(total.saldo).toEqual({ a_cair_centavos: 0, realizado_centavos: 105000, premios_a_pagar_centavos: 25000, piso_complementar_centavos: 39120, a_devolver_centavos: 10000, previsto_centavos: 30880 });
    expect(total.saldo.realizado_centavos).toBe(total.online.liquido_centavos + total.balcao.total_centavos + total.patrocinio_centavos - total.premios.pagos_centavos);
    expect(lancamentos.reduce((soma, item) => soma + efeitoNoSaldo(item), 0)).toBe(total.saldo.realizado_centavos);
    expect(total.modalidades).toMatchObject([{ nome: "Laço", online_centavos: 22000, balcao_centavos: 27000, creditos_usados_centavos: 9000, premios_centavos: 75000 }, { nome: "Dupla", online_centavos: 0, balcao_centavos: 26000, creditos_usados_centavos: 0, premios_centavos: 0 }]);
  });

  it("separa o dinheiro que ainda pode entrar na prova do que só resta devolver", () => {
    const pendente = online(12000, 480, { status_inscricao: "PENDENTE" });
    expect(["INSCRICOES_ABERTAS", "EM_ANDAMENTO", "ENCERRADO", "CANCELADO_CHUVA", "ARQUIVADO"].map((status) => pagamentoSemProva(pendente, status))).toEqual(["SEM_DECISAO", "SEM_DECISAO", "A_DEVOLVER", "A_DEVOLVER", "A_DEVOLVER"]);
    for (const status_inscricao of ["CANCELADO", "ESTORNADO"] as const) expect(pagamentoSemProva({ ...pendente, status_inscricao }, "EM_ANDAMENTO")).toBe("A_DEVOLVER");
    for (const item of [online(1, 0), { ...pendente, status: "ESTORNADO" as const }, { ...pendente, status: "PENDENTE" as const }, balcao(1, { status_inscricao: "CANCELADO" })]) expect(pagamentoSemProva(item, "ENCERRADO")).toBeNull();
    expect(consolidar([pendente], { status_rodeio: "EM_ANDAMENTO" }).saldo).toMatchObject({ realizado_centavos: 12000, a_devolver_centavos: 0 });
  });

  it("recusa total acima do que o sistema representa com exatidão", () => {
    expect(() => consolidar([balcao(Number.MAX_SAFE_INTEGER), balcao(1)])).toThrow(RangeError);
    expect(consolidar([]).saldo).toEqual({ a_cair_centavos: 0, realizado_centavos: 0, premios_a_pagar_centavos: 0, piso_complementar_centavos: 40000, a_devolver_centavos: 0, previsto_centavos: -40000 });
  });
  it("separa o cartão que ainda não caiu na conta e soma à devolução o que foi pago a mais", () => {
    const cartao = (campos: Partial<LancamentoFinanceiro>) => online(5000, 100, { metodo: "CARTAO_CREDITO", ...campos });
    // Sem data ainda não caiu; com data, só conta como caído depois que ela passa.
    const { saldo } = consolidar([cartao({}), cartao({ disponivel_em: "2027-02-20T12:00:00.000Z" }), cartao({ disponivel_em: "2026-12-28T11:59:00.000Z" }), cartao({ status: "ESTORNADO" }), online(3000, 60)], { pago_a_mais_centavos: 700 });
    expect(saldo.a_cair_centavos).toBe(10000);
    expect(consolidar([cartao({ disponivel_em: "2027-02-20T12:00:00.000Z" })], { agora: "2027-02-20T12:00:01.000Z" }).saldo.a_cair_centavos).toBe(0);
    expect(saldo.a_devolver_centavos).toBe(700);
  });
  it("tira do saldo só o que saiu da entidade em uma devolução parcial, uma única vez", () => {
    const parcial = { estornado_centavos: 5000, estornado_entidade_centavos: 4000 }, cartao = { ...parcial, metodo: "CARTAO_CREDITO" as const };
    const total = consolidar([online(10000, 400, cartao), online(12000, 480)]);
    expect(total.saldo).toMatchObject({ realizado_centavos: 18000, a_cair_centavos: 6000, a_devolver_centavos: 0 });
    expect(total.online).toMatchObject({ recebido: { quantidade: 2, liquido_centavos: 22000 }, estornado: { quantidade: 1, bruto_centavos: 5000, taxa_plataforma_centavos: 1000, liquido_centavos: 4000 }, liquido_centavos: 18000 });
    expect(total.modalidades[0]?.online_centavos).toBe(18000);
    expect(consolidar([online(10000, 400, { ...parcial, status_inscricao: "CANCELADO" })]).saldo).toMatchObject({ realizado_centavos: 6000, a_devolver_centavos: 6000 });
    // A devolução do resto chega depois como estorno inteiro: o que já tinha voltado não conta de novo.
    const inteiro = online(10000, 400, { ...parcial, status: "ESTORNADO", status_inscricao: "ESTORNADO" });
    expect(consolidar([inteiro, online(10000, 400, { tipo: "ESTORNO" })]).saldo.realizado_centavos).toBe(0);
  });

  it("reparte a devolução na proporção de cada parte, sem passar do que a entidade recebeu", () => {
    expect([parteDaEntidade(10000, 5000, 10600), parteDaEntidade(10000, 10600, 10600), parteDaEntidade(10000, 0, 10600), parteDaEntidade(0, 0, 0)]).toEqual([4717, 10000, 0, 0]);
  });

  it("trata a parte paga de uma inscrição incompleta como dinheiro sem decisão", () => {
    expect(consolidar([online(3000, 60, { status_inscricao: "PARCIAL" })]).saldo).toEqual(consolidar([online(3000, 60, { status_inscricao: "PENDENTE" })]).saldo);
  });
});
