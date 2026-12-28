import { afterEach, expect, it, vi } from "vitest";
import { v7 } from "uuid";
import { TERMO_INSCRICAO, TERMO_RESPONSAVEL, cpfSchema, dateCivilSchema, membrosParaRodeioSchema, preFilaSchema, rodeioPublicoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { RodeioPublico } from "@gestao-campeira/contracts";
import { cpfFormatado, faixaDaCategoria, idadeNoRodeio, integranteVazio, lerDataDigitada, montarEquipe, mostrarData } from "../src/lib/balcao-secretaria";
import { categoriaDoFormulario } from "../src/lib/portal";
import * as leve from "../public/pre-fila.js";
import type { Integrante, Rascunho } from "../public/pre-fila.js";

// A página leve repete regras do balcão sem carregar as bibliotecas dele. Estes testes seguram as duas iguais.
const ANA = "52998224725", BENTO = "11144477735", MAE = "39053344705", INICIO = "2027-01-15";
const preco = (balcao: number) => ({ inscricao_centavos: balcao, total_pix_centavos: balcao + 199, total_cartao_centavos: null, balcao_centavos: balcao, lote: null, pix_dividido: null, pix_parcelado: [], cartao_parcelado: [] });
const base = { tipo_motor: "TIRO_DE_LACO", tamanho_equipe: 1, porteira_aberta: true, preco: preco(12_000), recompra: null, categorias: [] };
const categoria = (dados: object) => ({ id: v7(), nome: "Livre", idade_min: null, idade_max: null, genero: null, exige_responsavel_menor: false, preco: preco(9000), ...dados });
const vaca = categoria({ nome: "Vaca Parada", idade_min: 5, idade_max: 12, exige_responsavel_menor: true, preco: preco(3000) });
const individual = { ...base, id: v7(), nome: "Individual" }, dupla = { ...base, id: v7(), nome: "Laço Dupla", tamanho_equipe: 2 };
const porCategoria = { ...base, id: v7(), nome: "Categorias", categorias: [vaca, categoria({ nome: "Prenda", genero: "F" }), categoria({ nome: "Veterano", idade_min: 60 }), categoria({})] };
const rodeio: RodeioPublico = rodeioPublicoSchema.parse({
  nome: "38º Rodeio", slug: "38-rodeio", entidade: "CTG Teste", local_parque: "Parque", cidade: "Santo Ângelo", uf: "RS", data_inicio: INICIO, data_fim: "2027-01-17", status: "INSCRICOES_ABERTAS", inscricoes_abertas: true, termo: TERMO_INSCRICAO,
  pagamento_online: { disponivel: true, demonstracao: true, cartao: false, motivo_bloqueio_cartao: null, dias_ate_inicio: 24, provedor: "SANDBOX", exige_email: false, cartao_vezes_na_pagina: null }, modalidades: [individual, dupla, porCategoria],
});
const responsavel = { nome: " Rosa Prates ", cpf: MAE, telefone: " 55 9999-0000 ", mascarar: true, aceite_em: "2026-12-22T12:00:00.000Z" };
const pessoa = (dados: Partial<Integrante> = {}): Integrante => ({ ...leve.integranteVazio(), cpf: ANA, nome: " Ana Prates ", nascimento: "1990-05-10", ...dados });
const rascunho = (dados: Partial<Rascunho> = {}): Rascunho => ({ modalidadeId: individual.id, categoriaId: "", integrantes: [pessoa()], aceitouTermo: true, ...dados });
/** O mesmo rascunho montado pela regra do balcão e do portal. */
function peloPortal({ modalidadeId, categoriaId, integrantes }: Rascunho) {
  const modalidade = rodeio.modalidades.find(({ id }) => id === modalidadeId) ?? null;
  return montarEquipe({ modalidade: modalidade && { id: modalidade.id, categorias: modalidade.categorias.map(categoriaDoFormulario) }, categoriaId, parcerias: [], dataInicio: INICIO, pelaInternet: true,
    integrantes: integrantes.map(({ genero, ...dados }) => ({ ...integranteVazio(), ...dados, genero: genero === "M" || genero === "F" ? genero : "" })) });
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("aponta as mesmas faltas e monta a mesma equipe que o portal, em todas as combinações de cadastro", () => {
  const cpfs = ["", "123", "11111111111", "52998224724", ANA], nascimentos = ["", "31/02/2010", "15/0", "2030-01-01", "2017-06-01", "2009-01-15", "2009-01-16", "1960-01-01", "1990-05-10"];
  const responsaveis = [leve.integranteVazio().responsavel, { ...responsavel, cpf: ANA }, { ...responsavel, aceite_em: null }, responsavel];
  let completas = 0, conferidas = 0;
  for (const categoriaId of ["", ...porCategoria.categorias.map(({ id }) => id)]) for (const cpf of cpfs) for (const nome of ["", " Ana Prates "]) for (const nascimento of nascimentos) for (const genero of ["", "M", "F"]) for (const quem of responsaveis) for (const modalidadeId of [individual.id, porCategoria.id]) {
    const caso = rascunho({ modalidadeId, categoriaId, integrantes: [pessoa({ cpf, nome, nascimento, genero, cavalo: genero ? " Tordilho " : "", responsavel: { ...quem } })] });
    const daPagina = leve.montarPreFila(rodeio, caso, TERMO_RESPONSAVEL.versao), doPortal = peloPortal(caso);
    conferidas++;
    if (JSON.stringify(daPagina.faltas) !== JSON.stringify(doPortal.faltas)) expect({ caso, faltas: daPagina.faltas }).toEqual({ caso, faltas: doPortal.faltas });
    if (!doPortal.corpo) { if (daPagina.corpo) expect(daPagina.corpo).toBeNull(); continue; }
    completas++;
    expect(daPagina.corpo).toEqual({ ...doPortal.corpo, termo_aceite_versao: TERMO_INSCRICAO.versao });
    const { membros } = preFilaSchema.parse({ ...daPagina.corpo, client_mutation_id: leve.novoIdentificador() });
    membrosParaRodeioSchema({ dataInicio: INICIO, exigeIdade: true, exigeResponsavel: categoriaId === vaca.id && modalidadeId === porCategoria.id, tamanhoEquipe: 1, permiteTurboSimplificado: false }).parse(membros);
  }
  expect(conferidas).toBeGreaterThan(10_000); expect(completas).toBeGreaterThan(50);
});

it("confere a equipe inteira: parceiro repetido, menor em prova livre, prova não escolhida e termo", () => {
  const menor = pessoa({ cpf: BENTO, nome: "Bento", nascimento: "2012-03-01" });
  for (const caso of [rascunho({ modalidadeId: "" }), rascunho({ modalidadeId: dupla.id, integrantes: [pessoa(), pessoa()] }), rascunho({ modalidadeId: dupla.id, integrantes: [pessoa({ nome: "" }), menor] }), rascunho({ modalidadeId: dupla.id, integrantes: [pessoa(), { ...menor, responsavel }] })])
    expect(leve.montarPreFila(rodeio, caso, TERMO_RESPONSAVEL.versao).faltas).toEqual(peloPortal(caso).faltas);
  expect(leve.montarPreFila(rodeio, rascunho({ aceitouTermo: false }), "1")).toEqual({ faltas: ["Leia e aceite o termo de inscrição."], corpo: null });
});

it("lê CPF, data, idade e faixa igual ao balcão", () => {
  for (const cpf of [ANA, BENTO, MAE, "86288366757", "15350946056", "12345678909", "00000000000", "52998224720", "5299822472", "12345678900", "00000000191"]) expect(leve.cpfValido(cpf), cpf).toBe(cpfSchema.safeParse(cpf).success);
  for (const texto of ["", "1", "0103", "01/03/2012", "29022012", "29022013", "31129999", "01/03/20129", "abc"]) { expect(leve.lerData(texto), texto).toBe(lerDataDigitada(texto)); expect(leve.mostrarData(leve.lerData(texto))).toBe(mostrarData(lerDataDigitada(texto))); }
  for (const data of ["2012-02-29", "2013-02-29", "2013-13-01", "13-01-01", ""]) expect(leve.dataCivil(data), data).toBe(dateCivilSchema.safeParse(data).success);
  for (const nascimento of ["2009-01-14", "2009-01-15", "2009-01-16", "2027-01-15", "2027-01-16", "01/02", ""]) expect(leve.idadeNoRodeio(nascimento, INICIO), nascimento).toBe(idadeNoRodeio({ ...integranteVazio(), nascimento }, INICIO));
  for (const parte of ["", "529", "5299", "529982247", ANA]) expect(leve.cpfFormatado(parte)).toBe(cpfFormatado(parte));
  for (const item of [{ idade_min: null, idade_max: null }, { idade_min: 5, idade_max: null }, { idade_min: null, idade_max: 12 }, { idade_min: 5, idade_max: 12 }]) expect(leve.faixa(item)).toBe(faixaDaCategoria(item));
});

it("cria identificadores UUIDv7 válidos, em ordem de hora e sem repetir", () => {
  const criados = Array.from({ length: 500 }, () => leve.novoIdentificador());
  for (const id of criados) expect(uuidV7Schema.safeParse(id).success, id).toBe(true);
  expect(new Set(criados).size).toBe(500);
  expect(leve.novoIdentificador(1_700_000_000_000) < leve.novoIdentificador(1_700_000_000_001)).toBe(true);
  expect(uuidV7Schema.safeParse(leve.novoIdentificador(1_700_000_000_000, new Uint8Array(16).fill(255))).success).toBe(true);
  expect(uuidV7Schema.safeParse(leve.novoIdentificador(1_700_000_000_000, new Uint8Array(16))).success).toBe(true);
});

it("mostra o preço do balcão e explica quando não dá para gerar código", () => {
  const [primeira, , comCategorias] = rodeio.modalidades;
  if (!primeira || !comCategorias) throw new Error("rodeio de teste incompleto");
  expect(leve.valorNoBalcao(primeira, "")).toBe(12_000); expect(leve.valorNoBalcao(comCategorias, vaca.id)).toBe(3000); expect(leve.reais(3000).replace(/\s/g, " ")).toBe("R$ 30,00");
  expect(leve.motivoFechado(rodeio)).toBeNull(); expect(leve.motivoFechado({ ...rodeio, status: "EM_ANDAMENTO" })).toBeNull();
  expect(leve.motivoFechado({ ...rodeio, status: "ENCERRADO" })).toContain("terminaram"); expect(leve.motivoFechado({ ...rodeio, status: "CANCELADO_CHUVA" })).toContain("chuva");
  expect(leve.motivoFechado({ ...rodeio, modalidades: rodeio.modalidades.map((item) => ({ ...item, porteira_aberta: false })) })).toContain("Nenhuma prova");
});

it("separa recusa de falta de resposta e insiste sempre com o mesmo pedido", async () => {
  const corpo = { client_mutation_id: v7() }, enviados: unknown[] = [], respostas: (() => Response)[] = [];
  vi.stubGlobal("fetch", async (_endereco: string, opcoes: RequestInit) => { enviados.push(opcoes.body); const proxima = respostas.shift(); if (!proxima) throw new TypeError("sem rede"); return proxima(); });
  const json = (status: number, dados: unknown) => () => new Response(JSON.stringify(dados), { status }), pedir = () => leve.enviar("https://nuvem.test/pre-fila", corpo);
  respostas.push(json(201, { codigo_curto: "K9P4", expira_em: "2027-01-15T22:00:00.000Z" })); expect(await pedir()).toMatchObject({ tipo: "CONFIRMADO", dados: { codigo_curto: "K9P4" } });
  respostas.push(json(201, { codigo_curto: "O0I1" })); expect(await pedir()).toMatchObject({ tipo: "INCERTO" });
  respostas.push(json(409, { erro: "Porteira fechada." })); expect(await pedir()).toEqual({ tipo: "RECUSADO", mensagem: "Porteira fechada." });
  for (const status of [408, 429, 500, 503]) { respostas.push(json(status, {})); expect((await pedir()).tipo, String(status)).toBe("INCERTO"); }
  expect(await pedir()).toMatchObject({ tipo: "INCERTO", mensagem: "Sem resposta do serviço. Confira a internet do aparelho." });
  enviados.length = 0; respostas.push(json(503, {}), json(503, {}), json(201, { codigo_curto: "K9P4", expira_em: "2027-01-15T22:00:00.000Z" }));
  expect(await leve.insistir(pedir, [1, 1, 1])).toMatchObject({ tipo: "CONFIRMADO" }); expect(enviados).toEqual(Array.from({ length: 3 }, () => JSON.stringify(corpo)));
});

it("guarda no aparelho só código, validade, prova e valor, e esquece o que venceu", () => {
  const dados = new Map<string, string>(), armario = { getItem: (chave: string) => dados.get(chave) ?? null, setItem: (chave: string, valor: string) => { dados.set(chave, valor); } };
  const agora = Date.parse("2027-01-15T12:00:00Z"), item = (codigo: string, hora: string) => ({ codigo, expira_em: `2027-01-15T${hora}:00.000Z`, prova: "Laço Dupla", valor_centavos: 12_000 });
  leve.guardarCodigo(armario, "rodeio", item("A7K2", "12:30"), agora); leve.guardarCodigo(armario, "rodeio", item("M4P9", "20:00"), agora);
  expect(leve.codigosGuardados(armario, "rodeio", agora).map(({ codigo }) => codigo)).toEqual(["M4P9", "A7K2"]); expect(leve.codigosGuardados(armario, "outro", agora)).toEqual([]);
  expect(leve.codigosGuardados(armario, "rodeio", agora + 3_600_000).map(({ codigo }) => codigo)).toEqual(["M4P9"]);
  expect([...dados.values()].flatMap((valor): string[] => JSON.parse(valor).flatMap(Object.keys)).filter((campo, indice, todos) => todos.indexOf(campo) === indice)).toEqual(["codigo", "expira_em", "prova", "valor_centavos"]);
  for (const estragado of ["{", "null", '"texto"', '[{"codigo":1}]', "[null]"]) { dados.set("gestaocampeira:pre-fila:rodeio", estragado); expect(leve.codigosGuardados(armario, "rodeio", agora)).toEqual([]); }
  expect(leve.guardarCodigo({ getItem: () => null, setItem: () => { throw new Error("cheio"); } }, "rodeio", item("T8R3", "20:00"), agora)).toHaveLength(1);
});
