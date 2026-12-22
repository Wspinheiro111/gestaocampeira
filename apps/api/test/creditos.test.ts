import { and, asc, eq, inArray } from "drizzle-orm";
import { hash } from "bcryptjs";
import { v7 } from "uuid";
import { previaCreditosSchema } from "@gestao-campeira/contracts";
import type { PreviaCreditos } from "@gestao-campeira/contracts";
import { audit_logs, cobrancas_online, creditos_competidores, homologacao_pin, inscricoes, local_event_store, openDatabase, transacoes_financeiras, usuarios } from "@gestao-campeira/db";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { criarApi } from "../src/app.js";
import { prepararBancos } from "./apoio-bancos.js";
import { avisarPagamento, CANCHA, DUPLA, INDIVIDUAL, iniciarOperacao, prepararFinais, QUARTETO, RODEIO, TENANT } from "./apoio-operacao.js";
import type { Banco, Operacao } from "./apoio-operacao.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-creditos", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterEach(async () => { await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());

const TESOUREIRO = v7(), QUANDO = "2026-12-01T12:00:00.000Z", MOTIVO = "Temporal alagou a cancha principal";
type Api = Operacao["hub"];
type Pagas = { inscricao_id: string; transacao_id: string; valor: number };

/** Pagamento online já compensado antes do rodeio, com taxa, como o webhook deixaria no banco. */
async function pagarAntes(db: Banco["db"], modalidadeId: string, valores: readonly number[], statusTransacao: "PAGO" | "ESTORNADO" = "PAGO"): Promise<Pagas[]> {
  const livres = await db.select({ id: inscricoes.id }).from(inscricoes).where(and(eq(inscricoes.modalidade_id, modalidadeId), eq(inscricoes.status_pagamento, "PENDENTE"))).orderBy(asc(inscricoes.id)).limit(valores.length);
  expect(livres).toHaveLength(valores.length);
  const pagas: Pagas[] = [];
  for (const [indice, { id }] of livres.entries()) {
    const valor = valores[indice] ?? 0, transacao_id = v7();
    await db.update(inscricoes).set({ status_pagamento: "PAGO", valor_pago_centavos: valor }).where(eq(inscricoes.id, id));
    if (valor > 0) await db.insert(transacoes_financeiras).values({ id: transacao_id, client_mutation_id: v7(), tenant_id: TENANT, rodeio_id: RODEIO, inscricao_id: id, tipo: "INSCRICAO", origem: "ONLINE", metodo: "PIX", status: statusTransacao,
      valor_bruto_centavos: valor + 199, taxa_gateway_centavos: 199, valor_liquido_ctg_centavos: valor, gateway_payment_id: `sbx_${transacao_id}`, created_at: QUANDO });
    if (valor > 0) await db.insert(cobrancas_online).values({ transacao_id, tenant_id: TENANT, rodeio_id: RODEIO, inscricao_id: id, provider: "SANDBOX", status: "ENCERRADA", vence_em: QUANDO, created_at: QUANDO, updated_at: QUANDO });
    pagas.push({ inscricao_id: id, transacao_id, valor });
  }
  return pagas;
}
const criarTesoureiro = async (db: Banco["db"]) => { await db.insert(usuarios).values({ id: TESOUREIRO, tenant_id: TENANT, nome: "Tesouraria", role: "TESOUREIRO", pin_cancha_hash: await hash("777777", 4), created_at: QUANDO }); };

/** Prévia e assinatura contra qualquer um dos dois serviços; o endereço varia para o limite de tentativas não interferir. */
function conversor(api: Api, token: string) {
  let endereco = 0;
  const caminho = `/api/v1/rodeios/${RODEIO}/converter-creditos-chuva`, headers = { authorization: `Bearer ${token}` };
  const consultar = () => api.inject({ method: "GET", url: caminho, headers });
  const previa = async (): Promise<PreviaCreditos> => { const resposta = await consultar(); expect(resposta.statusCode, resposta.body).toBe(200); return previaCreditosSchema.parse(resposta.json()); };
  const corpo = async (deixar: readonly string[] = [], extra: object = {}) => {
    const { versao, modalidades } = await previa();
    return { client_mutation_id: v7(), device_id: "secretaria", pin: "777777", motivo: MOTIVO, versao_previa: versao, modalidades: modalidades.map(({ modalidade_id }) => ({ modalidade_id, converter: !deixar.includes(modalidade_id) })), ...extra };
  };
  const converter = (payload: object, credencial = token) => api.inject({ method: "POST", url: caminho, remoteAddress: `10.4.0.${++endereco}`, headers: { authorization: `Bearer ${credencial}` }, payload });
  const listar = async () => (await api.inject({ method: "GET", url: `/api/v1/rodeios/${RODEIO}/creditos`, headers })).json().creditos;
  return { consultar, previa, corpo, converter, listar };
}
const creditosDe = (db: Banco["db"], inscricaoId: string) => db.select().from(creditos_competidores).where(eq(creditos_competidores.inscricao_origem_id, inscricaoId));

it("converte as inscrições pagas em crédito uma única vez e a nuvem chega ao mesmo resultado", async () => {
  let duplas: Pagas[] = [], quartetos: Pagas[] = [], estornadas: Pagas[] = [];
  const op = operacao = await iniciarOperacao(modelo, async (nuvem) => {
    await criarTesoureiro(nuvem);
    // Um centavo que não divide, uma cortesia sem valor e uma equipe cujo dinheiro já voltou.
    duplas = await pagarAntes(nuvem, DUPLA, [24000, 24001]);
    quartetos = await pagarAntes(nuvem, QUARTETO, [40003, 0]);
    estornadas = await pagarAntes(nuvem, QUARTETO, [40000], "ESTORNADO");
  });
  const { hub, cloud, local, nuvem, post, get, retrato, pendentes, enviar, sincronizar, integrantes, tokens } = op;
  const tesouraria = hub.jwt.sign({ sub: TESOUREIRO, tenant_id: TENANT, rodeio_id: RODEIO });
  const { previa, corpo, converter, listar } = conversor(hub, tesouraria);
  const [parA, parB] = duplas, [quarteto, cortesia] = quartetos, [estornada] = estornadas;
  if (!parA || !parB || !quarteto || !cortesia || !estornada) throw new Error("Inscrições ausentes.");

  const inicial = await previa();
  expect(inicial.modalidades).toMatchObject([{ modalidade_id: DUPLA, situacao: "NAO_INICIADA", impedimento: null, inscricoes: 2, creditos: 4, valor_centavos: 48001 }, { modalidade_id: QUARTETO, inscricoes: 1, creditos: 4, valor_centavos: 40003 }]);
  expect(inicial.alertas).toEqual(["1 inscrição ficou de fora porque o pagamento já foi estornado."]);
  expect(inicial.aviso).toContain("não pode ser desfeita");
  expect((await get(`rodeios/${RODEIO}/converter-creditos-chuva`, "SECRETARIA")).statusCode).toBe(403);
  expect((await get(`rodeios/${RODEIO}/creditos`, "NARRADOR")).statusCode).toBe(403);

  const antes = await retrato(local);
  const pedido = await corpo();
  for (const pin of [undefined, "77", "111111"]) expect((await converter({ ...pedido, client_mutation_id: v7(), pin })).statusCode).toBe(403);
  expect((await converter({ ...pedido, pin: "222222" }, tokens.DIRETOR_CAMPEIRO)).statusCode).toBe(403);
  expect((await converter({ ...pedido, motivo: "chuva" })).statusCode).toBe(422);
  expect((await converter({ ...pedido, modalidades: [...pedido.modalidades, ...pedido.modalidades] })).statusCode).toBe(422);
  for (const [mudanca, erro] of [
    [{ versao_previa: "0".repeat(64) }, "A prévia mudou; confira novamente antes de assinar."],
    [{ modalidades: pedido.modalidades.slice(0, 1) }, "Informe a decisão de todas as modalidades com inscrição paga, e só delas."],
    [{ modalidades: [...pedido.modalidades, { modalidade_id: INDIVIDUAL, converter: false }] }, "Informe a decisão de todas as modalidades com inscrição paga, e só delas."],
    [{ modalidades: pedido.modalidades.map((item) => ({ ...item, converter: false })) }, "Escolha pelo menos uma modalidade para converter."],
  ] as const) expect((await converter({ ...pedido, client_mutation_id: v7(), ...mudanca })).json()).toEqual({ erro });
  expect(await retrato(local)).toEqual(antes);

  // Dois aparelhos assinando ao mesmo tempo: só uma conversão fica gravada.
  const pedidos = [pedido, { ...pedido, client_mutation_id: v7() }];
  const simultaneas = await Promise.all(pedidos.map((item) => converter(item)));
  expect(simultaneas.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
  const aceita = simultaneas.findIndex(({ statusCode }) => statusCode === 200);
  const resultado = simultaneas[aceita]?.json();
  expect(resultado).toMatchObject({ rodeio_id: RODEIO, status: "CANCELADO_CHUVA", inscricoes: 3, creditos: 8, valor_centavos: 88004 });
  expect((await converter(pedidos[aceita] ?? {})).json()).toEqual(resultado);
  expect((await converter({ ...pedidos[aceita], motivo: `${MOTIVO} de novo` })).json()).toEqual({ erro: "Identificador da solicitação já utilizado." });
  expect(await local.db.select().from(local_event_store)).toHaveLength(1);

  // O centavo que sobra fica com quem está em primeiro na equipe; a soma dos créditos é exatamente o que foi pago.
  for (const [{ inscricao_id }, valores] of [[parA, [12000, 12000]], [parB, [12001, 12000]], [quarteto, [10003, 10000, 10000, 10000]]] as const) {
    const creditos = await creditosDe(local.db, inscricao_id);
    expect((await integrantes(inscricao_id)).map(({ competidor_id }) => creditos.find((credito) => credito.competidor_id === competidor_id)?.valor_centavos)).toEqual(valores);
  }
  expect([...await creditosDe(local.db, cortesia.inscricao_id), ...await creditosDe(local.db, estornada.inscricao_id)]).toEqual([]);
  const situacoes = await local.db.select({ id: inscricoes.id, status: inscricoes.status_pagamento, valor: inscricoes.valor_pago_centavos }).from(inscricoes).where(inArray(inscricoes.id, [parA, parB, quarteto, cortesia, estornada].map(({ inscricao_id }) => inscricao_id)));
  expect(new Map(situacoes.map(({ id, status, valor }) => [id, `${status} ${valor}`]))).toEqual(new Map([[parA.inscricao_id, "CONVERTIDO_CREDITO 24000"], [parB.inscricao_id, "CONVERTIDO_CREDITO 24001"], [quarteto.inscricao_id, "CONVERTIDO_CREDITO 40003"], [cortesia.inscricao_id, "PAGO 0"], [estornada.inscricao_id, "PAGO 40000"]]));
  expect(await local.db.select().from(transacoes_financeiras).where(eq(transacoes_financeiras.inscricao_id, parB.inscricao_id))).toMatchObject([
    { id: parB.transacao_id, tipo: "INSCRICAO", status: "PAGO", valor_bruto_centavos: 24200 }, { tipo: "CREDITO_CHUVA", metodo: "CREDITO", status: "PAGO", valor_bruto_centavos: 24001, valor_liquido_ctg_centavos: 24001, operador_id: TESOUREIRO, sessao_caixa_id: null }]);
  expect(await local.db.select().from(audit_logs).where(eq(audit_logs.acao, "CONVERTER_CREDITOS"))).toMatchObject([{ pin_verificado: 1, motivo: MOTIVO, usuario_id: TESOUREIRO, registro_id: RODEIO }]);
  expect(await local.db.select().from(homologacao_pin).where(eq(homologacao_pin.acao, "CONVERTER_CREDITOS"))).toHaveLength(1);
  const lista = await listar();
  expect(lista).toHaveLength(8);
  expect(new Set(lista.map(({ situacao, saldo_de_outro_credito }: { situacao: string; saldo_de_outro_credito: boolean }) => `${situacao} ${saldo_de_outro_credito}`))).toEqual(new Set(["DISPONIVEL false"]));
  expect(JSON.stringify(lista)).not.toMatch(/cpf|telefone|nascimento/i);

  // Rodeio cancelado não recebe mais sorteio nem inscrição, mas o caixa abre para acertar o que ficou.
  expect((await post(`modalidades/${DUPLA}/voltas/gerar-ordem`, "DIRETOR_CAMPEIRO", { client_mutation_id: v7(), cancha_id: CANCHA, device_id: "diretor" })).statusCode).toBe(409);
  await op.abrirCaixa();

  // A nuvem refaz a conta: evento adulterado não passa e o evento verdadeiro deixa os dois bancos iguais.
  const [evento, ...restantes] = await pendentes();
  if (!evento) throw new Error("Evento ausente.");
  expect(evento.event_type).toBe("CREDITOS_CHUVA_CONVERTIDOS_PIN");
  expect(JSON.stringify(evento).length).toBeLessThan(2000);
  const nuvemAntes = await retrato(nuvem);
  for (const mudanca of [{ totais: { inscricoes: 3, creditos: 8, valor_centavos: 88005 } }, { conferencia: "0".repeat(64) }, { modalidades: [DUPLA] }, { modalidades: [DUPLA, INDIVIDUAL] }, { excluidas: [] }, { excluidas: [estornada.inscricao_id, parA.inscricao_id] }, { convertido_em: new Date(0).toISOString() }])
    expect((await enviar([{ ...evento, payload: { ...evento.payload, ...mudanca } }])).statusCode, JSON.stringify(mudanca)).toBe(409);
  expect((await enviar([{ ...evento, payload: { ...evento.payload, pin: "777777" } }])).statusCode).toBe(422);
  expect(await retrato(nuvem)).toEqual(nuvemAntes);
  expect(restantes.map(({ event_type }) => event_type)).toEqual(["CAIXA_MOVIMENTO_REGISTRADO"]);
  await sincronizar();
  expect(await retrato(nuvem)).toEqual(await retrato(local));
  expect(await conversor(cloud, cloud.jwt.sign({ sub: TESOUREIRO, tenant_id: TENANT, rodeio_id: RODEIO })).listar()).toEqual(lista);

  // Estorno que chega depois da conversão não apaga o crédito: fica para a tesouraria conferir.
  expect(await avisarPagamento(cloud, parA.transacao_id, parA.valor + 199, "ESTORNADO")).toBe("CONFERIR");
  const [convertida] = await nuvem.db.select().from(inscricoes).where(eq(inscricoes.id, parA.inscricao_id));
  expect(convertida).toMatchObject({ status_pagamento: "CONVERTIDO_CREDITO", valor_pago_centavos: 24000 });
  expect((await creditosDe(nuvem.db, parA.inscricao_id)).map(({ utilizado }) => utilizado)).toEqual([0, 0]);
}, 90_000);

it("preserva a modalidade que já tem campeã e ainda paga o prêmio depois do cancelamento", async () => {
  let finais: string[] = [], duplas: Pagas[] = [];
  const op = operacao = await iniciarOperacao(modelo, async (nuvem) => {
    await criarTesoureiro(nuvem);
    finais = await prepararFinais(nuvem, 2, { modo_avaliacao: "ELIMINACAO_DIRETA", forcas: [], eliminacao_direta: { min_armadas_por_volta_para_seguir: 1, volta_corte_recompra: 1 } });
    await nuvem.update(inscricoes).set({ valor_pago_centavos: 10000 }).where(inArray(inscricoes.id, finais));
    duplas = await pagarAntes(nuvem, DUPLA, [24000]);
  });
  const { hub, local, nuvem, post, sortear, correrVolta, homologar, abrirCaixa, retrato, sincronizar, tokens } = op;
  const { previa, corpo, converter } = conversor(hub, hub.jwt.sign({ sub: TESOUREIRO, tenant_id: TENANT, rodeio_id: RODEIO }));
  const [campea] = finais;
  if (!campea) throw new Error("Inscrição ausente.");
  const volta = await sortear(INDIVIDUAL);
  expect((await previa()).modalidades.find(({ modalidade_id }) => modalidade_id === INDIVIDUAL)).toMatchObject({ impedimento: null });
  const pedidoAntigo = await corpo();
  await correrVolta(volta, { [campea]: "POSITIVA" });
  const correndo = await previa();
  expect(correndo.modalidades.find(({ modalidade_id }) => modalidade_id === INDIVIDUAL)).toMatchObject({ situacao: "EM_DISPUTA", impedimento: null });
  expect(correndo.alertas).toEqual(["1 volta em andamento: armadas que ainda estão nos tablets não serão mais aceitas. Espere os aparelhos enviarem antes de converter."]);
  const homologada = await homologar(volta, { decisao_comissao: "DECLARAR_CAMPEA" });
  expect(homologada.json(), homologada.body).toMatchObject({ campeao_inscricao_id: campea });
  // A prévia lida antes do campeão deixa de valer.
  expect((await converter(pedidoAntigo)).json()).toEqual({ erro: "A prévia mudou; confira novamente antes de assinar." });
  expect((await previa()).modalidades.find(({ modalidade_id }) => modalidade_id === INDIVIDUAL)).toMatchObject({ situacao: "CONCLUIDA", impedimento: "Já há campeão, acordo ou prêmio assinado nesta modalidade." });
  expect((await converter(await corpo())).json().erro).toContain("Já há campeão, acordo ou prêmio assinado nesta modalidade.");

  const premio = await hub.inject({ method: "POST", url: `/api/v1/canchas/${CANCHA}/voltas/${volta}/premiacao`, headers: { authorization: `Bearer ${tokens.DIRETOR_CAMPEIRO}` },
    payload: { client_mutation_id: v7(), device_id: "diretor", pin: "222222", motivo: "Resultado conferido pela comissão", colocacoes: [{ inscricao_id: campea, colocacao: 1, valor_centavos: 50000 }] } });
  expect(premio.statusCode, premio.body).toBe(200);
  expect((await converter(await corpo([INDIVIDUAL]))).json()).toMatchObject({ inscricoes: 1, creditos: 2, valor_centavos: 24000 });
  expect((await local.db.select().from(inscricoes).where(inArray(inscricoes.id, finais))).map(({ status_pagamento }) => status_pagamento)).toEqual(["PAGO", "PAGO"]);
  expect(await creditosDe(local.db, duplas[0]?.inscricao_id ?? "")).toHaveLength(2);

  const sessao_caixa_id = await abrirCaixa();
  const [premiacao] = (await op.get(`rodeios/${RODEIO}/premiacoes`, "SECRETARIA")).json().premiacoes;
  const pagamento = await post(`rodeios/${RODEIO}/premiacoes/${premiacao.id}/pagar`, "SECRETARIA", { client_mutation_id: v7(), device_id: "balcao", metodo: "DINHEIRO", sessao_caixa_id });
  expect(pagamento.statusCode, pagamento.body).toBe(200);
  await sincronizar();
  expect(await retrato(nuvem)).toEqual(await retrato(local));
}, 90_000);

it("converte direto na nuvem quando o rodeio é cancelado antes de ir para o Hub e passa a recusar depois do início", async () => {
  const copia = await modelo.copiar();
  const banco = await openDatabase({ url: copia.url("cloud.db") });
  const cloud = await criarApi({ jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", databaseUrl: copia.url("cloud.db") });
  try {
    await criarTesoureiro(banco.db);
    const [paga] = await pagarAntes(banco.db, DUPLA, [24000]);
    const { corpo, converter, listar, consultar } = conversor(cloud, cloud.jwt.sign({ sub: TESOUREIRO, tenant_id: TENANT, rodeio_id: RODEIO }));
    const resposta = await converter(await corpo());
    expect(resposta.json(), resposta.body).toMatchObject({ status: "CANCELADO_CHUVA", inscricoes: 1, creditos: 2, valor_centavos: 24000 });
    expect(await banco.db.select().from(local_event_store)).toEqual([]);
    expect(await creditosDe(banco.db, paga?.inscricao_id ?? "")).toHaveLength(2);
    expect(await listar()).toHaveLength(2);
    expect((await consultar()).statusCode).toBe(409);
  } finally { banco.client.close(); await cloud.close(); await copia.apagar(); }

  const op = operacao = await iniciarOperacao(modelo, async (nuvem) => { await criarTesoureiro(nuvem); await pagarAntes(nuvem, DUPLA, [24000]); });
  const naNuvem = conversor(op.cloud, op.cloud.jwt.sign({ sub: TESOUREIRO, tenant_id: TENANT, rodeio_id: RODEIO }));
  const noHub = conversor(op.hub, op.hub.jwt.sign({ sub: TESOUREIRO, tenant_id: TENANT, rodeio_id: RODEIO }));
  const erro = "Este rodeio está sob controle do Hub da cancha. Faça a conversão por lá.";
  expect((await naNuvem.consultar()).json()).toEqual({ erro });
  expect((await naNuvem.converter(await noHub.corpo())).json()).toEqual({ erro });
}, 90_000);
