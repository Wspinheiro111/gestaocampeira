import { and, asc, eq } from "drizzle-orm";
import { cobrancaPublicaSchema, fechamentoFinanceiroSchema, pendenciaOnlineSchema, TERMO_INSCRICAO } from "@gestao-campeira/contracts";
import { inscricoes, rodeios, transacoes_financeiras } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { prepararBancos } from "./apoio-bancos.js";
import { criarTesoureiro, TESOUREIRO } from "./apoio-creditos.js";
import { avisarPagamento, DUPLA, iniciarOperacao, RODEIO, SLUG, TENANT } from "./apoio-operacao.js";
import type { Banco, Operacao } from "./apoio-operacao.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>, operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-partes", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterEach(async () => { await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());

type Parte = { id: string; valor: number };
type Dividida = { inscricao_id: string; codigo: string; partes: [Parte, Parte] };
const motivo = "A equipe desistiu de correr no dia da prova";
const pessoa = (cpf: string, nome: string) => ({ cpf, nome, data_nascimento: "1990-05-10", genero: "M" });
const ANA = pessoa("52998224725", "Ana Prates"), BENTO = pessoa("39053344705", "Bento Dorneles"), CAIO = pessoa("11144477735", "Caio Rolim"), DAVI = pessoa("15350946056", "Davi Rosa");

async function dividir(cloud: Operacao["cloud"], db: Banco["db"], equipe: [typeof ANA, typeof ANA]): Promise<Dividida> {
  await db.update(rodeios).set({ pix_dividido: 1 }).where(eq(rodeios.id, RODEIO));
  const [primeiro, segundo] = equipe.map(({ nome, cpf }) => ({ nome, cpf }));
  const resposta = await cloud.inject({ method: "POST", url: `/api/v1/publico/rodeios/${SLUG}/checkout`, payload: { client_mutation_id: v7(), modalidade_id: DUPLA, membros: equipe, metodo: "PIX", pagador: primeiro, plano: { forma: "PIX_DIVIDIDO", demais_pagadores: [segundo] }, termo_aceite_versao: TERMO_INSCRICAO.versao, ciente_sem_reembolso: true } });
  expect(resposta.statusCode, resposta.body).toBe(201);
  const { inscricao_id, codigo_formacao: codigo } = cobrancaPublicaSchema.parse(resposta.json());
  const [a, b] = await db.select().from(transacoes_financeiras).where(eq(transacoes_financeiras.inscricao_id, inscricao_id)).orderBy(asc(transacoes_financeiras.parcela_numero));
  if (!a || !b) throw new Error("Partes ausentes.");
  return { inscricao_id, codigo, partes: [{ id: a.id, valor: a.valor_bruto_centavos }, { id: b.id, valor: b.valor_bruto_centavos }] };
}
const listar = async ({ get }: Operacao) => { const resposta = await get(`rodeios/${RODEIO}/inscricoes/online-pendentes`, "SECRETARIA"); expect(resposta.statusCode, resposta.body).toBe(200); return z.object({ pendentes: z.array(pendenciaOnlineSchema) }).parse(resposta.json()).pendentes; };
const decidir = ({ post }: Operacao, id: string, corpo: object) => post(`rodeios/${RODEIO}/inscricoes/${id}/decisao-online`, "SECRETARIA", { client_mutation_id: v7(), device_id: "balcao", ...corpo });
const conferirEspelho = async ({ local, nuvem, retrato }: Operacao) => { expect(await retrato(nuvem)).toEqual(await retrato(local)); };
const fechamento = async (api: Operacao["hub"]) => {
  const token = api.jwt.sign({ sub: TESOUREIRO, tenant_id: TENANT, rodeio_id: RODEIO });
  const resposta = await api.inject({ method: "GET", url: `/api/v1/relatorios/rodeios/${RODEIO}/fechamento-financeiro`, headers: { authorization: `Bearer ${token}` } });
  expect(resposta.statusCode, resposta.body).toBe(200);
  return fechamentoFinanceiroSchema.parse(resposta.json());
};
const situacaoPublica = async ({ cloud }: Operacao, id: string) => cobrancaPublicaSchema.parse((await cloud.inject({ method: "GET", url: `/api/v1/publico/rodeios/${SLUG}/cobrancas/${id}` })).json()).situacao;

it("recebe no caixa o que faltou, devolve a quem desistiu e o fechamento bate nos dois lados", async () => {
  let falta: Dividida | undefined, desiste: Dividida | undefined;
  const op = operacao = await iniciarOperacao(modelo, async (db, cloud) => {
    await criarTesoureiro(db);
    falta = await dividir(cloud, db, [ANA, BENTO]); desiste = await dividir(cloud, db, [CAIO, DAVI]);
    for (const { partes: [primeira] } of [falta, desiste]) expect(await avisarPagamento(cloud, primeira.id, primeira.valor, "PAGO")).toBe("APLICADO");
  });
  if (!falta || !desiste) throw new Error("Compras ausentes.");
  const { cloud, hub, local, nuvem, sincronizar, receber, abrirCaixa, post } = op;
  // O diário começa pelo que entrou antes do início: daqui em diante só vem o que for novo.
  await receber();
  const lista = await listar(op), pendencia = lista.find(({ inscricao_id }) => inscricao_id === falta?.inscricao_id);
  expect(lista.map(({ codigo_formacao }) => codigo_formacao).sort()).toEqual([falta.codigo, desiste.codigo].sort());
  expect(pendencia).toMatchObject({ situacao: "PAGAMENTO_EM_PARTE", acoes: ["COMPLETAR", "DEVOLVER"], falta_centavos: 12_000, partes: { pagas: 1, total: 2 }, valor_inscricao_centavos: 24_000 });
  const transacao_id = pendencia?.transacao_id ?? "";

  // Sem receber a diferença a equipe não entra, e nem o valor nem o turno podem ser inventados.
  expect((await decidir(op, falta.inscricao_id, { transacao_id, acao: "INCLUIR" })).statusCode).toBe(409);
  const completar = { transacao_id, acao: "COMPLETAR", metodo: "DINHEIRO", valor_previsto_centavos: 12_000 };
  expect((await decidir(op, falta.inscricao_id, { ...completar, sessao_caixa_id: v7() })).statusCode).toBeGreaterThanOrEqual(400);
  const sessao_caixa_id = await abrirCaixa();
  expect((await decidir(op, falta.inscricao_id, { ...completar, sessao_caixa_id, valor_previsto_centavos: 11_999 })).statusCode).toBe(409);
  const pedido = { client_mutation_id: v7(), device_id: "balcao", ...completar, sessao_caixa_id }, rota = `rodeios/${RODEIO}/inscricoes/${falta.inscricao_id}/decisao-online`;
  const respostas = await Promise.all([1, 2, 3].map(() => post(rota, "SECRETARIA", pedido)));
  expect(respostas.map(({ statusCode }) => statusCode), respostas[0]?.body).toEqual([201, 201, 201]);
  expect(respostas[0]?.json()).toMatchObject({ status_pagamento: "PAGO" });
  const doCaixa = await local.db.select().from(transacoes_financeiras).where(and(eq(transacoes_financeiras.inscricao_id, falta.inscricao_id), eq(transacoes_financeiras.origem, "SECRETARIA")));
  expect(doCaixa).toMatchObject([{ valor_bruto_centavos: 12_000, metodo: "DINHEIRO", status: "PAGO", sessao_caixa_id }]);

  const outra = lista.find(({ inscricao_id }) => inscricao_id === desiste?.inscricao_id)?.transacao_id;
  expect((await decidir(op, desiste.inscricao_id, { transacao_id: outra, acao: "DEVOLVER", motivo })).statusCode).toBe(201);
  expect(await listar(op)).toEqual([]);
  expect(await sincronizar()).toContain("INSCRICAO_ONLINE_DECIDIDA");
  await conferirEspelho(op);
  expect([await situacaoPublica(op, falta.inscricao_id), await situacaoPublica(op, desiste.inscricao_id)]).toEqual(["PAGA", "PAGA_A_DEVOLVER"]);
  const [noHub, naNuvem] = [await fechamento(hub), await fechamento(cloud)];
  expect(noHub.saldo).toEqual(naNuvem.saldo);
  // Entraram 12.000 de cada equipe pela internet e 12.000 no caixa. A parte de quem desistiu sai no previsto.
  expect(naNuvem.saldo).toMatchObject({ realizado_centavos: 36_000, a_devolver_centavos: 12_000 });

  // O código que ficou aberto ainda pode ser pago: o dinheiro a mais aparece para devolver e não some no saldo.
  const [, segunda] = falta.partes;
  expect(await avisarPagamento(cloud, segunda.id, segunda.valor, "PAGO")).toBe("AGUARDANDO_HUB");
  expect(await receber()).toBe(1);
  expect(await listar(op)).toEqual([]);
  for (const lado of [hub, cloud]) {
    const { avisos, saldo } = await fechamento(lado);
    expect(avisos.find(({ codigo }) => codigo === "PAGAMENTO_A_MAIS")).toMatchObject({ exige_acao: true, valor_centavos: 12_000, inscricoes: [falta.codigo] });
    expect(saldo).toMatchObject({ realizado_centavos: 48_000, a_devolver_centavos: 24_000 });
  }
  expect((await nuvem.db.select().from(inscricoes).where(eq(inscricoes.id, falta.inscricao_id)))[0]?.status_pagamento).toBe("PAGO");
}, 40_000);

it("quando a última parte chega com o rodeio correndo, a secretaria só inclui, sem cobrar de novo", async () => {
  let equipe: Dividida | undefined;
  const op = operacao = await iniciarOperacao(modelo, async (db, cloud) => { equipe = await dividir(cloud, db, [ANA, BENTO]); const [primeira] = equipe.partes; await avisarPagamento(cloud, primeira.id, primeira.valor, "PAGO"); });
  if (!equipe) throw new Error("Compra ausente.");
  const [, segunda] = equipe.partes;
  await op.receber();
  expect(await avisarPagamento(op.cloud, segunda.id, segunda.valor, "PAGO")).toBe("AGUARDANDO_HUB");
  expect(await op.receber()).toBe(1);
  const lista = await listar(op);
  expect(lista).toMatchObject([{ situacao: "PAGAMENTO_TARDIO", acoes: ["INCLUIR", "DEVOLVER"], falta_centavos: 0, partes: { pagas: 2, total: 2 } }]);
  const sessao_caixa_id = await op.abrirCaixa(), transacao_id = lista[0]?.transacao_id;
  expect((await decidir(op, equipe.inscricao_id, { transacao_id, acao: "COMPLETAR", metodo: "PIX", sessao_caixa_id, valor_previsto_centavos: 0 })).statusCode).toBe(409);
  const incluida = await decidir(op, equipe.inscricao_id, { transacao_id, acao: "INCLUIR" });
  expect(incluida.statusCode, incluida.body).toBe(201);
  await op.sincronizar();
  await conferirEspelho(op);
}, 40_000);

it("a nuvem aceita a decisão do Hub mesmo quando a outra parte foi paga antes de ela chegar", async () => {
  let equipe: Dividida | undefined;
  const op = operacao = await iniciarOperacao(modelo, async (db, cloud) => { await criarTesoureiro(db); equipe = await dividir(cloud, db, [ANA, BENTO]); const [primeira] = equipe.partes; await avisarPagamento(cloud, primeira.id, primeira.valor, "PAGO"); });
  if (!equipe) throw new Error("Compra ausente.");
  const [, segunda] = equipe.partes, sessao_caixa_id = await op.abrirCaixa(), transacao_id = (await listar(op))[0]?.transacao_id;
  const completa = await decidir(op, equipe.inscricao_id, { transacao_id, acao: "COMPLETAR", metodo: "CARTAO_DEBITO", sessao_caixa_id, valor_previsto_centavos: 12_000 });
  expect(completa.statusCode, completa.body).toBe(201);
  // Sem internet no parque: a nuvem recebe o Pix antes de saber que a secretaria já completou.
  expect(await avisarPagamento(op.cloud, segunda.id, segunda.valor, "PAGO")).toBe("AGUARDANDO_HUB");
  await op.sincronizar(); await op.receber();
  await conferirEspelho(op);
  expect((await fechamento(op.cloud)).avisos.map(({ codigo }) => codigo)).toContain("PAGAMENTO_A_MAIS");
}, 40_000);
