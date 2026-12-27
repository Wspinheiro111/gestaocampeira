import { eq } from "drizzle-orm";
import { v7 } from "uuid";
import { audit_logs, premiacoes_homologadas, transacoes_financeiras } from "@gestao-campeira/db";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { prepararBancos } from "./apoio-bancos.js";
import { CANCHA, iniciarOperacao, INDIVIDUAL, prepararFinais, RODEIO, TENANT } from "./apoio-operacao.js";
import type { Operacao } from "./apoio-operacao.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-premiacao", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterEach(async () => { await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());

const positivas = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, "POSITIVA" as const]));
const PINS = { DIRETOR_CAMPEIRO: "222222", JUIZ_CHEFE: "333333", PATRAO: "111111" };

async function iniciar(quantidade: number, ajustes: Record<string, unknown> = {}, preparar?: Parameters<typeof iniciarOperacao>[1]) {
  let ids: string[] = [];
  operacao = await iniciarOperacao(modelo, async (nuvem, cloud) => { ids = await prepararFinais(nuvem, quantidade, ajustes); await preparar?.(nuvem, cloud); });
  const op = operacao;
  const [a, b, c, d] = ids;
  if (!a || !b || !c || !d) throw new Error("Inscrições ausentes.");
  let endereco = 0;
  const caminho = (volta: string) => `canchas/${CANCHA}/voltas/${volta}/premiacao`;
  const corpo = (colocacoes: object[], extra: object = {}) => ({ client_mutation_id: v7(), device_id: "diretor", pin: "222222", motivo: "Resultado conferido pela comissão", colocacoes, ...extra });
  const assinar = (volta: string, payload: object, papel: keyof typeof PINS = "DIRETOR_CAMPEIRO") => op.hub.inject({ method: "POST", url: `/api/v1/${caminho(volta)}`, remoteAddress: `10.3.0.${++endereco}`, headers: { authorization: `Bearer ${op.tokens[papel]}` }, payload });
  const consultar = (volta: string, papel: keyof typeof PINS = "DIRETOR_CAMPEIRO") => op.get(caminho(volta), papel);
  const listar = async (api = op.hub, token = op.tokens.SECRETARIA) => (await api.inject({ method: "GET", url: `/api/v1/rodeios/${RODEIO}/premiacoes`, headers: { authorization: `Bearer ${token}` } })).json().premiacoes;
  return { ...op, a, b, c, d, corpo, assinar, consultar, listar };
}
const lugar = (inscricao_id: string, colocacao: number, valor_centavos: number) => ({ inscricao_id, colocacao, valor_centavos });

it("assina os prêmios da força, imprime o recibo e paga uma única vez no caixa", async () => {
  const { a, b, c, d, corpo, assinar, consultar, listar, sortear, correrVolta, homologar, get, post, abrirCaixa, local, nuvem, cloud, retrato, pendentes, enviar, sincronizar } = await iniciar(4);
  const classificatoria = await sortear(INDIVIDUAL);
  await correrVolta(classificatoria, positivas(a, b, c));
  const finais: { volta_id: string; forca: string }[] = (await homologar(classificatoria)).json().finais;
  const final = finais.find(({ forca }) => forca === "A")?.volta_id;
  if (!final) throw new Error("Final ausente.");
  const proposta = [lugar(b, 1, 50000), lugar(a, 2, 25000)];
  for (const volta of [classificatoria, final]) expect((await assinar(volta, corpo(proposta))).json()).toEqual({ erro: "Esta volta não encerrou a disputa. Homologue o campeão antes de premiar." });
  await sortear(INDIVIDUAL, final);
  await correrVolta(final, positivas(b));
  expect((await homologar(final)).json()).toMatchObject({ campeao_inscricao_id: b });

  const previa = (await consultar(final)).json();
  expect(previa).toMatchObject({ forca: "A", campeao_inscricao_id: b, referencia: { tipo: "VALOR_FIXO", quantidade_forcas: 2, pote_centavos: null, colocacoes: [{ colocacao: 1, valor_centavos: 50000 }, { colocacao: 2, valor_centavos: 25000 }] } });
  expect(previa.aviso).toContain("soberana da Comissão Julgadora");
  expect(previa.equipes.map((item: { inscricao_id: string }) => item.inscricao_id)).toEqual([a, b, c]);
  expect(JSON.stringify(previa)).not.toMatch(/cpf|telefone|nascimento/i);
  expect((await consultar(final, "PATRAO")).statusCode).toBe(403);

  const antes = await retrato(local);
  for (const pin of [undefined, "12", "999999"]) expect((await assinar(final, corpo(proposta, { pin }))).statusCode).toBe(403);
  expect((await assinar(final, corpo(proposta, { pin: PINS.PATRAO }), "PATRAO")).statusCode).toBe(403);
  for (const colocacoes of [[], [lugar(b, 0, 1)], [lugar(b, 1, 1.5)], [lugar(b, 1, -1)], [lugar(b, 1, 1), lugar(b, 2, 1)]]) expect((await assinar(final, corpo(colocacoes))).statusCode).toBe(422);
  expect((await assinar(final, corpo(proposta, { motivo: "curto" }))).statusCode).toBe(422);
  for (const [colocacoes, erro] of [
    [[lugar(a, 1, 50000), lugar(b, 2, 25000)], "O primeiro lugar é da equipe homologada como campeã."], [[lugar(b, 2, 25000)], "A equipe campeã precisa constar em primeiro lugar."],
    [[lugar(a, 2, 25000)], "Inclua a equipe campeã na premiação."], [[lugar(b, 1, 50000), lugar(d, 2, 25000)], "Uma das equipes não participou desta disputa."],
  ] as const) expect((await assinar(final, corpo([...colocacoes]))).json()).toEqual({ erro });
  expect(await retrato(local)).toEqual(antes);

  // Dois aparelhos assinando ao mesmo tempo: só uma premiação fica gravada.
  const pedidos = [corpo(proposta), corpo(proposta)];
  const simultaneas = await Promise.all(pedidos.map((pedido) => assinar(final, pedido)));
  expect(simultaneas.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
  const aceita = simultaneas.findIndex(({ statusCode }) => statusCode === 200);
  const assinada = simultaneas[aceita]?.json();
  expect((await assinar(final, pedidos[aceita] ?? {})).json()).toEqual(assinada);
  expect((await assinar(final, { ...pedidos[aceita], colocacoes: [lugar(b, 1, 1)] })).json()).toEqual({ erro: "Identificador da solicitação já utilizado." });
  // A comissão pode completar depois as colocações que faltaram, aqui só com troféu e assinadas pelo juiz chefe.
  expect((await assinar(final, corpo([lugar(c, 3, 0)], { pin: PINS.JUIZ_CHEFE }), "JUIZ_CHEFE")).statusCode).toBe(200);
  expect(await local.db.select().from(audit_logs).where(eq(audit_logs.acao, "HOMOLOGAR_PREMIACAO"))).toMatchObject([{ pin_verificado: 1, registro_id: final }, { pin_verificado: 1, registro_id: final }]);

  const lista = await listar();
  expect(lista).toMatchObject([{ inscricao_id: b, colocacao: 1, valor_centavos: 50000, forca: "A", acordo_racha: false, pago_em: null }, { inscricao_id: a, colocacao: 2 }, { inscricao_id: c, colocacao: 3, valor_centavos: 0 }]);
  const [campea, vice, trofeu] = lista;
  const recibo = await get(`rodeios/${RODEIO}/premiacoes/${campea.id}/recibo`, "DIRETOR_CAMPEIRO");
  expect(recibo.statusCode, recibo.body).toBe(200);
  const papel = Buffer.from(recibo.json().comprovante_base64, "base64").toString("latin1");
  for (const trecho of [campea.recibo_codigo, campea.codigo_formacao, "R$ 500,00", "quinhentos reais", campea.homologada_por, "Assinatura do premiado"]) expect(papel).toContain(trecho);
  expect(papel).not.toContain("ACORDO DE RACHA");
  expect((await get(`rodeios/${RODEIO}/premiacoes/${v7()}/recibo`, "DIRETOR_CAMPEIRO")).statusCode).toBe(404);
  expect((await get(`rodeios/${RODEIO}/premiacoes`, "NARRADOR")).statusCode).toBe(403);

  const pagar = (id: string, payload: object, papelDoOperador: "SECRETARIA" | "DIRETOR_CAMPEIRO" = "SECRETARIA") => post(`rodeios/${RODEIO}/premiacoes/${id}/pagar`, papelDoOperador, { client_mutation_id: v7(), device_id: "balcao", metodo: "DINHEIRO", ...payload });
  expect((await pagar(campea.id, { sessao_caixa_id: v7() })).json()).toEqual({ erro: "Abra um turno de caixa para pagar o prêmio." });
  const sessao_caixa_id = await abrirCaixa();
  expect((await pagar(campea.id, { sessao_caixa_id }, "DIRETOR_CAMPEIRO")).statusCode).toBe(403);
  expect((await pagar(campea.id, { sessao_caixa_id, metodo: "CARTAO_CREDITO" })).statusCode).toBe(422);
  expect((await pagar(trofeu.id, { sessao_caixa_id })).json()).toEqual({ erro: "Esta premiação não tem valor em dinheiro a pagar." });
  expect((await pagar(v7(), { sessao_caixa_id })).statusCode).toBe(409);
  const pagamentos = [{ client_mutation_id: v7(), sessao_caixa_id }, { client_mutation_id: v7(), sessao_caixa_id }];
  const pagos = await Promise.all(pagamentos.map((pagamento) => pagar(campea.id, pagamento)));
  expect(pagos.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
  const pago = pagos.findIndex(({ statusCode }) => statusCode === 200);
  expect((await pagar(campea.id, pagamentos[pago] ?? {})).json()).toEqual(pagos[pago]?.json());
  expect((await pagar(campea.id, { sessao_caixa_id })).json()).toEqual({ erro: "Este prêmio já foi pago." });
  expect((await pagar(vice.id, { sessao_caixa_id, metodo: "PIX" })).statusCode).toBe(200);
  expect(await local.db.select().from(transacoes_financeiras).where(eq(transacoes_financeiras.tipo, "PREMIO_PAGO"))).toMatchObject([{ valor_bruto_centavos: 50000, metodo: "DINHEIRO", status: "PAGO" }, { valor_bruto_centavos: 25000, metodo: "PIX", status: "PAGO" }]);
  expect((await get(`financeiro/caixa/${sessao_caixa_id}`, "SECRETARIA")).json()).toMatchObject({ esperado_centavos: -50000, totais_centavos: { DINHEIRO: -50000, PIX: -25000 } });

  // A nuvem recusa premiação ou pagamento diferente do que foi assinado e, sem adulteração, fica igual ao Hub.
  const eventos = await pendentes();
  const adulterar = async (tipo: string, mudar: (payload: Record<string, unknown>) => Record<string, unknown>) => {
    const indice = eventos.findIndex(({ event_type, payload }) => event_type === tipo && (tipo !== "CAIXA_MOVIMENTO_REGISTRADO" || payload["acao"] === "PAGAR_PREMIO"));
    return (await enviar(eventos.slice(0, indice + 1).map((evento, i) => i === indice ? { ...evento, payload: mudar(evento.payload) } : evento))).statusCode;
  };
  expect(await adulterar("PREMIACAO_HOMOLOGADA_PIN", (payload) => ({ ...payload, premiacoes: [{ id: v7(), ...lugar(a, 1, 50000) }] }))).toBe(409);
  expect(await adulterar("PREMIACAO_HOMOLOGADA_PIN", (payload) => ({ ...payload, homologada_em: new Date(0).toISOString() }))).toBe(409);
  expect(await adulterar("CAIXA_MOVIMENTO_REGISTRADO", (payload) => ({ ...payload, valor_centavos: 1 }))).toBe(409);
  const tipos = await sincronizar();
  expect(tipos.filter((tipo) => tipo === "PREMIACAO_HOMOLOGADA_PIN")).toHaveLength(2);
  expect(await retrato(nuvem)).toEqual(await retrato(local));
  const login = await cloud.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: "patrao@sentinela.com.br", senha: "campeira123" } });
  expect(await listar(cloud, login.json().token)).toEqual(await listar());
}, 60_000);

it("mostra a referência percentual do duelo e aceita colocação empatada", async () => {
  const { a, b, c, d, corpo, assinar, consultar, sortear, correrVolta, homologar, local } = await iniciar(3 + 1, { modo_avaliacao: "ELIMINACAO_DIRETA", forcas: [], eliminacao_direta: { min_armadas_por_volta_para_seguir: 1, volta_corte_recompra: 1 },
    premiacao: { tipo: "PERCENTUAL_ARRECADADO", percentual_pote: 33.33, distribuicao_percentual: { "1": 60, "2": 25, "3": 15 } } }, async (nuvem) => {
    const base = { tenant_id: TENANT, rodeio_id: RODEIO, tipo: "INSCRICAO", origem: "ONLINE", metodo: "PIX", status: "PAGO", created_at: "2026-12-01T12:00:00.000Z" };
    const pagas = await nuvem.query.inscricoes.findMany({ where: (tabela, { and, eq: igual }) => and(igual(tabela.modalidade_id, INDIVIDUAL), igual(tabela.status_pagamento, "PAGO")), orderBy: (tabela, { asc }) => asc(tabela.id) });
    for (const { id } of pagas) await nuvem.insert(transacoes_financeiras).values({ ...base, id: v7(), client_mutation_id: v7(), inscricao_id: id, valor_bruto_centavos: 10200, taxa_gateway_centavos: 199, valor_liquido_ctg_centavos: 10001 });
  });
  const primeira = await sortear(INDIVIDUAL);
  await correrVolta(primeira, positivas(a, b, c));
  const mata: string = (await homologar(primeira)).json().proxima_volta_id;
  await sortear(INDIVIDUAL, mata);
  await correrVolta(mata, positivas(a));
  expect((await homologar(mata)).statusCode).toBe(200);
  const previa = (await consultar(mata)).json();
  // 40.004 × 33,33% = 13.333; as sobras das partes ficam com o primeiro lugar.
  expect(previa.referencia).toEqual({ tipo: "PERCENTUAL_ARRECADADO", quantidade_forcas: 0, arrecadado_liquido_centavos: 40004, pote_centavos: 13333, colocacoes: [{ colocacao: 1, valor_centavos: 8001 }, { colocacao: 2, valor_centavos: 3333 }, { colocacao: 3, valor_centavos: 1999 }] });
  expect(previa.equipes.map((item: { inscricao_id: string }) => item.inscricao_id)).toEqual([a, b, c, d]);
  const empate = await assinar(mata, corpo([lugar(a, 1, 8001), lugar(b, 2, 2666), lugar(c, 2, 2666)]));
  expect(empate.statusCode, empate.body).toBe(200);
  expect(await local.db.select().from(premiacoes_homologadas)).toHaveLength(3);
}, 45_000);

it("depois do racha, só as demais colocações podem ser premiadas", async () => {
  const { a, b, c, d, corpo, assinar, consultar, sortear, correrVolta, homologar, get, hub, tokens, retrato, local, nuvem, sincronizar } = await iniciar(4);
  const classificatoria = await sortear(INDIVIDUAL);
  await correrVolta(classificatoria, positivas(a, b, c, d));
  const [final]: { volta_id: string }[] = (await homologar(classificatoria)).json().finais;
  if (!final) throw new Error("Final ausente.");
  await sortear(INDIVIDUAL, final.volta_id);
  await correrVolta(final.volta_id, positivas(a, b));
  const caminho = `canchas/${CANCHA}/voltas/${final.volta_id}/acordo-racha`;
  const versao_previa: string = (await get(caminho, "PATRAO")).json().versao;
  const acordo = await hub.inject({ method: "POST", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${tokens.PATRAO}` }, payload: { client_mutation_id: v7(), device_id: "patrao", pin: PINS.PATRAO, motivo: "Acordo entre as duas equipes", versao_previa, valor_pote_centavos: 75000 } });
  expect(acordo.statusCode, acordo.body).toBe(200);
  const previa = (await consultar(final.volta_id)).json();
  expect(previa.campeao_inscricao_id).toBeNull();
  expect(previa.equipes.map((item: { premiacao: object | null }) => item.premiacao)).toEqual([{ colocacao: 1, valor_centavos: 37500, acordo_racha: true }, { colocacao: 1, valor_centavos: 37500, acordo_racha: true }, null, null]);
  expect((await assinar(final.volta_id, corpo([lugar(c, 1, 10000)]))).json()).toEqual({ erro: "O primeiro lugar já foi dividido no acordo de racha." });
  expect((await assinar(final.volta_id, corpo([lugar(a, 3, 10000)]))).json()).toEqual({ erro: "Uma das equipes já tem prêmio assinado, e a assinatura não pode ser refeita." });
  expect((await assinar(final.volta_id, corpo([lugar(c, 3, 10000), lugar(d, 4, 5000)]))).statusCode).toBe(200);
  await sincronizar();
  expect(await retrato(nuvem)).toEqual(await retrato(local));
}, 45_000);
