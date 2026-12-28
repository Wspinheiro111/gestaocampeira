import { cobrancaPublicaSchema, TERMO_INSCRICAO } from "@gestao-campeira/contracts";
import { cobrancas_online, inscricoes, openDatabase, rodeios, tenants, transacoes_financeiras } from "@gestao-campeira/db";
import { eq } from "drizzle-orm";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { lerPagamentos, lerProxies } from "../src/adapters/ambiente.js";
import { criarApi } from "../src/app.js";
import { subirAsaas, TAXAS as taxas, TOKEN_WEBHOOK as tokenWebhook } from "./apoio-asaas.js";
import type { AsaasLocal } from "./apoio-asaas.js";
import { prepararBancos } from "./apoio-bancos.js";

const tenantId = "018f7f11-0000-7000-8000-000000000001", slug = "38-rodeio-santo-angelo", individualId = "018f7f11-0000-7000-8000-000000000018", carteira = "carteira-da-entidade-de-teste";
let asaas: AsaasLocal, modelo: Awaited<ReturnType<typeof prepararBancos>>, copia: Awaited<ReturnType<typeof modelo.copiar>>, api: Awaited<ReturnType<typeof criarApi>>, banco: Awaited<ReturnType<typeof openDatabase>>;

beforeAll(async () => { [asaas, modelo] = await Promise.all([subirAsaas(), prepararBancos("camp-asaas", { "cloud.db": "demonstracao" })]); }, 40_000);
afterAll(async () => { await asaas.fechar(); await modelo.apagar(); });
const preparar = async () => {
  asaas.zerar(); copia = await modelo.copiar();
  const databaseUrl = copia.url("cloud.db");
  banco = await openDatabase({ url: databaseUrl });
  await banco.db.update(tenants).set({ gateway_provider: "ASAAS", gateway_subaccount_id: carteira, kyc_subconta_aprovado: 1 }).where(eq(tenants.id, tenantId));
  api = await criarApi({ jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", databaseUrl, pagamentos: [asaas.config] });
};
const encerrar = async () => { banco.client.close(); await api.close(); await copia.apagar(); };
beforeEach(preparar, 40_000);
afterEach(encerrar);

const pedido = (mudancas: object = {}) => ({
  client_mutation_id: v7(), modalidade_id: individualId, membros: [{ cpf: "52998224725", nome: "Laçador do Portal", data_nascimento: "1990-05-10", genero: "M" }], metodo: "PIX",
  pagador: { nome: "Pagador de Teste", cpf: "11144477735" }, termo_aceite_versao: TERMO_INSCRICAO.versao, ciente_sem_reembolso: true, ...mudancas,
});
const comprar = (corpo: object) => api.inject({ method: "POST", url: `/api/v1/publico/rodeios/${slug}/checkout`, payload: corpo });
const online = () => banco.db.select().from(transacoes_financeiras).where(eq(transacoes_financeiras.origem, "ONLINE"));
const avisar = (corpo: object, token = tokenWebhook) => api.inject({ method: "POST", url: "/api/v1/financeiro/webhooks/asaas", headers: { "asaas-access-token": token }, payload: corpo });
const evento = (event: string, referencia: string, mudancas: object = {}) => ({ id: `evt_${v7()}`, event, dateCreated: "2026-12-22 10:00:00", payment: { object: "payment", id: "pay_000001", value: 105.99, netValue: 104, externalReference: referencia, billingType: "PIX", status: "RECEIVED", novo: true, ...mudancas } });

it("cria cliente e cobrança com o repasse exato da entidade e guarda só o que precisa", async () => {
  const resposta = await comprar(pedido());
  expect(resposta.statusCode, resposta.body).toBe(201);
  expect(cobrancaPublicaSchema.parse(resposta.json())).toMatchObject({ situacao: "AGUARDANDO_PAGAMENTO", valor_total_centavos: 10_599, demonstracao: false, pix_copia_e_cola: "00020101021226730014br.gov.bcb.pix-exemplo" });
  const [transacao] = await online();
  expect(asaas.estado.clientes).toEqual([{ name: "Pagador de Teste", cpfCnpj: "11144477735", externalReference: transacao?.id, notificationDisabled: true }]);
  expect(asaas.estado.cobrancas).toEqual([expect.objectContaining({ customer: "cus_000001", billingType: "PIX", value: 105.99, externalReference: transacao?.id, split: [{ walletId: carteira, fixedValue: 100 }] })]);
  expect(transacao?.gateway_payment_id).toBe("pay_000001");
  expect(asaas.estado.pedidos.every(({ cabecalhos }) => cabecalhos["user-agent"] === "GestaoCampeira")).toBe(true);

  const cartao = await comprar(pedido({ metodo: "CARTAO_CREDITO" }));
  if (cartao.statusCode === 201) expect(cobrancaPublicaSchema.parse(cartao.json())).toMatchObject({ url_pagamento: "https://sandbox.asaas.com/i/pay_000002", pix_copia_e_cola: null });
  else expect(cartao.json().erro).toContain("Utilize Pix");
});

it("guarda a inscrição quando o provedor falha e reaproveita a cobrança perdida", async () => {
  const corpo = pedido();
  asaas.estado.modo = "FORA_DO_AR";
  const caiu = await comprar(corpo);
  expect([caiu.statusCode, caiu.headers["retry-after"]]).toEqual([502, "10"]);
  expect(caiu.json().erro).toContain("Sua inscrição foi guardada");
  const [transacao] = await online();
  expect(transacao).toMatchObject({ status: "PENDENTE", gateway_payment_id: null });
  expect((await banco.db.select().from(cobrancas_online))[0]).toMatchObject({ status: "FALHOU", tentativas: 1 });

  // A cobrança nasceu no provedor, mas a resposta se perdeu: a tentativa seguinte precisa encontrá-la, não criar outra.
  asaas.estado.modo = "PERDE_RESPOSTA";
  expect((await comprar(corpo)).statusCode).toBe(502);
  expect(asaas.estado.cobrancas).toHaveLength(1);
  asaas.estado.modo = "NORMAL";
  const pronta = await comprar(corpo);
  expect(pronta.statusCode, pronta.body).toBe(201);
  expect(asaas.estado.cobrancas).toHaveLength(1);
  expect(await online()).toMatchObject([{ id: transacao?.id, gateway_payment_id: "pay_000001" }]);
  expect((await banco.db.select().from(cobrancas_online))[0]).toMatchObject({ status: "ABERTA", tentativas: 3, reservada_ate: null });
});

it("não pede duas cobranças ao mesmo tempo nem repete dados do pagador na recusa", async () => {
  const corpo = pedido();
  let liberar: () => void = () => undefined;
  asaas.estado.espera = new Promise((pronto) => { liberar = pronto; });
  const primeira = comprar(corpo);
  await expect.poll(async () => (await banco.db.select().from(cobrancas_online))[0]?.reservada_ate ?? null).not.toBeNull();
  const simultanea = await comprar(corpo);
  expect([simultanea.statusCode, simultanea.headers["retry-after"]]).toEqual([503, "3"]);
  liberar();
  expect((await primeira).statusCode).toBe(201);
  expect(asaas.estado.cobrancas).toHaveLength(1);

  asaas.estado.modo = "RECUSA";
  const recusada = await comprar(pedido());
  expect(recusada.statusCode).toBe(502);
  expect(recusada.body).not.toContain("11144477735");
});

it("lê os avisos do Asaas, inclusive antes de a cobrança terminar de ser gravada", async () => {
  asaas.estado.modo = "PERDE_RESPOSTA";
  expect((await comprar(pedido())).statusCode).toBe(502);
  const [transacao] = await online();
  if (!transacao) throw new Error("Transação ausente.");
  expect((await avisar(evento("PAYMENT_RECEIVED", transacao.id), "token-errado-com-mais-de-trinta-e-dois-caracteres")).statusCode).toBe(401);
  expect((await avisar(evento("PAYMENT_CREATED", transacao.id))).json()).toEqual({ recebido: true, situacao: "IGNORADO" });
  const pago = evento("PAYMENT_RECEIVED", transacao.id);
  expect([(await avisar(pago)).json(), (await avisar(pago)).json(), (await avisar(pago)).json()].map(({ situacao }) => situacao)).toEqual(["APLICADO", "REPETIDO", "REPETIDO"]);
  // O líquido informado pelo provedor corrige a taxa prevista; o repasse da entidade não muda.
  expect((await online())[0]).toMatchObject({ status: "PAGO", gateway_payment_id: "pay_000001", taxa_gateway_centavos: 199, valor_liquido_ctg_centavos: 10_000 });
  expect((await banco.db.select().from(inscricoes).where(eq(inscricoes.id, transacao.inscricao_id ?? "")))[0]).toMatchObject({ status_pagamento: "PAGO" });

  for (const [event, mudancas, situacao] of [
    ["PAYMENT_CONFIRMED", {}, "IGNORADO"], ["PAYMENT_PARTIALLY_REFUNDED", {}, "CONFERIR"], ["PAYMENT_CHARGEBACK_REQUESTED", {}, "CONFERIR"], ["PAYMENT_RECEIVED", { status: "RECEIVED_IN_CASH" }, "CONFERIR"],
    ["PAYMENT_RECEIVED", { id: "pay_999999" }, "CONFERIR"], ["EVENTO_QUE_AINDA_NAO_EXISTE", {}, "IGNORADO"], ["PAYMENT_REFUNDED", {}, "APLICADO"],
  ] as const) expect((await avisar(evento(event, transacao.id, mudancas))).json(), event).toEqual({ recebido: true, situacao });
  expect((await avisar({ id: `evt_${v7()}`, event: "ACCOUNT_STATUS_UPDATED" })).json()).toEqual({ recebido: true, situacao: "IGNORADO" });
  expect((await avisar(evento("PAYMENT_RECEIVED", "de-outro-sistema", { id: "pay_777777" }))).json()).toEqual({ recebido: true, situacao: "DESCONHECIDO" });
});

it("não cobra pelo Asaas antes de a conta da entidade ser aprovada", async () => {
  await banco.db.update(tenants).set({ kyc_subconta_aprovado: 0 }).where(eq(tenants.id, tenantId));
  expect((await comprar(pedido())).statusCode).toBe(409);
  expect(asaas.estado.pedidos).toEqual([]);
});

it("lê a configuração do ambiente e recusa o que é incompleto ou inseguro", () => {
  const base = { GATEWAY_PIX_FEE_CENTAVOS: "199", GATEWAY_PIX_FEE_BPS: "0", GATEWAY_CARD_FEE_CENTAVOS: "49", GATEWAY_CARD_FEE_BPS: "299" };
  const sandbox = { ...base, PAYMENT_PROVIDER: "SANDBOX", SANDBOX_WEBHOOK_SECRET: "s".repeat(32) };
  expect(lerPagamentos({})).toBeUndefined();
  expect(lerPagamentos(sandbox)).toEqual([{ provedor: "SANDBOX", segredoWebhook: "s".repeat(32), taxas }]);
  expect(() => lerPagamentos({ ...sandbox, NODE_ENV: "production" })).toThrow("não pode ser usado em produção");
  expect(() => lerPagamentos({ ...sandbox, GATEWAY_PIX_FEE_CENTAVOS: "1,99" })).toThrow("GATEWAY_PIX_FEE_CENTAVOS");
  expect(() => lerPagamentos({ ...base, PAYMENT_PROVIDER: "ASAAS" })).toThrow("ASAAS_API_URL");
  const asaasCompleto = { ...base, PAYMENT_PROVIDER: "ASAAS", ASAAS_API_URL: "https://api-sandbox.asaas.com", ASAAS_API_KEY: "$aact_hmlg_chave", ASAAS_WEBHOOK_TOKEN: tokenWebhook, PUBLIC_API_URL: "https://api.exemplo.com.br", ASAAS_ALERT_EMAIL: "avisos@exemplo.com.br" };
  expect(lerPagamentos(asaasCompleto)).toEqual([{ provedor: "ASAAS", apiUrl: "https://api-sandbox.asaas.com", chaveApi: "$aact_hmlg_chave", tokenWebhook, apiPublica: "https://api.exemplo.com.br", emailAvisos: "avisos@exemplo.com.br", taxas }]);
  for (const falta of ["ASAAS_API_KEY", "ASAAS_WEBHOOK_TOKEN", "PUBLIC_API_URL", "ASAAS_ALERT_EMAIL"]) expect(() => lerPagamentos({ ...asaasCompleto, [falta]: undefined }), falta).toThrow(falta);
  expect(() => lerPagamentos({ PAYMENT_PROVIDER: "OUTRO", ...base })).toThrow("SANDBOX, ASAAS ou MERCADO_PAGO");
  expect(lerProxies({ TRUSTED_PROXIES: " 10.0.0.0/8, loopback ," })).toEqual(["10.0.0.0/8", "loopback"]);
});

it("parcela no cartão com um repasse por parcela e casa cada aviso com a parcela certa", async () => {
  const dia = (dias: number) => new Date(Date.now() + dias * 86_400_000).toISOString().slice(0, 10);
  await banco.db.update(rodeios).set({ data_inicio: dia(60), data_fim: dia(62), cartao_parcelas_max: 3 }).where(eq(rodeios.slug, slug));
  const corpo = pedido({ metodo: "CARTAO_CREDITO", plano: { forma: "CARTAO_PARCELADO", parcelas: 3 } });
  asaas.estado.modo = "PERDE_RESPOSTA";
  expect((await comprar(corpo)).statusCode).toBe(502);
  asaas.estado.modo = "NORMAL";
  const resposta = await comprar(corpo);
  expect(resposta.statusCode, resposta.body).toBe(201);
  // A resposta perdida não gera outro parcelamento, e a pessoa paga tudo em uma página só.
  expect(asaas.estado.cobrancas).toHaveLength(3);
  expect(cobrancaPublicaSchema.parse(resposta.json())).toMatchObject({ forma: "CARTAO_PARCELADO", partes: [{ parcelas: 3, url_pagamento: "https://sandbox.asaas.com/i/pay_000001" }] });
  const parcelas = (await online()).sort((a, b) => (a.parcela_numero ?? 0) - (b.parcela_numero ?? 0)), [primeira, segunda, terceira] = parcelas;
  if (!primeira || !segunda || !terceira) throw new Error("Parcelas ausentes.");
  expect(parcelas.map(({ gateway_payment_id }) => gateway_payment_id)).toEqual(["pay_000001", "pay_000002", "pay_000003"]);
  for (const cobranca of asaas.estado.cobrancas) expect(cobranca).toMatchObject({ value: primeira.valor_bruto_centavos / 100, split: [{ walletId: carteira, fixedValue: primeira.valor_liquido_ctg_centavos / 100 }] });

  // A referência é a mesma nas três: quem diz qual parcela é são o identificador e o número.
  const daParcela = (event: string, indice: number) => { const cobranca = asaas.estado.cobrancas[indice]; if (!cobranca) throw new Error("Cobrança ausente."); return evento(event, primeira.id, { id: cobranca.id, value: cobranca.value, netValue: cobranca.value - 0.6, billingType: "CREDIT_CARD", status: "CONFIRMED", installment: cobranca.installment, installmentNumber: cobranca.installmentNumber }); };
  const status = async () => (await banco.db.select().from(inscricoes).where(eq(inscricoes.id, primeira.inscricao_id ?? "")))[0]?.status_pagamento;
  for (const [indice, esperado] of [[2, "PARCIAL"], [0, "PARCIAL"], [1, "PAGO"]] as const) {
    expect((await avisar(daParcela("PAYMENT_CONFIRMED", indice))).json()).toEqual({ recebido: true, situacao: "APLICADO" });
    expect(await status()).toBe(esperado);
  }
  expect((await online()).every((item) => item.status === "PAGO" && item.disponivel_em === null)).toBe(true);
  expect((await avisar(daParcela("PAYMENT_RECEIVED", 0))).json()).toEqual({ recebido: true, situacao: "APLICADO" });
  expect((await online()).filter(({ disponivel_em }) => disponivel_em !== null).map(({ id }) => id)).toEqual([primeira.id]);
  expect((await avisar(daParcela("PAYMENT_CHARGEBACK_REQUESTED", 1))).json()).toEqual({ recebido: true, situacao: "CONFERIR" });
});

it("não se perde quando o aviso da parcela chega antes de o parcelamento terminar de ser gravado", async () => {
  await banco.db.update(rodeios).set({ data_inicio: new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10), data_fim: new Date(Date.now() + 61 * 86_400_000).toISOString().slice(0, 10), cartao_parcelas_max: 2 }).where(eq(rodeios.slug, slug));
  asaas.estado.modo = "PERDE_RESPOSTA";
  expect((await comprar(pedido({ metodo: "CARTAO_CREDITO", plano: { forma: "CARTAO_PARCELADO", parcelas: 2 } }))).statusCode).toBe(502);
  const [cobranca] = asaas.estado.cobrancas.slice(1), transacao = (await online()).find(({ parcela_numero }) => parcela_numero === 1);
  if (!cobranca || !transacao) throw new Error("Parcelamento ausente.");
  const semNumero = evento("PAYMENT_CONFIRMED", transacao.id, { id: "pay_000009", value: cobranca.value, installment: cobranca.installment });
  expect((await avisar(semNumero)).json().situacao).toBe("CONFERIR");
  expect((await avisar(evento("PAYMENT_CONFIRMED", transacao.id, { id: cobranca.id, value: cobranca.value, netValue: cobranca.value - 0.6, installment: cobranca.installment, installmentNumber: 2 }))).json().situacao).not.toBe("DESCONHECIDO");
  expect((await online()).find(({ parcela_numero }) => parcela_numero === 1)?.status).toBe("PENDENTE");
});

const emDias = (dias: number) => new Date(Date.now() + dias * 86_400_000).toISOString().slice(0, 10);
const abrirCartao = (parcelas: number, comecaEm = 60) => banco.db.update(rodeios).set({ data_inicio: emDias(comecaEm), data_fim: emDias(comecaEm + 2), aceitar_cartao_online: 1, cartao_cutoff_dias_antes: 5, cartao_parcelas_max: parcelas }).where(eq(rodeios.slug, slug));
const noCartao = (parcelas = 1) => pedido({ metodo: "CARTAO_CREDITO", ...(parcelas > 1 ? { plano: { forma: "CARTAO_PARCELADO", parcelas } } : {}) });
const emOrdem = async () => (await online()).sort((a, b) => (a.parcela_numero ?? 0) - (b.parcela_numero ?? 0));
const avisarParcela = async (indice: number, event = "PAYMENT_CONFIRMED", mudancas: object = {}) => {
  const cobranca = asaas.estado.cobrancas[indice];
  if (!cobranca) throw new Error("Cobrança ausente.");
  return (await avisar(evento(event, cobranca.externalReference, { id: cobranca.id, value: cobranca.value, netValue: cobranca.value - 0.6, billingType: "CREDIT_CARD", status: "CONFIRMED", installment: cobranca.installment, installmentNumber: cobranca.installmentNumber, ...mudancas }))).json().situacao;
};

it.each([[[0]], [[2]], [[0, 1, 2]]])("completa o parcelamento quando os avisos das parcelas %j chegam antes da resposta perdida", async (avisadas) => {
  await abrirCartao(3); asaas.estado.modo = "PERDE_RESPOSTA";
  const corpo = noCartao(3);
  expect((await comprar(corpo)).statusCode).toBe(502);
  for (const indice of avisadas) expect(await avisarParcela(indice)).toBe("APLICADO");
  // Falha de novo durante a recuperação: nada do que já foi pago se perde.
  if (avisadas.length < 3) { asaas.estado.modo = "FORA_DO_AR"; expect((await comprar(corpo)).statusCode).toBe(502); }
  asaas.estado.modo = "NORMAL";
  const pronta = await comprar(corpo);
  expect(pronta.statusCode, pronta.body).toBe(201);
  expect(asaas.estado.cobrancas).toHaveLength(3);
  expect((await emOrdem()).map(({ gateway_payment_id, status }) => [gateway_payment_id, status])).toEqual([0, 1, 2].map((indice) => [`pay_00000${indice + 1}`, avisadas.includes(indice) ? "PAGO" : "PENDENTE"]));
  const { situacao, partes: [plano] } = cobrancaPublicaSchema.parse(pronta.json());
  expect(situacao).toBe(avisadas.length === 3 ? "PAGA" : "PAGA_EM_PARTE");
  if (avisadas.length < 3) expect(plano?.url_pagamento).toContain("https://sandbox.asaas.com/i/pay_00000");
  // Os avisos que faltam continuam casando com a parcela certa.
  for (const indice of [0, 1, 2]) if (!avisadas.includes(indice)) expect(await avisarParcela(indice)).toBe("APLICADO");
  expect((await online()).every(({ status }) => status === "PAGO")).toBe(true);
});

it("duas recuperações ao mesmo tempo não criam outro plano", async () => {
  await abrirCartao(2);
  const corpo = noCartao(2);
  asaas.estado.modo = "PERDE_RESPOSTA";
  expect((await comprar(corpo)).statusCode).toBe(502);
  expect(await avisarParcela(1)).toBe("APLICADO");
  asaas.estado.modo = "NORMAL";
  let liberar: () => void = () => undefined;
  asaas.estado.espera = new Promise((pronto) => { liberar = pronto; });
  const primeira = comprar(corpo);
  await expect.poll(async () => (await banco.db.select().from(cobrancas_online)).filter(({ reservada_ate }) => reservada_ate !== null).length).toBe(1);
  expect((await comprar(corpo)).statusCode).toBe(503);
  // A outra parcela é paga com a recuperação em curso.
  expect(await avisarParcela(0)).toBe("APLICADO");
  liberar();
  expect((await primeira).statusCode).toBe(201);
  expect(asaas.estado.cobrancas).toHaveLength(2);
  expect((await emOrdem()).map(({ gateway_payment_id, status }) => [gateway_payment_id, status])).toEqual([["pay_000001", "PAGO"], ["pay_000002", "PAGO"]]);
  expect((await banco.db.select().from(cobrancas_online)).map(({ status }) => status)).toEqual(["ENCERRADA", "ENCERRADA"]);
});

it("com uma parcela já avisada, recupera o plano ou espera, mas nunca cria outro", async () => {
  await abrirCartao(2);
  const corpo = noCartao(2);
  asaas.estado.modo = "PERDE_RESPOSTA";
  expect((await comprar(corpo)).statusCode).toBe(502);
  expect(await avisarParcela(0)).toBe("APLICADO");
  asaas.estado.modo = "NORMAL";
  const guardadas = asaas.estado.cobrancas.splice(0);
  expect((await comprar(corpo)).statusCode).toBe(502);
  expect(asaas.estado.cobrancas).toEqual([]);
  // Um plano que não é o da parcela avisada também não serve.
  asaas.estado.cobrancas.push(...guardadas.map((cobranca) => ({ ...cobranca, id: cobranca.id.replace("pay_0", "pay_9") })));
  expect((await comprar(corpo)).statusCode).toBe(502);
  expect((await emOrdem()).map(({ gateway_payment_id }) => gateway_payment_id)).toEqual(["pay_000001", null]);
});

it.each([1, 2])("repetir o pedido de cartão em %i vez(es) dentro do prazo de bloqueio não cria cobrança, mas recupera a que já existe", async (parcelas) => {
  await abrirCartao(2);
  const perdida = noCartao(parcelas), criada = noCartao(parcelas);
  asaas.estado.modo = "FORA_DO_AR"; expect((await comprar(perdida)).statusCode).toBe(502);
  asaas.estado.modo = "PERDE_RESPOSTA"; expect((await comprar(criada)).statusCode).toBe(502);
  expect(asaas.estado.cobrancas).toHaveLength(parcelas);
  asaas.estado.modo = "NORMAL"; await abrirCartao(2, 4);
  const recusada = await comprar(perdida);
  expect([recusada.statusCode, recusada.json().erro]).toEqual([409, "Vendas no cartão encerram 5 dias antes do rodeio. Utilize Pix."]);
  expect(asaas.estado.cobrancas).toHaveLength(parcelas);
  expect((await comprar(criada)).statusCode).toBe(201);
  expect(asaas.estado.cobrancas).toHaveLength(parcelas);
  // O Pix continua valendo até o fim das inscrições.
  const pix = pedido(); asaas.estado.modo = "FORA_DO_AR"; expect((await comprar(pix)).statusCode).toBe(502);
  asaas.estado.modo = "NORMAL"; expect((await comprar(pix)).statusCode).toBe(201);
});

it("aviso de dinheiro liberado com outro valor vai para conferência e não muda o lançamento", async () => {
  await abrirCartao(1);
  expect((await comprar(noCartao())).statusCode).toBe(201);
  const valor = asaas.estado.cobrancas[0]?.value ?? 0;
  expect(await avisarParcela(0)).toBe("APLICADO");
  const antes = await online();
  for (const value of [valor - 0.01, valor + 0.01, 1]) expect(await avisarParcela(0, "PAYMENT_RECEIVED", { value })).toBe("CONFERIR");
  expect(await online()).toEqual(antes);
  expect(await avisarParcela(0, "PAYMENT_RECEIVED")).toBe("APLICADO");
  expect((await online())[0]?.disponivel_em).not.toBeNull();
});

it("guarda quanto já voltou em uma devolução parcial, contando só o que foi feito", async () => {
  expect((await comprar(pedido())).statusCode).toBe(201);
  const [transacao] = await online();
  if (!transacao) throw new Error("Transação ausente.");
  expect((await avisar(evento("PAYMENT_RECEIVED", transacao.id))).json().situacao).toBe("APLICADO");
  const devolver = async (refunds: object[]) => { expect((await avisar(evento("PAYMENT_PARTIALLY_REFUNDED", transacao.id, { refunds }))).json().situacao).toBe("CONFERIR"); return (await online())[0]; };
  const feita = (value: number) => ({ dateCreated: "2026-12-22 10:00:00", status: "DONE", value, description: null, refundedSplits: [] as { id: string; value: number; done: boolean }[] });
  expect(await devolver([{ ...feita(20), status: "PENDING" }])).toMatchObject({ status: "PAGO", estornado_centavos: 0 });
  expect(await devolver([feita(20)])).toMatchObject({ status: "PAGO", estornado_centavos: 2_000, estornado_entidade_centavos: 0 });
  expect(await devolver([feita(20), feita(10.5)])).toMatchObject({ estornado_centavos: 3_050 });
  // Só sai da entidade o que o Asaas diz ter tirado do repasse dela, e depois de tirado.
  const comRepasse = (done: boolean) => [feita(20), { ...feita(10.5), refundedSplits: [{ id: "split_1", value: 10, done }] }];
  expect(await devolver(comRepasse(false))).toMatchObject({ estornado_centavos: 3_050, estornado_entidade_centavos: 0 });
  expect(await devolver(comRepasse(true))).toMatchObject({ estornado_centavos: 3_050, estornado_entidade_centavos: 1_000 });
  // Aviso antigo que chega depois não diminui o que já voltou.
  expect(await devolver([feita(20)])).toMatchObject({ estornado_centavos: 3_050, estornado_entidade_centavos: 1_000 });
  expect((await banco.db.select().from(inscricoes).where(eq(inscricoes.id, transacao.inscricao_id ?? "")))[0]).toMatchObject({ status_pagamento: "PAGO", valor_pago_centavos: 10_000 });
});
