import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import { cobrancaPublicaSchema, TERMO_INSCRICAO } from "@gestao-campeira/contracts";
import { cobrancas_online, inscricoes, openDatabase, tenants, transacoes_financeiras } from "@gestao-campeira/db";
import { eq } from "drizzle-orm";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { lerPagamentos, lerProxies } from "../src/adapters/ambiente.js";
import { criarApi } from "../src/app.js";
import { prepararBancos } from "./apoio-bancos.js";

// Servidor local escrito a partir da documentação pública do Asaas. Prova o nosso lado do contrato; não substitui um teste no sandbox deles.
const tenantId = "018f7f11-0000-7000-8000-000000000001", slug = "38-rodeio-santo-angelo", individualId = "018f7f11-0000-7000-8000-000000000018";
const chaveApi = "$aact_hmlg_chave-exclusiva-de-teste", tokenWebhook = "token-do-webhook-exclusivo-para-teste-automatizado", carteira = "carteira-da-entidade-de-teste";
const taxas = { pix: { fixoCentavos: 199, percentualBps: 0 }, cartao: { fixoCentavos: 49, percentualBps: 299 } };
const cobrancaSchema = z.strictObject({
  customer: z.string(), billingType: z.enum(["PIX", "CREDIT_CARD"]), value: z.number(), dueDate: z.iso.date(), description: z.string().max(500), externalReference: z.string(),
  split: z.array(z.strictObject({ walletId: z.string(), fixedValue: z.number() })),
});
type Modo = "NORMAL" | "FORA_DO_AR" | "PERDE_RESPOSTA" | "RECUSA";
type Registro = z.infer<typeof cobrancaSchema> & { id: string; deleted: boolean; invoiceUrl: string };
let modo: Modo, cobrancas: Registro[], clientes: unknown[], cabecalhos: IncomingMessage["headers"][], espera: Promise<void> | undefined;
let provedor: Server, modelo: Awaited<ReturnType<typeof prepararBancos>>, copia: Awaited<ReturnType<typeof modelo.copiar>>, api: Awaited<ReturnType<typeof criarApi>>, banco: Awaited<ReturnType<typeof openDatabase>>;

const lerCorpo = async (request: IncomingMessage): Promise<unknown> => {
  const partes: Buffer[] = [];
  for await (const parte of request) partes.push(Buffer.from(parte));
  return JSON.parse(Buffer.concat(partes).toString("utf8"));
};

beforeAll(async () => { modelo = await prepararBancos("camp-asaas", { "cloud.db": "demonstracao" }); }, 40_000);
afterAll(() => modelo.apagar());
beforeEach(async () => {
  modo = "NORMAL"; cobrancas = []; clientes = []; cabecalhos = []; espera = undefined;
  provedor = createServer((request, response) => {
    const responder = (status: number, corpo: object) => { response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(corpo)); };
    void (async () => {
      cabecalhos.push(request.headers);
      const url = new URL(request.url ?? "/", "http://asaas.local");
      if (request.headers.access_token !== chaveApi) return responder(401, { errors: [{ code: "invalid_access_token", description: "A chave de API é inválida" }] });
      if (modo === "FORA_DO_AR") return void request.socket.destroy();
      if (request.method === "GET" && url.pathname === "/v3/payments") {
        await espera;
        return responder(200, { object: "list", hasMore: false, data: cobrancas.filter(({ externalReference }) => externalReference === url.searchParams.get("externalReference")) });
      }
      if (request.method === "POST" && url.pathname === "/v3/customers") { clientes.push(await lerCorpo(request)); return responder(200, { object: "customer", id: "cus_000001" }); }
      if (request.method === "POST" && url.pathname === "/v3/payments") {
        const corpo = cobrancaSchema.parse(await lerCorpo(request));
        if (modo === "RECUSA") return responder(400, { errors: [{ code: "invalid_customer", description: "O cliente Pagador de Teste 11144477735 não existe" }] });
        const id = `pay_${String(cobrancas.length + 1).padStart(6, "0")}`;
        cobrancas.push({ ...corpo, id, deleted: false, invoiceUrl: `https://sandbox.asaas.com/i/${id}` });
        if (modo === "PERDE_RESPOSTA") return void request.socket.destroy();
        return responder(200, { object: "payment", ...cobrancas.at(-1), atributoNovo: "o Asaas pode acrescentar campos" });
      }
      if (request.method === "GET" && /^\/v3\/payments\/pay_\d+\/pixQrCode$/.test(url.pathname)) return responder(200, { encodedImage: "aW1hZ2Vt", payload: "00020101021226730014br.gov.bcb.pix-exemplo", expirationDate: "2027-12-22 23:59:59" });
      return responder(404, { errors: [{ code: "not_found", description: "" }] });
    })().catch(() => responder(500, {}));
  });
  await new Promise<void>((pronto) => { provedor.listen(0, "127.0.0.1", pronto); });
  const endereco = provedor.address();
  if (typeof endereco !== "object" || endereco === null) throw new Error("Servidor de teste sem porta.");
  copia = await modelo.copiar();
  const databaseUrl = copia.url("cloud.db");
  banco = await openDatabase({ url: databaseUrl });
  await banco.db.update(tenants).set({ gateway_provider: "ASAAS", gateway_subaccount_id: carteira, kyc_subconta_aprovado: 1 }).where(eq(tenants.id, tenantId));
  api = await criarApi({ jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", databaseUrl, pagamentos: { provedor: "ASAAS", apiUrl: `http://127.0.0.1:${endereco.port}`, chaveApi, tokenWebhook, taxas } });
}, 40_000);
afterEach(async () => {
  banco.client.close(); await api.close();
  await new Promise<void>((pronto) => { provedor.close(() => pronto()); provedor.closeAllConnections(); });
  await copia.apagar();
});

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
  expect(clientes).toEqual([{ name: "Pagador de Teste", cpfCnpj: "11144477735", externalReference: transacao?.id, notificationDisabled: true }]);
  expect(cobrancas).toEqual([expect.objectContaining({ customer: "cus_000001", billingType: "PIX", value: 105.99, externalReference: transacao?.id, split: [{ walletId: carteira, fixedValue: 100 }] })]);
  expect(transacao?.gateway_payment_id).toBe("pay_000001");
  expect(cabecalhos.every((item) => item["user-agent"] === "GestaoCampeira")).toBe(true);

  const cartao = await comprar(pedido({ metodo: "CARTAO_CREDITO" }));
  if (cartao.statusCode === 201) expect(cobrancaPublicaSchema.parse(cartao.json())).toMatchObject({ url_pagamento: "https://sandbox.asaas.com/i/pay_000002", pix_copia_e_cola: null });
  else expect(cartao.json().erro).toContain("Utilize Pix");
});

it("guarda a inscrição quando o provedor falha e reaproveita a cobrança perdida", async () => {
  const corpo = pedido();
  modo = "FORA_DO_AR";
  const caiu = await comprar(corpo);
  expect([caiu.statusCode, caiu.headers["retry-after"]]).toEqual([502, "10"]);
  expect(caiu.json().erro).toContain("Sua inscrição foi guardada");
  const [transacao] = await online();
  expect(transacao).toMatchObject({ status: "PENDENTE", gateway_payment_id: null });
  expect((await banco.db.select().from(cobrancas_online))[0]).toMatchObject({ status: "FALHOU", tentativas: 1 });

  // A cobrança nasceu no provedor, mas a resposta se perdeu: a tentativa seguinte precisa encontrá-la, não criar outra.
  modo = "PERDE_RESPOSTA";
  expect((await comprar(corpo)).statusCode).toBe(502);
  expect(cobrancas).toHaveLength(1);
  modo = "NORMAL";
  const pronta = await comprar(corpo);
  expect(pronta.statusCode, pronta.body).toBe(201);
  expect(cobrancas).toHaveLength(1);
  expect(await online()).toMatchObject([{ id: transacao?.id, gateway_payment_id: "pay_000001" }]);
  expect((await banco.db.select().from(cobrancas_online))[0]).toMatchObject({ status: "ABERTA", tentativas: 3, reservada_ate: null });
});

it("não pede duas cobranças ao mesmo tempo nem repete dados do pagador na recusa", async () => {
  const corpo = pedido();
  let liberar: () => void = () => undefined;
  espera = new Promise((pronto) => { liberar = pronto; });
  const primeira = comprar(corpo);
  await expect.poll(async () => (await banco.db.select().from(cobrancas_online))[0]?.reservada_ate ?? null).not.toBeNull();
  const simultanea = await comprar(corpo);
  expect([simultanea.statusCode, simultanea.headers["retry-after"]]).toEqual([503, "3"]);
  liberar();
  expect((await primeira).statusCode).toBe(201);
  expect(cobrancas).toHaveLength(1);

  modo = "RECUSA";
  const recusada = await comprar(pedido());
  expect(recusada.statusCode).toBe(502);
  expect(recusada.body).not.toContain("11144477735");
});

it("lê os avisos do Asaas, inclusive antes de a cobrança terminar de ser gravada", async () => {
  modo = "PERDE_RESPOSTA";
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
  expect(cabecalhos).toEqual([]);
});

it("lê a configuração do ambiente e recusa o que é incompleto ou inseguro", () => {
  const base = { GATEWAY_PIX_FEE_CENTAVOS: "199", GATEWAY_PIX_FEE_BPS: "0", GATEWAY_CARD_FEE_CENTAVOS: "49", GATEWAY_CARD_FEE_BPS: "299" };
  const sandbox = { ...base, PAYMENT_PROVIDER: "SANDBOX", SANDBOX_WEBHOOK_SECRET: "s".repeat(32) };
  expect(lerPagamentos({})).toBeUndefined();
  expect(lerPagamentos(sandbox)).toEqual({ provedor: "SANDBOX", segredoWebhook: "s".repeat(32), taxas });
  expect(() => lerPagamentos({ ...sandbox, NODE_ENV: "production" })).toThrow("não pode ser usado em produção");
  expect(() => lerPagamentos({ ...sandbox, GATEWAY_PIX_FEE_CENTAVOS: "1,99" })).toThrow("GATEWAY_PIX_FEE_CENTAVOS");
  expect(() => lerPagamentos({ ...base, PAYMENT_PROVIDER: "ASAAS" })).toThrow("ASAAS_API_URL");
  expect(() => lerPagamentos({ PAYMENT_PROVIDER: "OUTRO", ...base })).toThrow("SANDBOX ou ASAAS");
  expect(lerProxies({ TRUSTED_PROXIES: " 10.0.0.0/8, loopback ," })).toEqual(["10.0.0.0/8", "loopback"]);
});
