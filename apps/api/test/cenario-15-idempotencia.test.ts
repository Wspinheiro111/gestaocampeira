import { eq, sql } from "drizzle-orm";
import { transacoes_financeiras, webhooks_gateway } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { assinarSandbox, CABECALHO_SANDBOX } from "../src/adapters/sandbox.js";
import { prepararBancos } from "./apoio-bancos.js";
import { comprar, iniciarOperacao, INDIVIDUAL, prepararFinais, RODEIO, SEGREDO_WEBHOOK } from "./apoio-operacao.js";
import type { Banco, Compra, Operacao } from "./apoio-operacao.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-cenario-15", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterEach(async () => { await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());

/** Todas as linhas de todas as tabelas: duplicação em qualquer lugar aparece, não só onde o teste lembrou de olhar. */
async function tudo({ db }: Banco): Promise<Record<string, unknown[]>> {
  const tabelas = z.array(z.object({ name: z.string() })).parse(await db.all(sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`));
  expect(tabelas.length).toBeGreaterThan(25);
  const linhas: [string, unknown[]][] = [];
  for (const { name } of tabelas) linhas.push([name, await db.all(sql`SELECT * FROM ${sql.identifier(name)} ORDER BY 1, 2`)]);
  return Object.fromEntries(linhas);
}

it("cenário 15: o mesmo lote de eventos e o mesmo aviso de Pix, três vezes cada, não duplicam nada", async () => {
  let compra: Compra | undefined, ids: string[] = [];
  operacao = await iniciarOperacao(modelo, async (nuvem, cloud) => {
    ids = await prepararFinais(nuvem, 3);
    compra = await comprar(cloud, nuvem, { cpf: "11144477735", nome: "José Antônio Prestes", data_nascimento: "1985-03-02", genero: "M" });
  });
  const { cloud, nuvem, local, post, abrirCaixa, sortear, correrVolta, homologar, pendentes, enviar, retrato } = operacao;
  if (!compra) throw new Error("Cobrança ausente.");
  const { transacao_id, valor } = compra;

  // Um pouco de tudo o que o Hub grava: caixa, matrícula de balcão, sorteio, chamadas, armadas e homologação.
  const caixa = await abrirCaixa();
  const matricula = await post(`rodeios/${RODEIO}/inscricoes/turbo`, "SECRETARIA", { client_mutation_id: v7(), sessao_caixa_id: caixa, device_id: "balcao", metodo: "PIX", modalidade_id: INDIVIDUAL, membros: [{ cpf: "52998224725", nome: "Maria Aparecida Rolim" }] });
  expect(matricula.statusCode, matricula.body).toBe(201);
  const volta = await sortear(INDIVIDUAL);
  await correrVolta(volta, Object.fromEntries([...ids, matricula.json().inscricao_id].map((id: string) => [id, "POSITIVA" as const])));
  const assinada = await homologar(volta);
  expect(assinada.statusCode, assinada.body).toBe(200);
  const eventos = await pendentes();
  expect(new Set(eventos.map(({ event_type }) => event_type)).size).toBeGreaterThanOrEqual(5);
  expect(eventos.filter(({ event_type }) => event_type === "JULGAMENTO_REGISTRADO")).toHaveLength(4);

  const antes = await tudo(nuvem);
  const primeira = await enviar(eventos);
  expect(primeira.statusCode, primeira.body).toBe(200);
  expect(primeira.json().recebidos).toHaveLength(eventos.length);
  expect(await retrato(nuvem)).toEqual({ ...await retrato(local), pagamentos: expect.anything() });
  const aplicado = await tudo(nuvem);
  expect(aplicado).not.toEqual(antes);
  for (let vez = 2; vez <= 3; vez++) {
    const repetida = await enviar(eventos);
    expect([repetida.statusCode, repetida.json()]).toEqual([200, primeira.json()]);
    expect(await tudo(nuvem)).toEqual(aplicado);
  }
  // Resposta perdida faz o Hub repetir também pedaços do lote, e dois envios podem se cruzar.
  const pedacos = await Promise.all([enviar(eventos.slice(0, 3)), enviar(eventos.slice(2)), enviar(eventos)]);
  expect(pedacos.map(({ statusCode }) => statusCode)).toEqual([200, 200, 200]);
  expect(await tudo(nuvem)).toEqual(aplicado);

  const corpo = JSON.stringify({ id: `evt_${v7()}`, sentido: "PAGO", gateway_payment_id: `sbx_${transacao_id}`, valor_centavos: valor, liquido_centavos: valor - 199 });
  const avisar = () => cloud.inject({ method: "POST", url: "/api/v1/financeiro/webhooks/sandbox", headers: { "content-type": "application/json", [CABECALHO_SANDBOX]: assinarSandbox(corpo, SEGREDO_WEBHOOK) }, payload: corpo });
  const pago = await avisar();
  expect(pago.statusCode, pago.body).toBe(200);
  const depoisDoPix = await tudo(nuvem);
  expect(await nuvem.db.select().from(transacoes_financeiras).where(eq(transacoes_financeiras.inscricao_id, compra.inscricao_id))).toMatchObject([{ id: transacao_id, status: "PAGO", valor_bruto_centavos: valor }]);
  expect(await nuvem.db.select().from(webhooks_gateway).where(eq(webhooks_gateway.transacao_id, transacao_id))).toHaveLength(1);
  for (let vez = 2; vez <= 3; vez++) {
    expect([(await avisar()).statusCode, await tudo(nuvem)]).toEqual([200, depoisDoPix]);
  }
}, 60_000);
