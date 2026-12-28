import { and, asc, eq } from "drizzle-orm";
import { cobrancaPublicaSchema, rodeioPublicoSchema, TERMO_INSCRICAO } from "@gestao-campeira/contracts";
import { cobrancas_online, inscricoes, modalidades, openDatabase, rodeios, transacoes_financeiras } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { criarApi } from "../src/app.js";
import { prepararBancos } from "./apoio-bancos.js";
import { avisarPagamento, DUPLA, INDIVIDUAL, RODEIO, SEGREDO_WEBHOOK, SLUG } from "./apoio-operacao.js";

const taxas = { pix: { fixoCentavos: 199, percentualBps: 0 }, cartao: { fixoCentavos: 49, percentualBps: 299 }, cartao_parcelado: { fixoCentavos: 49, percentualBps: 349 } };
let modelo: Awaited<ReturnType<typeof prepararBancos>>, copia: Awaited<ReturnType<typeof modelo.copiar>>, api: Awaited<ReturnType<typeof criarApi>>, banco: Awaited<ReturnType<typeof openDatabase>>;
const dia = (dias: number) => new Date(Date.now() + dias * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => { modelo = await prepararBancos("camp-facilitado", { "cloud.db": "demonstracao" }); }, 40_000);
afterAll(() => modelo.apagar());
beforeEach(async () => {
  copia = await modelo.copiar();
  const databaseUrl = copia.url("cloud.db");
  banco = await openDatabase({ url: databaseUrl });
  await banco.db.update(rodeios).set({ data_inicio: dia(100), data_fim: dia(102), pix_dividido: 1, pix_parcelas_max: 3, cartao_parcelas_max: 6 }).where(eq(rodeios.id, RODEIO));
  api = await criarApi({ jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", databaseUrl, pagamentos: [{ provedor: "SANDBOX", segredoWebhook: SEGREDO_WEBHOOK, taxas }] });
}, 40_000);
afterEach(async () => { banco.client.close(); await api.close(); await copia.apagar(); });

const ANA = { cpf: "52998224725", nome: "Ana Prates" }, BENTO = { cpf: "39053344705", nome: "Bento Dorneles" };
const membro = (pessoa: typeof ANA) => ({ ...pessoa, data_nascimento: "1990-05-10", genero: "M" });
const dividir = { forma: "PIX_DIVIDIDO", demais_pagadores: [BENTO] };
const pedido = (mudancas: object = {}) => ({ client_mutation_id: v7(), modalidade_id: DUPLA, membros: [membro(ANA), membro(BENTO)], metodo: "PIX", pagador: ANA, termo_aceite_versao: TERMO_INSCRICAO.versao, ciente_sem_reembolso: true, ...mudancas });
const comprar = (corpo: object) => api.inject({ method: "POST", url: `/api/v1/publico/rodeios/${SLUG}/checkout`, payload: corpo });
const criar = async (mudancas: object = {}) => { const resposta = await comprar(pedido(mudancas)); expect(resposta.statusCode, resposta.body).toBe(201); return cobrancaPublicaSchema.parse(resposta.json()); };
const consultar = async (id: string) => cobrancaPublicaSchema.parse((await api.inject({ method: "GET", url: `/api/v1/publico/rodeios/${SLUG}/cobrancas/${id}` })).json());
const preco = async (id = DUPLA) => {
  const lido = rodeioPublicoSchema.parse((await api.inject({ method: "GET", url: `/api/v1/publico/rodeios/${SLUG}` })).json()).modalidades.find((item) => item.id === id)?.preco;
  if (!lido) throw new Error("Modalidade ausente.");
  return lido;
};
const partesDe = (inscricaoId: string) => banco.db.select().from(transacoes_financeiras).where(and(eq(transacoes_financeiras.inscricao_id, inscricaoId), eq(transacoes_financeiras.tipo, "INSCRICAO"))).orderBy(asc(transacoes_financeiras.parcela_numero));
const statusDe = async (id: string) => (await banco.db.select().from(inscricoes).where(eq(inscricoes.id, id)))[0]?.status_pagamento;
const soma = (valores: readonly number[]) => valores.reduce((total, valor) => total + valor, 0);

it("divide o Pix pela equipe e só inscreve quando todos pagam", async () => {
  const oferta = (await preco()).pix_dividido?.valores_centavos ?? [];
  const corpo = pedido({ plano: dividir, valor_previsto_centavos: soma(oferta) }), resposta = await comprar(corpo);
  expect(resposta.statusCode, resposta.body).toBe(201);
  const cobranca = cobrancaPublicaSchema.parse(resposta.json());
  expect(cobranca).toMatchObject({ forma: "PIX_DIVIDIDO", situacao: "AGUARDANDO_PAGAMENTO", valor_inscricao_centavos: 24_000, valor_total_centavos: soma(oferta) });
  expect(cobranca.partes.map(({ valor_total_centavos }) => valor_total_centavos)).toEqual(oferta);
  expect(new Set(cobranca.partes.map(({ pix_copia_e_cola }) => pix_copia_e_cola)).size).toBe(2);
  // Quem paga não fica guardado, nem aparece na página pública.
  expect(resposta.body).not.toContain(BENTO.cpf);
  expect((await comprar(corpo)).json()).toEqual(resposta.json());

  const [primeira, segunda] = await partesDe(cobranca.inscricao_id);
  if (!primeira || !segunda) throw new Error("Partes ausentes.");
  expect(soma([primeira, segunda].map(({ valor_liquido_ctg_centavos }) => valor_liquido_ctg_centavos))).toBe(24_000);
  expect(await avisarPagamento(api, segunda.id, segunda.valor_bruto_centavos, "PAGO")).toBe("APLICADO");
  expect(await avisarPagamento(api, segunda.id, segunda.valor_bruto_centavos, "PAGO")).toBe("IGNORADO");
  expect(await statusDe(cobranca.inscricao_id)).toBe("PARCIAL");
  expect(await consultar(cobranca.inscricao_id)).toMatchObject({ situacao: "PAGA_EM_PARTE", partes: [{ numero: 1, situacao: "AGUARDANDO_PAGAMENTO" }, { numero: 2, situacao: "PAGA", pix_copia_e_cola: null }] });
  expect(await avisarPagamento(api, primeira.id, primeira.valor_bruto_centavos, "PAGO")).toBe("APLICADO");
  expect(await consultar(cobranca.inscricao_id)).toMatchObject({ situacao: "PAGA" });

  // Devolver uma parte tira a inscrição de paga sem mexer na outra.
  expect(await avisarPagamento(api, primeira.id, primeira.valor_bruto_centavos, "ESTORNADO")).toBe("APLICADO");
  expect(await statusDe(cobranca.inscricao_id)).toBe("PARCIAL");
  expect((await partesDe(cobranca.inscricao_id)).map(({ status }) => status)).toEqual(["ESTORNADO", "PAGO"]);
});

it("parcela o Pix por mês e some com a opção que não termina antes do rodeio", async () => {
  expect((await preco()).pix_parcelado.map(({ parcelas }) => parcelas.length)).toEqual([2, 3]);
  const cobranca = await criar({ plano: { forma: "PIX_PARCELADO", parcelas: 3 } }), vencimentos = cobranca.partes.map(({ vence_em }) => vence_em);
  expect(vencimentos).toHaveLength(3);
  expect([...vencimentos].sort()).toEqual(vencimentos); expect(new Set(vencimentos).size).toBe(3);
  expect((vencimentos.at(-1) ?? "") < dia(100)).toBe(true);
  // Atrasar ou perder uma parcela não apaga o que já entrou.
  const [primeira, segunda] = await partesDe(cobranca.inscricao_id);
  if (!primeira || !segunda) throw new Error("Parcelas ausentes.");
  await avisarPagamento(api, primeira.id, primeira.valor_bruto_centavos, "PAGO");
  await avisarPagamento(api, segunda.id, segunda.valor_bruto_centavos, "CANCELADO");
  expect(await consultar(cobranca.inscricao_id)).toMatchObject({ situacao: "PAGA_EM_PARTE", partes: [{ situacao: "PAGA" }, { situacao: "CANCELADA" }, { situacao: "AGUARDANDO_PAGAMENTO" }] });

  await banco.db.update(rodeios).set({ data_inicio: dia(20), data_fim: dia(22) }).where(eq(rodeios.id, RODEIO));
  expect((await preco()).pix_parcelado).toEqual([]);
  expect((await comprar(pedido({ plano: { forma: "PIX_PARCELADO", parcelas: 2 } }))).statusCode).toBe(409);
});

it("parcela no cartão com parcelas iguais e separa o que ainda não caiu na conta", async () => {
  const oferta = (await preco()).cartao_parcelado;
  expect(oferta.map(({ parcelas }) => parcelas)).toEqual([2, 3, 4, 5, 6]);
  const seis = oferta.at(-1);
  const cobranca = await criar({ metodo: "CARTAO_CREDITO", plano: { forma: "CARTAO_PARCELADO", parcelas: 6 }, valor_previsto_centavos: seis?.total_centavos });
  expect(cobranca).toMatchObject({ forma: "CARTAO_PARCELADO", valor_total_centavos: seis?.total_centavos, partes: [{ numero: 1, parcelas: 6 }] });
  expect(cobranca.partes).toHaveLength(1);
  const parcelas = await partesDe(cobranca.inscricao_id);
  expect(parcelas).toHaveLength(6);
  expect(soma(parcelas.map(({ valor_liquido_ctg_centavos }) => valor_liquido_ctg_centavos))).toBeGreaterThanOrEqual(24_000);
  for (const [indice, { id, valor_bruto_centavos }] of parcelas.entries()) {
    expect(await avisarPagamento(api, id, valor_bruto_centavos, "PAGO")).toBe("APLICADO");
    expect(await statusDe(cobranca.inscricao_id)).toBe(indice === 5 ? "PAGO" : "PARCIAL");
  }
  expect((await partesDe(cobranca.inscricao_id)).every(({ disponivel_em }) => disponivel_em === null)).toBe(true);
});

it("recusa a forma que o rodeio não oferece, sem gravar inscrição", async () => {
  const antes = (await banco.db.select().from(inscricoes)).length;
  await banco.db.update(rodeios).set({ pix_dividido: 0, pix_parcelas_max: 1, cartao_parcelas_max: 1 }).where(eq(rodeios.id, RODEIO));
  expect(await preco()).toMatchObject({ pix_dividido: null, pix_parcelado: [], cartao_parcelado: [] });
  for (const mudanca of [{ plano: dividir }, { plano: { forma: "PIX_PARCELADO", parcelas: 2 } }, { metodo: "CARTAO_CREDITO", plano: { forma: "CARTAO_PARCELADO", parcelas: 2 } }]) expect((await comprar(pedido(mudanca))).statusCode).toBe(409);
  expect(await banco.db.select().from(inscricoes)).toHaveLength(antes);
  expect((await preco(INDIVIDUAL)).pix_dividido).toBeNull();
});

it("cobra o preço do lote em vigor e recusa a compra feita com o preço do lote que virou", async () => {
  const lotes = (primeiro: string) => banco.db.update(modalidades).set({ lotes_json: JSON.stringify([{ ate: primeiro, valor_centavos: 20_000 }, { ate: dia(60), valor_centavos: 22_000 }]) }).where(eq(modalidades.id, DUPLA));
  await lotes(dia(5));
  const visto = await preco();
  expect(visto).toMatchObject({ inscricao_centavos: 20_000, lote: { ate: dia(5), proximo_centavos: 22_000 } });
  const valor_previsto_centavos = visto.total_pix_centavos ?? 0, antiga = await criar({ valor_previsto_centavos });
  expect(antiga.valor_inscricao_centavos).toBe(20_000);
  await lotes(dia(-2));
  const vencida = await comprar(pedido({ membros: [membro({ cpf: "11144477735", nome: "Caio" }), membro({ cpf: "15350946056", nome: "Davi" })], valor_previsto_centavos }));
  expect(vencida.statusCode, vencida.body).toBe(409);
  expect(vencida.json().erro).toContain("mudou");
  // Quem comprou no lote antigo continua devendo o preço que aceitou.
  expect((await consultar(antiga.inscricao_id)).valor_inscricao_centavos).toBe(20_000);
  expect((await banco.db.select().from(cobrancas_online).where(eq(cobrancas_online.inscricao_id, antiga.inscricao_id)))).toHaveLength(1);
});
