import { asc, eq } from "drizzle-orm";
import { webhooks_gateway } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { prepararBancos } from "./apoio-bancos.js";
import { conversor, creditosDe, criarTesoureiro, TESOUREIRO } from "./apoio-creditos.js";
import { avisarPagamento, iniciarOperacao, RODEIO, TENANT } from "./apoio-operacao.js";
import type { Operacao } from "./apoio-operacao.js";
import { ANA, BENTO, dividir, fechamento } from "./apoio-partes.js";
import type { Dividida } from "./apoio-partes.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>, operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-chuva-devolucao", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterEach(async () => { await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());

/** Dupla de R$ 240,00 com o Pix dividido, com tantas partes pagas antes do rodeio quantas o caso pedir. */
async function comDupla(pagas: 1 | 2) {
  let equipe: Dividida | undefined;
  const op = operacao = await iniciarOperacao(modelo, async (db, cloud) => {
    await criarTesoureiro(db);
    equipe = await dividir(cloud, db, [ANA, BENTO]);
    for (const { id, valor } of equipe.partes.slice(0, pagas)) expect(await avisarPagamento(cloud, id, valor, "PAGO")).toBe("APLICADO");
  });
  if (!equipe) throw new Error("Compra ausente.");
  await op.receber();
  const decidir = async (papel: "SECRETARIA" | "PATRAO", corpo: object) => {
    const resposta = await op.post(`rodeios/${RODEIO}/inscricoes/${equipe?.inscricao_id}/decisao-online`, papel, { client_mutation_id: v7(), device_id: "balcao", ...corpo });
    expect(resposta.statusCode, resposta.body).toBe(201);
  };
  const conversao = conversor(op.hub, op.hub.jwt.sign({ sub: TESOUREIRO, tenant_id: TENANT, rodeio_id: RODEIO }));
  return { op, ...equipe, decidir, conversao };
}
/** Uma parte pela internet e a outra no caixa: a inscrição está inteira, e o código que sobrou ainda pode ser pago. */
async function completadaNoCaixa() {
  const caso = await comDupla(1), [primeira] = caso.partes;
  await caso.decidir("SECRETARIA", { transacao_id: primeira.id, acao: "COMPLETAR", metodo: "DINHEIRO", valor_previsto_centavos: 12_000, sessao_caixa_id: await caso.op.abrirCaixa() });
  return caso;
}
type Caso = Awaited<ReturnType<typeof comDupla>>;
async function converter({ conversao }: Caso, valor_centavos: number) {
  const resposta = await conversao.converter(await conversao.corpo());
  expect(resposta.statusCode, resposta.body).toBe(200);
  expect(resposta.json()).toMatchObject({ inscricoes: 1, creditos: 2, valor_centavos });
}
const conferirCreditos = async ({ op, inscricao_id }: Caso, valores: number[]) => { for (const { db } of [op.local, op.nuvem]) expect((await creditosDe(db, inscricao_id)).map(({ valor_centavos }) => valor_centavos)).toEqual(valores); };
const aMais = async (api: Operacao["hub"]) => { const { avisos, saldo } = await fechamento(api); return { devolver: saldo.a_devolver_centavos, aviso: avisos.find(({ codigo }) => codigo === "PAGAMENTO_A_MAIS")?.valor_centavos ?? null }; };

const porConferir = async (api: Operacao["cloud"]) => (await fechamento(api)).avisos.flatMap(({ codigo, aviso_provedor_id }) => codigo === "PROVEDOR_CONFERIR" ? [aviso_provedor_id] : []);
/** O aviso de estorno é o último que a cobrança recebeu nestes casos. */
const avisoDe = async (op: Operacao, transacaoId: string) => {
  const aviso = (await op.nuvem.db.select().from(webhooks_gateway).where(eq(webhooks_gateway.transacao_id, transacaoId)).orderBy(asc(webhooks_gateway.recebido_em))).at(-1);
  if (!aviso) throw new Error("Aviso ausente.");
  return aviso.id;
};

it("o excedente continua devido depois que a inscrição vira crédito, e some quando é devolvido", async () => {
  const caso = await completadaNoCaixa(), { op, partes: [, segunda] } = caso;
  expect(await avisarPagamento(op.cloud, segunda.id, segunda.valor, "PAGO")).toBe("AGUARDANDO_HUB");
  await op.receber();
  await converter(caso, 24_000);
  await op.sincronizar();
  for (const lado of [op.hub, op.cloud]) expect(await aMais(lado)).toEqual({ devolver: 12_000, aviso: 12_000 });
  await conferirCreditos(caso, [12_000, 12_000]);

  // Devolver só o que passou não mexe no crédito, então não há nada para a tesouraria acertar.
  expect(await avisarPagamento(op.cloud, segunda.id, segunda.valor, "ESTORNADO")).toBe("APLICADO");
  expect(await aMais(op.cloud)).toEqual({ devolver: 0, aviso: null });
}, 60_000);

it("o Pix pago depois da conversão aparece para devolver", async () => {
  const caso = await completadaNoCaixa(), { op, partes: [, segunda] } = caso;
  await converter(caso, 24_000);
  await op.sincronizar();
  expect(await aMais(op.cloud)).toEqual({ devolver: 0, aviso: null });
  expect(await avisarPagamento(op.cloud, segunda.id, segunda.valor, "PAGO")).toBe("APLICADO");
  expect(await aMais(op.cloud)).toEqual({ devolver: 12_000, aviso: 12_000 });
}, 60_000);

it("quem só recebeu de volta o excedente ganha o crédito inteiro", async () => {
  const caso = await completadaNoCaixa(), { op, partes: [, segunda] } = caso;
  await avisarPagamento(op.cloud, segunda.id, segunda.valor, "PAGO");
  await avisarPagamento(op.cloud, segunda.id, segunda.valor, "ESTORNADO");
  await op.receber();
  expect((await caso.conversao.previa()).alertas.join(" ")).not.toContain("estornad");
  await converter(caso, 24_000);
  await op.sincronizar();
  await conferirCreditos(caso, [12_000, 12_000]);
  expect(await op.retrato(op.nuvem)).toEqual(await op.retrato(op.local));
}, 60_000);

it("equipe mantida com uma parte devolvida recebe crédito só do que restou pago", async () => {
  const caso = await comDupla(2), { op, partes: [primeira, segunda] } = caso;
  expect(await avisarPagamento(op.cloud, segunda.id, segunda.valor, "ESTORNADO")).toBe("AGUARDANDO_HUB");
  await op.receber();
  await caso.decidir("PATRAO", { transacao_id: segunda.id, acao: "MANTER", motivo: "Vai acertar a diferença com a patronagem" });
  expect((await caso.conversao.previa()).alertas).toContainEqual(expect.stringContaining("1 inscrição recebe crédito menor"));
  await converter(caso, 12_000);

  // O evento só vale com o valor que o Hub calculou, e nenhum valor inventado passa.
  const eventos = await op.pendentes(), evento = eventos.find(({ event_type }) => event_type === "CREDITOS_CHUVA_CONVERTIDOS_PIN");
  if (!evento) throw new Error("Evento ausente.");
  const antes = eventos.filter(({ seq }) => seq < evento.seq);
  if (antes.length) expect((await op.enviar(antes)).statusCode).toBe(200);
  for (const parciais of [[], [{ inscricao_id: caso.inscricao_id, valor_centavos: 24_000 }], [{ inscricao_id: caso.inscricao_id, valor_centavos: 11_999 }], [{ inscricao_id: v7(), valor_centavos: 12_000 }]])
    expect((await op.enviar([{ ...evento, payload: { ...evento.payload, parciais } }])).statusCode, JSON.stringify(parciais)).toBe(409);
  // A nuvem pode já saber de outra devolução que o Hub não viu: vale o que foi assinado, e a diferença fica para conferir.
  expect(await avisarPagamento(op.cloud, primeira.id, primeira.valor, "ESTORNADO")).toBe("AGUARDANDO_HUB");
  expect((await op.enviar([evento])).statusCode).toBe(200);
  await conferirCreditos(caso, [6_000, 6_000]);
  // Só o estorno que o Hub não conhecia pede conferência; o outro já saiu do crédito.
  expect(await porConferir(op.cloud)).toEqual([await avisoDe(op, primeira.id)]);
}, 60_000);

it("devolução que a nuvem recebe antes de saber da conversão aparece no fechamento até a tesouraria dar baixa", async () => {
  const caso = await comDupla(2), { op, partes: [, segunda] } = caso;
  await converter(caso, 24_000);
  expect(await avisarPagamento(op.cloud, segunda.id, segunda.valor, "ESTORNADO")).toBe("AGUARDANDO_HUB");
  const aviso = await avisoDe(op, segunda.id);
  const baixar = () => op.cloud.inject({ method: "POST", url: `/api/v1/relatorios/rodeios/${RODEIO}/fechamento-financeiro/avisos/${aviso}/conferir`, payload: { client_mutation_id: v7(), motivo: "Dupla devolve o crédito no próximo rodeio" },
    headers: { authorization: `Bearer ${op.cloud.jwt.sign({ sub: TESOUREIRO, tenant_id: TENANT, rodeio_id: RODEIO })}` } });
  // Antes de a conversão chegar, a decisão ainda é do Hub.
  expect(await porConferir(op.cloud)).toEqual([]);
  expect((await baixar()).statusCode).toBe(404);

  await op.sincronizar();
  await conferirCreditos(caso, [12_000, 12_000]);
  expect((await fechamento(op.cloud))).toMatchObject({ situacao: "CONFERIR", avisos: [{ codigo: "PROVEDOR_CONFERIR", exige_acao: true, valor_centavos: segunda.valor, inscricoes: [caso.codigo], aviso_provedor_id: aviso }] });
  expect((await baixar()).statusCode).toBe(200);
  expect(await porConferir(op.cloud)).toEqual([]);
  expect((await baixar()).statusCode).toBe(409);
}, 60_000);

it("crédito parcial fecha a conta sem sobra nem falta", async () => {
  const caso = await comDupla(2), { op, partes: [, segunda] } = caso;
  await avisarPagamento(op.cloud, segunda.id, segunda.valor, "ESTORNADO");
  await op.receber();
  await caso.decidir("PATRAO", { transacao_id: segunda.id, acao: "MANTER", motivo: "Vai acertar a diferença com a patronagem" });
  await converter(caso, 12_000);
  await op.sincronizar();
  for (const lado of [op.hub, op.cloud]) expect(await aMais(lado)).toEqual({ devolver: 0, aviso: null });
  expect(await op.nuvem.db.select().from(webhooks_gateway).where(eq(webhooks_gateway.situacao, "CONFERIR"))).toEqual([]);
}, 60_000);

it("devolução de um pedaço do pagamento diminui o crédito e continua para a tesouraria conferir", async () => {
  const caso = await comDupla(2), { op, partes: [, segunda] } = caso;
  const antes = (await fechamento(op.cloud)).saldo.realizado_centavos;
  expect(await avisarPagamento(op.cloud, segunda.id, segunda.valor, "CONFERIR", 5_000)).toBe("CONFERIR");
  await op.receber();
  expect(await op.retrato(op.nuvem)).toEqual(await op.retrato(op.local));
  // O saldo já desconta a parte da entidade, igual nos dois lados e antes de qualquer baixa.
  const saiu = Math.round(12_000 * 5_000 / segunda.valor);
  for (const lado of [op.hub, op.cloud]) expect((await fechamento(lado)).saldo.realizado_centavos).toBe(antes - saiu);
  // A equipe continua paga e na prova: devolver um pedaço por acordo não é deixar de pagar.
  expect((await fechamento(op.hub)).avisos.map(({ codigo }) => codigo)).not.toContain("ESTORNO_SEM_DECISAO");
  const restou = 12_000 + Math.min(12_000, segunda.valor - 5_000);
  expect((await caso.conversao.previa()).alertas).toContainEqual(expect.stringContaining("1 inscrição recebe crédito menor"));
  await converter(caso, restou);
  await op.sincronizar();
  await conferirCreditos(caso, [Math.ceil(restou / 2), Math.floor(restou / 2)]);
  for (const lado of [op.hub, op.cloud]) expect(await aMais(lado)).toEqual({ devolver: 0, aviso: null });
}, 60_000);
