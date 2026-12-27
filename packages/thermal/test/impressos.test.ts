import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { documentoCaixa, documentoInscricao, documentoPremiacao, imprimirPreVoo, renderizarDocumento } from "../src/index.js";
import type { DadosCaixa, DadosInscricao, DadosPremiacao, PerfilBobina } from "../src/index.js";

const rodeio = { entidade: "CTG do Laço", evento: "Rodeio da Semana" };
const data = "2026-12-08T15:00:00.000Z";
const turno = { operador: "Secretaria", abertoEm: "2026-12-08T11:00:00.000Z", fechadoEm: data };
const perfis: PerfilBobina[] = [
  { larguraMm: 58, codificacao: "cp850" }, { larguraMm: 58, codificacao: "cp860" },
  { larguraMm: 80, codificacao: "cp850" }, { larguraMm: 80, codificacao: "cp860" },
];
const imprimirInscricao = (perfil: PerfilBobina, dados: DadosInscricao) => renderizarDocumento(perfil, documentoInscricao(dados));
const imprimirPremiacao = (perfil: PerfilBobina, dados: DadosPremiacao) => renderizarDocumento(perfil, documentoPremiacao(dados));
const imprimirCaixa = (perfil: PerfilBobina, dados: DadosCaixa) => renderizarDocumento(perfil, documentoCaixa(dados));
const contem = (saida: Uint8Array, esperado: string | number[]) => Buffer.from(saida).includes(Buffer.from(esperado));

describe.each(perfis)("Bobina $larguraMm mm, $codificacao", (perfil) => {
  it("gera comprovante com código em tamanho duplo, acentos e QR Code no protocolo ESC/POS", () => {
    const impressao = imprimirInscricao(perfil, {
      ...rodeio, codigo: "SEC-0042", modalidade: "Laço Dupla", integrantes: ["João da Silva", "Pedro Souza"],
      posicao: 12, valorCentavos: 27050, pagamento: "PIX", origemPortal: "https://rodeio.example", slug: "rodeio-da-semana", turbo: true,
    });
    expect([...impressao.slice(0, 2)]).toEqual([27, 64]);
    expect(contem(impressao, [27, 116, perfil.codificacao === "cp850" ? 2 : 3])).toBe(true);
    expect(contem(impressao, [29, 33, 17])).toBe(true);
    expect(contem(impressao, "SEC-0042")).toBe(true);
    expect(contem(impressao, [76, 97, 135, 111])).toBe(true);
    expect(contem(impressao, "Pedro Souza")).toBe(true);
    expect(contem(impressao, "R$ 270,50")).toBe(true);
    expect(contem(impressao, "Pagamento: PIX")).toBe(true);
    expect(contem(impressao, [29, 40, 107, 3, 0, 49, 81, 48])).toBe(true);
    expect(contem(impressao, "https://rodeio.example/r/rodeio-da-semana")).toBe(true);
    expect(contem(impressao, "-".repeat(perfil.larguraMm === 58 ? 32 : 48))).toBe(true);
  });

  it("troca pelo equivalente o que a tabela da impressora não tem, em vez de imprimir interrogação", () => {
    const impressao = Buffer.from(imprimirInscricao(perfil, {
      ...rodeio, evento: "Rodeio “Taça d’Oeste”…", codigo: "SEC-0043", modalidade: "Vaca Parada — Piá e Prendinha", integrantes: ["Otto Böhm", "É laço?"],
      posicao: 1, valorCentavos: 4000, pagamento: "PIX", origemPortal: "https://rodeio.example", slug: "rodeio-da-semana",
    })).toString("latin1");
    expect(impressao).toContain("Vaca Parada - Pi\xa0 e Prendinha");
    expect(impressao).toContain("d'Oeste\"...");
    // O "ö" existe na cp850 e falta na cp860: só perde o sinal onde não há outro jeito.
    expect(impressao).toContain(perfil.codificacao === "cp850" ? "Otto B\x94hm" : "Otto Bohm");
    expect(impressao.split("?")).toHaveLength(2);
  });
  it("identifica a recompra no comprovante, mesmo emitida no balcão", () => {
    const impressao = imprimirInscricao(perfil, {
      ...rodeio, codigo: "SEC-0043", modalidade: "Duelo Individual", integrantes: ["Pedro Souza"], posicao: null, valorCentavos: 15000, pagamento: "DINHEIRO",
      origemPortal: "https://rodeio.example", slug: "rodeio-da-semana", turbo: true, recompra: true,
    });
    expect(contem(impressao, "COMPROVANTE DE RECOMPRA")).toBe(true);
    expect(contem(impressao, "TURBO")).toBe(false);
  });

  it("separa no comprovante o que saiu do crédito por chuva, o que foi pago agora e o que ainda sobra", () => {
    const inscricao = { ...rodeio, codigo: "SEC-0044", modalidade: "Laço Dupla", integrantes: ["João da Silva", "Pedro Souza"], posicao: null, valorCentavos: 26000, origemPortal: "https://rodeio.example", slug: "rodeio-da-semana", turbo: true };
    const misto = imprimirInscricao(perfil, { ...inscricao, pagamento: "PIX", creditoCentavos: 24001 });
    for (const parte of ["Valor: R$ 260,00", "dito: R$ 240,01", "PIX: R$ 19,99"]) expect(contem(misto, parte)).toBe(true);
    expect(contem(misto, "Pagamento:")).toBe(false);
    expect(contem(misto, "Sobra")).toBe(false);
    const inteiro = imprimirInscricao(perfil, { ...inscricao, pagamento: "CRÉDITO", creditoCentavos: 26000, saldoCreditoCentavos: 5000 });
    for (const parte of ["Valor: R$ 260,00", "Pagamento: CR", "Sobra de cr", "dito: R$ 50,00"]) expect(contem(inteiro, parte)).toBe(true);
  });

  it("gera recibo de racha com assinatura, data e valor por extenso", () => {
    const impressao = imprimirPremiacao(perfil, {
      ...rodeio, codigo: "PR-0042", inscricao: "SEC-0007", modalidade: "Laço Dupla", forca: "A", colocacao: "RACHA",
      valorCentavos: 12345, diretor: "Diretor Campeiro", homologadoEm: data,
    });
    for (const parte of ["ACORDO DE RACHA", "PR-0042", "SEC-0007", "R$ 123,45", "cento e vinte", "centavos", "Diretor Campeiro", "12:00:00", "Assinatura do premiado"]) {
      expect(contem(impressao, parte)).toBe(true);
    }
  });

  it("omite a força no recibo do duelo e mostra a colocação", () => {
    const impressao = imprimirPremiacao(perfil, {
      ...rodeio, codigo: "PR-0043", inscricao: "ON-0001", modalidade: "Duelo Individual", forca: null, colocacao: 2, valorCentavos: 100000, diretor: "Diretor Campeiro", homologadoEm: data,
    });
    for (const parte of ["Duelo Individual", "ON-0001", "R$ 1.000,00", "mil reais"]) expect(contem(impressao, parte)).toBe(true);
    expect(contem(impressao, "ACORDO DE RACHA")).toBe(false);
  });

  it("compara declarado e esperado e inclui a referência do pré-voo", () => {
    const caixa = imprimirCaixa(perfil, {
      ...rodeio, ...turno, saldoInicialCentavos: 1000, totaisCentavos: { DINHEIRO: 5050, PIX: 999, CARTAO: 1000 },
      esperadoCentavos: 6050, declaradoCentavos: 6000,
    });
    for (const parte of ["Secretaria", "Abertura: 08/12/2026, 08:00:00", "Fechamento: 08/12/2026, 12:00:00", "Dinheiro: R$ 50,50", "Pix: R$ 9,99", "o: R$ 10,00", "Saldo inicial: R$ 10,00", "Esperado: R$ 60,50", "Declarado: R$ 60,00", "a: -R$ 0,50", "Assinatura do operador"]) {
      expect(contem(caixa, parte), parte).toBe(true);
    }
    expect(contem(caixa, "dito por chuva")).toBe(false);
    // Prêmio pago em dinheiro com a gaveta vazia: o turno fecha negativo e o comprovante precisa mostrar isso.
    const negativo = imprimirCaixa(perfil, {
      ...rodeio, ...turno, saldoInicialCentavos: 0, totaisCentavos: { DINHEIRO: -30000, PIX: 0, CARTAO: 0 }, creditoCentavos: 12000,
      esperadoCentavos: -30000, declaradoCentavos: 0,
    });
    for (const parte of ["Dinheiro: -R$ 300,00", "dito por chuva: R$ 120,00", "Esperado: -R$ 300,00", "a: R$ 300,00"]) expect(contem(negativo, parte), parte).toBe(true);
    const preVoo = imprimirPreVoo(perfil, { ...rodeio, referencia: "PV-007", solicitadoEm: data });
    expect(contem(preVoo, "PV-007")).toBe(true);
    expect(contem(preVoo, `Bobina: ${perfil.larguraMm} mm`)).toBe(true);
  });
});

it("valida centavos e neutraliza controles em textos de entrada", () => {
  const perfil: PerfilBobina = { larguraMm: 58, codificacao: "cp860" };
  expect(() => imprimirCaixa(perfil, {
    ...rodeio, ...turno, saldoInicialCentavos: 0, totaisCentavos: { DINHEIRO: 0, PIX: 0, CARTAO: 0 },
    esperadoCentavos: 1.5, declaradoCentavos: 1,
  })).toThrow(/inteiro em centavos/);
  expect(() => imprimirCaixa(perfil, {
    ...rodeio, ...turno, saldoInicialCentavos: 100, totaisCentavos: { DINHEIRO: 50, PIX: 0, CARTAO: 0 },
    esperadoCentavos: 149, declaradoCentavos: 150,
  })).toThrow(/não confere/);
  const inscricao = { ...rodeio, codigo: "SEC-0045", modalidade: "Laço Dupla", integrantes: ["João da Silva"], posicao: null, valorCentavos: 26000, origemPortal: "https://rodeio.example", slug: "rodeio-da-semana" };
  for (const conta of [
    { pagamento: "PIX", creditoCentavos: 26001 }, { pagamento: "PIX", creditoCentavos: 26000 }, { pagamento: "CRÉDITO", creditoCentavos: 25999 }, { pagamento: "CRÉDITO" }, { pagamento: "DINHEIRO", creditoCentavos: 1000, saldoCreditoCentavos: 1 },
  ] as const) expect(() => imprimirInscricao(perfil, { ...inscricao, ...conta }), JSON.stringify(conta)).toThrow("Pagamento com crédito inconsistente.");
  expect(() => imprimirInscricao(perfil, { ...inscricao, pagamento: "PIX", creditoCentavos: -1 })).toThrow();
  const impressao = imprimirPreVoo(perfil, {
    ...rodeio, solicitadoEm: data, referencia: ["PV", String.fromCharCode(27), "teste"].join(""),
  });
  expect(contem(impressao, "PV teste")).toBe(true);
});
