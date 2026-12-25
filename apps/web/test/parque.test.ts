import { describe, expect, it } from "vitest";
import { v7 } from "uuid";
import type { CodigoInstalacao, ComputadorInstalado } from "@gestao-campeira/contracts";
import { codigoDaTroca, enderecoDoParque, resumoConferencia } from "../src/lib/parque";

const em = "2026-12-23T10:00:00.000Z";
const computador = (mudancas: Partial<ComputadorInstalado> = {}): ComputadorInstalado => ({ device_id: v7(), nome: "Notebook da secretaria", maquina: "secretaria-01", versao: "1", endereco: "https://192.168.0.10", certificado: "0A1B2C3D", instalado_em: em, conferido_em: em, conferencia: null, situacao: "PRONTO", rodeios: [], retirado_em: null, ...mudancas });

describe("endereço das telas do parque", () => {
  it("antes do rodeio, oferece os computadores que podem comandar", () => {
    const pronto = computador(), operando = computador({ nome: "Notebook da copa", endereco: "https://10.0.0.5", situacao: "OPERANDO" });
    const lugares = enderecoDoParque({ disponivel: true, computadores: [pronto, operando, computador({ situacao: "TROCADO" }), computador({ situacao: "RETIRADO" }), computador({ endereco: null })] }, null);
    expect(lugares).toEqual({ tipo: "INSTALADO", lugares: [{ device_id: pronto.device_id, nome: pronto.nome, endereco: "https://192.168.0.10" }, { device_id: operando.device_id, nome: "Notebook da copa", endereco: "https://10.0.0.5" }] });
  });
  it("com o rodeio assumido, só vale o computador que manda nele", () => {
    const comanda = computador({ situacao: "OPERANDO" }), reserva = computador({ nome: "Reserva", endereco: "https://192.168.0.11" }), lista = { disponivel: true, computadores: [reserva, comanda] };
    expect(enderecoDoParque(lista, { device_id: comanda.device_id, nome: comanda.nome })).toEqual({ tipo: "INSTALADO", lugares: [{ device_id: comanda.device_id, nome: comanda.nome, endereco: comanda.endereco }] });
    expect(enderecoDoParque({ disponivel: true, computadores: [reserva, { ...comanda, endereco: null }] }, { device_id: comanda.device_id, nome: comanda.nome })).toMatchObject({ tipo: "FALTA", motivo: expect.stringContaining("Notebook da secretaria ainda não informou") });
    // Instalado à mão: a nuvem não sabe o endereço, e a reserva instalada não é quem está no comando.
    expect(enderecoDoParque(lista, { device_id: v7(), nome: null })).toEqual({ tipo: "MANUAL" });
  });
  it("sem nenhum computador, diz o que falta ou segue a instalação à mão", () => {
    expect(enderecoDoParque({ disponivel: true, computadores: [] }, null)).toMatchObject({ tipo: "FALTA", motivo: expect.stringContaining("nenhum foi instalado") });
    expect(enderecoDoParque({ disponivel: true, computadores: [computador({ endereco: null })] }, null)).toMatchObject({ tipo: "FALTA", motivo: expect.stringContaining("ainda não informou") });
    expect(enderecoDoParque({ disponivel: false, computadores: [] }, null)).toEqual({ tipo: "MANUAL" });
  });
});

describe("conferência do computador", () => {
  it("mostra primeiro o que impede e só depois o que pede atenção", () => {
    expect(resumoConferencia({ conferencia: null })).toMatchObject({ ok: false });
    expect(resumoConferencia({ conferencia: [{ item: "REDE", situacao: "OK", detalhe: "Certo." }] })).toEqual({ texto: "Tudo certo na última conferência.", ok: true });
    expect(resumoConferencia({ conferencia: [{ item: "REDE", situacao: "ATENCAO", detalhe: "Sem cabo." }, { item: "DISCO", situacao: "ATENCAO", detalhe: "Pouco." }] })).toEqual({ texto: "Funciona, mas confira: Rede do parque, Espaço em disco.", ok: true });
    expect(resumoConferencia({ conferencia: [{ item: "REDE", situacao: "ATENCAO", detalhe: "Sem cabo." }, { item: "IMPRESSORA", situacao: "FALHA", detalhe: "Não respondeu." }] })).toEqual({ texto: "Precisa resolver antes do rodeio: Impressora.", ok: false });
  });
  it("acha o código que pertence à troca", () => {
    const device_id = v7(), codigo: CodigoInstalacao = { id: v7(), nome: "Reserva", device_id, codigo: "AAAA-BBBB-CCCC", comando: "curl", expira_em: em };
    expect(codigoDaTroca([codigo], device_id)).toBe(codigo); expect(codigoDaTroca([codigo], v7())).toBeNull();
  });
});
