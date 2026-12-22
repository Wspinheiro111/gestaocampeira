import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { eq } from "drizzle-orm";
import { v7 } from "uuid";
import { audit_logs, mutation_receipts, openDatabase, rodeios, sessoes_caixa, tenants, usuarios } from "@gestao-campeira/db";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { lerErp } from "../src/adapters/ambiente.js";
import { erpSchema } from "../src/adapters/erp.js";
import { criarApi } from "../src/app.js";
import { prepararBancos } from "./apoio-bancos.js";
import { criarTesoureiro, pagarAntes, QUANDO, TESOUREIRO } from "./apoio-creditos.js";
import { INDIVIDUAL, RODEIO, TENANT } from "./apoio-operacao.js";
import type { Banco } from "./apoio-operacao.js";

/** Um ERP de verdade do outro lado da rede: servidor HTTP local, que o teste manda aceitar, recusar, desviar ou derrubar a conexão. */
type Recebido = { url: string; headers: IncomingHttpHeaders; corpo: string };
let recebidos: Recebido[] = [], comportamento: "ACEITA" | "RECUSA" | "DESVIA" | "DERRUBA" = "ACEITA";
const erp = createServer((pedido, resposta) => {
  const partes: Buffer[] = [];
  pedido.on("data", (parte: Buffer) => partes.push(parte));
  pedido.on("end", () => {
    recebidos.push({ url: pedido.url ?? "", headers: pedido.headers, corpo: Buffer.concat(partes).toString("utf8") });
    if (comportamento === "DERRUBA") return void pedido.socket.destroy();
    if (comportamento === "DESVIA") return void resposta.writeHead(302, { location: "/outro" }).end();
    resposta.writeHead(comportamento === "ACEITA" ? 202 : 500).end("detalhe interno do outro sistema");
  });
});
const SEGREDO = "segredo-do-erp-exclusivo-para-teste-automatizado", ROTA = `/api/v1/relatorios/rodeios/${RODEIO}/fechamento-financeiro`;
let modelo: Awaited<ReturnType<typeof prepararBancos>>, urlPadrao = "";
beforeAll(async () => {
  modelo = await prepararBancos("camp-erp", { "cloud.db": "demonstracao" });
  await new Promise<void>((pronto) => { erp.listen(0, "127.0.0.1", pronto); });
  const endereco = z.object({ port: z.number() }).parse(erp.address());
  urlPadrao = `http://127.0.0.1:${endereco.port}/fechamentos`;
}, 40_000);
afterAll(async () => { erp.closeAllConnections(); await new Promise((pronto) => { erp.close(pronto); }); await modelo.apagar(); });

let copia: Awaited<ReturnType<typeof modelo.copiar>>, banco: Banco;
const abertas: Awaited<ReturnType<typeof criarApi>>[] = [];
const abrir = async (extra: Partial<Parameters<typeof criarApi>[0]> = {}) => {
  const api = await criarApi({ jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", portalUrl: "https://rodeio.example", databaseUrl: copia.url("cloud.db"), ...extra });
  abertas.push(api);
  return api;
};
beforeEach(async () => {
  recebidos = []; comportamento = "ACEITA";
  copia = await modelo.copiar();
  banco = await openDatabase({ url: copia.url("cloud.db") });
  await criarTesoureiro(banco.db);
  await pagarAntes(banco.db, INDIVIDUAL, [10000, 10001]);
});
afterEach(async () => { banco.client.close(); await Promise.all(abertas.splice(0).map((api) => api.close())); await copia.apagar(); });

const encerrar = () => banco.db.update(rodeios).set({ status: "ENCERRADO" }).where(eq(rodeios.id, RODEIO));
const envios = () => banco.db.select().from(audit_logs).where(eq(audit_logs.acao, "ENVIAR_FECHAMENTO_ERP"));
function tesouraria(api: Awaited<ReturnType<typeof criarApi>>, usuario = TESOUREIRO) {
  const headers = { authorization: `Bearer ${api.jwt.sign({ sub: usuario, tenant_id: TENANT, rodeio_id: RODEIO })}` };
  return { enviar: (payload: object = { client_mutation_id: v7() }) => api.inject({ method: "POST", url: `${ROTA}/enviar-erp`, headers, payload }), erp: async () => (await api.inject({ method: "GET", url: ROTA, headers })).json().erp };
}

it("envia os totais assinados uma vez por solicitação, só depois que o rodeio acaba", async () => {
  const [secretaria] = await banco.db.select().from(usuarios).where(eq(usuarios.role, "SECRETARIA"));
  if (!secretaria) throw new Error("Conta ausente.");
  await banco.db.insert(sessoes_caixa).values({ id: v7(), tenant_id: TENANT, rodeio_id: RODEIO, operador_id: secretaria.id, saldo_inicial_centavos: 5000, saldo_declarado_fechamento_centavos: 5000, aberto_em: QUANDO, fechado_em: QUANDO });
  const { enviar, erp: situacaoErp } = tesouraria(await abrir({ erp: { urlPadrao, segredo: SEGREDO } }));
  expect((await enviar()).json()).toEqual({ erro: "O fechamento só pode ser enviado ao ERP depois que o rodeio acabar." });
  expect(recebidos).toHaveLength(0);
  await encerrar();
  expect(await situacaoErp()).toEqual({ configurado: true, enviado_em: null });
  const pedido = { client_mutation_id: v7() };
  const resposta = await enviar(pedido);
  expect(resposta.statusCode, resposta.body).toBe(200);
  expect(resposta.headers["cache-control"]).toBe("no-store");
  expect(resposta.json()).toMatchObject({ rodeio_id: RODEIO, situacao: "FECHADO" });

  const [envio] = recebidos;
  if (!envio) throw new Error("Nada chegou ao ERP.");
  const { "webhook-id": id, "webhook-timestamp": segundos, "webhook-signature": assinatura, "content-type": tipo } = envio.headers;
  expect([id, segundos, tipo]).toEqual([pedido.client_mutation_id, String(Math.floor(Date.parse(resposta.json().enviado_em) / 1000)), "application/json"]);
  expect(assinatura).toBe(`v1,${createHmac("sha256", SEGREDO).update(`${id}.${segundos}.${envio.corpo}`).digest("base64")}`);
  const conteudo = JSON.parse(envio.corpo);
  expect(conteudo).toMatchObject({ tipo: "fechamento_financeiro", versao: 1, enviado_em: resposta.json().enviado_em, situacao: "FECHADO", rodeio: { id: RODEIO }, saldo: { realizado_centavos: 20001, piso_complementar_centavos: 40000 }, turnos: [{ esperado_centavos: 5000, diferenca_centavos: 0 }] });
  expect(conteudo).not.toHaveProperty("erp");
  expect(conteudo.turnos[0]).not.toHaveProperty("operador");
  expect(envio.corpo).not.toContain(secretaria.nome);

  // Repetir a mesma solicitação não reenvia; uma nova manda a posição atual com outro número.
  expect((await enviar(pedido)).json()).toEqual(resposta.json());
  expect(recebidos).toHaveLength(1);
  expect(await envios()).toMatchObject([{ usuario_id: TESOUREIRO, rodeio_id: RODEIO, registro_id: RODEIO }]);
  expect(await situacaoErp()).toEqual({ configurado: true, enviado_em: resposta.json().enviado_em });
  expect((await enviar()).statusCode).toBe(200);
  expect(new Set(recebidos.map(({ headers }) => headers["webhook-id"])).size).toBe(2);
});

it("não marca como enviado o que o ERP recusou e repete com o mesmo identificador", async () => {
  await encerrar();
  const { enviar, erp: situacaoErp } = tesouraria(await abrir({ erp: { urlPadrao, segredo: SEGREDO } })), pedido = { client_mutation_id: v7() };
  for (const [falha, motivo] of [["RECUSA", "O ERP recusou o envio (HTTP 500)."], ["DESVIA", "Não foi possível falar com o ERP."], ["DERRUBA", "Não foi possível falar com o ERP."]] as const) {
    comportamento = falha;
    const resposta = await enviar(pedido);
    expect(resposta.statusCode).toBe(502);
    expect(resposta.json()).toEqual({ erro: `${motivo} O fechamento não foi marcado como enviado.` });
  }
  // O desvio não foi seguido: a prestação de contas não vai parar em outro endereço.
  expect(recebidos.every(({ url }) => url === "/fechamentos")).toBe(true);
  expect(await envios()).toEqual([]);
  expect(await banco.db.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, pedido.client_mutation_id))).toEqual([]);
  expect(await situacaoErp()).toEqual({ configurado: true, enviado_em: null });

  comportamento = "ACEITA";
  const simultaneas = await Promise.all([enviar(pedido), enviar(pedido)]);
  expect(simultaneas.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
  expect(simultaneas[1]?.json()).toEqual(simultaneas[0]?.json());
  expect(await envios()).toHaveLength(1);
  expect(new Set(recebidos.map(({ headers }) => headers["webhook-id"]))).toEqual(new Set([pedido.client_mutation_id]));
});

it("recusa quem não pode enviar, a nuvem sem ERP e o endereço inseguro da entidade", async () => {
  await encerrar();
  const api = await abrir({ erp: { urlPadrao, segredo: SEGREDO } }), { enviar } = tesouraria(api);
  const [diretor] = await banco.db.select().from(usuarios).where(eq(usuarios.role, "DIRETOR_CAMPEIRO"));
  expect((await tesouraria(api, diretor?.id).enviar()).statusCode).toBe(403);
  expect((await api.inject({ method: "POST", url: `${ROTA}/enviar-erp`, payload: { client_mutation_id: v7() } })).statusCode).toBe(401);
  for (const corpo of [{}, { client_mutation_id: "1" }, { client_mutation_id: v7(), url: "https://outro.example" }]) expect((await enviar(corpo)).statusCode).toBe(422);
  const usado = v7();
  await banco.db.insert(mutation_receipts).values({ client_mutation_id: usado, tenant_id: TENANT, request_hash: "0".repeat(64), result_json: "{}", created_at: QUANDO });
  expect((await enviar({ client_mutation_id: usado })).json()).toEqual({ erro: "Identificador da solicitação já utilizado." });

  for (const outra of [await abrir(), await abrir({ servico: "HUB", erp: { urlPadrao, segredo: SEGREDO } })]) expect((await tesouraria(outra).erp())).toMatchObject({ configurado: false });
  expect((await tesouraria(await abrir()).enviar()).json()).toEqual({ erro: "O envio ao ERP não está configurado para esta entidade." });
  expect((await tesouraria(await abrir({ servico: "HUB" })).enviar()).statusCode).toBe(404);

  // O endereço da entidade não pode ser a própria máquina nem trafegar sem HTTPS.
  for (const url of [urlPadrao, "http://erp.example/fechamento", "https://127.0.0.1/fechamento", "não é endereço"]) {
    await banco.db.update(tenants).set({ webhook_erp_url: url }).where(eq(tenants.id, TENANT));
    const resposta = await enviar();
    expect([resposta.statusCode, resposta.json().erro]).toEqual([502, "O endereço do ERP cadastrado para a entidade não é válido. Use um endereço HTTPS. O fechamento não foi marcado como enviado."]);
  }
  expect(recebidos).toHaveLength(0);
  expect(await envios()).toEqual([]);
});

it("lê o ERP do ambiente e não aceita endereço sem segredo nem sem HTTPS", () => {
  expect(lerErp({})).toBeUndefined();
  expect(lerErp({ EXTERNAL_ERP_WEBHOOK_SECRET: ` ${SEGREDO} ` })).toEqual({ urlPadrao: undefined, segredo: SEGREDO });
  expect(() => lerErp({ EXTERNAL_ERP_WEBHOOK_URL: "https://erp.example" })).toThrow("EXTERNAL_ERP_WEBHOOK_SECRET");
  for (const url of ["https://erp.example/a", "http://localhost:9000", "http://127.0.0.1:9000/x"]) expect(erpSchema.safeParse({ urlPadrao: url, segredo: SEGREDO }).success, url).toBe(true);
  for (const url of ["http://erp.example", "https://usuario:senha@erp.example", "ftp://erp.example", "nada", ""]) expect(erpSchema.safeParse({ urlPadrao: url, segredo: SEGREDO }).success, url).toBe(false);
  expect(erpSchema.safeParse({ segredo: "curto" }).success).toBe(false);
});
