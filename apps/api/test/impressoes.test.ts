import { eq } from "drizzle-orm";
import { impressoes, inscricoes, mutation_receipts } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { prepararBancos } from "./apoio-bancos.js";
import { avisarPagamento, CANCHA, comprar, iniciarOperacao, INDIVIDUAL, prepararFinais, RODEIO, SLUG } from "./apoio-operacao.js";
import type { Compra, Operacao } from "./apoio-operacao.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
let comImpressora: Awaited<ReturnType<Operacao["reabrirHub"]>> | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-impressoes", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterEach(async () => { await comImpressora?.close(); await operacao?.encerrar(); operacao = comImpressora = undefined; });
afterAll(() => modelo.apagar());

type Papel = keyof Operacao["tokens"];
type Documento = { tipo: string; registro_id: string };

/** O mesmo Hub com uma impressora que guarda o que recebeu e pode falhar ou demorar quando o teste mandar. */
async function iniciar(preparar?: Parameters<typeof iniciarOperacao>[1]) {
  const op = operacao = await iniciarOperacao(modelo, preparar);
  const papeis: Buffer[] = [];
  const impressora: { aoReceber: () => Promise<void> } = { aoReceber: async () => undefined };
  const hub = comImpressora = await op.reabrirHub({ enviarImpressora: async (dados) => { papeis.push(Buffer.from(dados)); await impressora.aoReceber(); return { estado: "ENVIADO" }; } });
  const pedir = (documento: Documento, papel: Papel = "SECRETARIA", client_mutation_id = v7(), api = hub, rodeio = RODEIO) => api.inject({ method: "POST", url: `/api/v1/rodeios/${rodeio}/impressoes`, headers: { authorization: `Bearer ${op.tokens[papel]}` }, payload: { client_mutation_id, device_id: "balcao", ...documento } });
  const pdf = ({ tipo, registro_id }: Documento, papel: Papel = "SECRETARIA") => hub.inject({ method: "GET", url: `/api/v1/rodeios/${RODEIO}/impressoes/pdf?tipo=${tipo}&registro_id=${registro_id}`, headers: { authorization: `Bearer ${op.tokens[papel]}` } });
  const registros = () => op.local.db.select().from(impressoes);
  return { ...op, papeis, impressora, pedir, pdf, registros };
}
const inscricao = (registro_id: string): Documento => ({ tipo: "INSCRICAO", registro_id });

it("imprime cada pedido uma vez, mesmo repetido ao mesmo tempo, e a segunda via mostra a posição de agora", async () => {
  const { abrirCaixa, chamarPrimeira, cloud, hub, impressora, local, papeis, pdf, pedir, post, registros, sortear, tokens } = await iniciar((nuvem) => prepararFinais(nuvem, 2));
  const caixa = await abrirCaixa();
  const turbo = { client_mutation_id: v7(), sessao_caixa_id: caixa, device_id: "balcao", metodo: "PIX", modalidade_id: INDIVIDUAL, membros: [{ cpf: "52998224725", nome: "Maria Aparecida Rolim" }] };
  const nova = (await post(`rodeios/${RODEIO}/inscricoes/turbo`, "SECRETARIA", turbo)).json();

  let liberar: () => void = () => undefined;
  impressora.aoReceber = () => new Promise((resolve) => { liberar = resolve; });
  const id = v7(), documento = inscricao(nova.inscricao_id);
  const primeira = pedir(documento, "SECRETARIA", id);
  await expect.poll(() => papeis.length).toBe(1);
  // Enquanto a bobina roda, repetir o pedido só informa que ele está a caminho.
  const durante = await pedir(documento, "SECRETARIA", id);
  expect([durante.statusCode, durante.json().estado]).toEqual([200, "EM_ENVIO"]);
  liberar();
  const resposta = await primeira;
  expect(resposta.statusCode, resposta.body).toBe(200);
  expect(resposta.headers["cache-control"]).toBe("no-store");
  expect(resposta.json()).toMatchObject({ client_mutation_id: id, ...documento, estado: "ENVIADO" });
  impressora.aoReceber = async () => undefined;
  expect((await pedir(documento, "SECRETARIA", id)).json()).toEqual(resposta.json());
  expect(papeis).toEqual([Buffer.from(nova.comprovante_base64, "base64")]);
  expect(papeis[0]?.toString("latin1")).toContain("a definir");

  // O identificador vale para um pedido só: nem outro documento, nem outra pessoa, nem outra operação do sistema.
  for (const divergente of [await pedir({ ...documento, tipo: "TURNO_CAIXA" }, "SECRETARIA", id), await pedir(documento, "SECRETARIA", turbo.client_mutation_id)]) {
    expect([divergente.statusCode, divergente.json()]).toEqual([409, { erro: "Identificador da solicitação já utilizado." }]);
  }
  await expect(local.db.insert(mutation_receipts).values({ client_mutation_id: id, tenant_id: (await registros())[0]?.tenant_id ?? "", request_hash: "x", result_json: "{}", created_at: new Date().toISOString() })).rejects.toThrow();
  expect(papeis).toHaveLength(1);

  await sortear(INDIVIDUAL);
  await chamarPrimeira();
  expect((await pedir(documento)).json()).toMatchObject({ estado: "ENVIADO" });
  const segundaVia = papeis[1]?.toString("latin1") ?? "";
  expect(segundaVia).toMatch(/na fila: [123]/);
  expect(segundaVia).toContain(nova.codigo_formacao);

  // Falha no meio do envio não vira "impresso" nem apaga o rastro.
  impressora.aoReceber = async () => { throw new Error("sem papel"); };
  const incerta = await pedir(documento, "SECRETARIA");
  expect([incerta.statusCode, incerta.json().estado]).toEqual([200, "INCERTO"]);
  expect((await pedir(documento, "SECRETARIA", incerta.json().client_mutation_id)).json()).toEqual(incerta.json());
  expect(papeis).toHaveLength(3);
  impressora.aoReceber = async () => undefined;

  // Hub sem impressora configurada responde que não imprimiu; o PDF em A4 é a saída.
  const semImpressora = await pedir(documento, "SECRETARIA", v7(), hub);
  expect([semImpressora.statusCode, semImpressora.json().estado]).toEqual([200, "PREVIA"]);
  const folha = await pdf(documento);
  expect([folha.statusCode, folha.headers["content-type"], folha.headers["cache-control"], folha.rawPayload.subarray(0, 5).toString()]).toEqual([200, "application/pdf", "no-store", "%PDF-"]);

  // Na nuvem a rota não existe: impressora é do parque.
  expect((await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${RODEIO}/impressoes`, headers: { authorization: `Bearer ${tokens.SECRETARIA}` }, payload: {} })).statusCode).toBe(404);
  expect((await registros()).map(({ status }) => status).sort()).toEqual(["ENVIADO", "ENVIADO", "INCERTO", "PREVIA"]);
}, 60_000);

it("só imprime o que está pago e fechado, para quem pode ver, dentro do próprio rodeio", async () => {
  let paga: Compra | undefined, pendente: Compra | undefined;
  const { abrirCaixa, hub, local, papeis, pdf, pedir, post, registros } = await iniciar(async (nuvem, cloud) => {
    paga = await comprar(cloud, nuvem, { cpf: "11144477735", nome: "José Antônio Prestes", data_nascimento: "1985-03-02", genero: "M" });
    expect(await avisarPagamento(cloud, paga.transacao_id, paga.valor, "PAGO")).toBe("APLICADO");
    pendente = await comprar(cloud, nuvem, { cpf: "39053344705", nome: "Ana Lúcia Machado", data_nascimento: "1988-07-21", genero: "F" });
  });
  if (!paga || !pendente) throw new Error("Compras ausentes.");
  // Quem pagou pelo celular também retira o comprovante no balcão.
  expect((await pedir(inscricao(paga.inscricao_id))).json()).toMatchObject({ estado: "ENVIADO" });
  const papel = papeis[0]?.toString("latin1") ?? "";
  for (const trecho of [paga.codigo, "R$ 100,00", "Pagamento: PIX", `/r/${SLUG}`]) expect(papel).toContain(trecho);
  expect(papel).not.toContain("11144477735");

  const [naoPaga] = await local.db.select().from(inscricoes).where(eq(inscricoes.id, pendente.inscricao_id));
  expect(naoPaga?.status_pagamento).not.toBe("PAGO");
  const caixa = await abrirCaixa(), turno = { tipo: "TURNO_CAIXA", registro_id: caixa };
  const recusas: [Documento, number][] = [
    [inscricao(pendente.inscricao_id), 409], [turno, 409], [inscricao(v7()), 404], [{ tipo: "PREMIACAO", registro_id: v7() }, 404], [{ tipo: "TURNO_CAIXA", registro_id: v7() }, 404],
    [{ tipo: "OUTRO", registro_id: caixa }, 422], [inscricao("abc"), 422],
  ];
  for (const [documento, status] of recusas) {
    expect((await pedir(documento)).statusCode, `${documento.tipo} ${status}`).toBe(status);
    expect((await pdf(documento)).statusCode, `PDF ${documento.tipo} ${status}`).toBe(status);
  }
  for (const papelDoUsuario of ["NARRADOR", "JUIZ", "DIRETOR_CAMPEIRO", "PATRAO"] as const) {
    expect((await pedir(inscricao(paga.inscricao_id), papelDoUsuario)).statusCode, papelDoUsuario).toBe(403);
    expect((await pdf(turno, papelDoUsuario)).statusCode, papelDoUsuario).toBe(403);
  }
  expect((await pedir({ tipo: "PREMIACAO", registro_id: v7() }, "NARRADOR")).statusCode).toBe(403);
  expect((await pedir(inscricao(paga.inscricao_id), "SECRETARIA", v7(), hub, v7())).statusCode).toBe(404);
  expect((await hub.inject({ method: "POST", url: `/api/v1/rodeios/${RODEIO}/impressoes`, payload: { client_mutation_id: v7(), device_id: "balcao", ...turno } })).statusCode).toBe(401);
  expect(papeis).toHaveLength(1);
  expect(await registros()).toHaveLength(1);

  expect((await post(`financeiro/caixa/${caixa}/fechar`, "SECRETARIA", { client_mutation_id: v7(), device_id: "balcao", saldo_declarado_centavos: 0 })).statusCode).toBe(200);
  expect((await pedir(turno)).json()).toMatchObject({ estado: "ENVIADO" });
  expect(papeis[1]?.toString("latin1")).toContain("FECHAMENTO DE TURNO");
}, 60_000);

it("imprime o recibo de premiação igual ao que a tela mostra", async () => {
  let ids: string[] = [];
  const { chamarPrimeira, get, homologar, hub, julgar, ordem, papeis, pdf, pedir, sortear, tokens } = await iniciar(async (nuvem) => { ids = await prepararFinais(nuvem, 2, { modo_avaliacao: "ELIMINACAO_DIRETA", forcas: [], eliminacao_direta: { min_armadas_por_volta_para_seguir: 1, volta_corte_recompra: 1 } }); });
  const [campea] = ids;
  if (!campea) throw new Error("Inscrição ausente.");
  const volta = await sortear(INDIVIDUAL);
  await chamarPrimeira();
  for (const { inscricao_id } of await ordem(volta)) await julgar(volta, inscricao_id, inscricao_id === campea ? "POSITIVA" : "NEGATIVA");
  const homologada = await homologar(volta, { decisao_comissao: "DECLARAR_CAMPEA" });
  expect(homologada.statusCode, homologada.body).toBe(200);
  const assinatura = await hub.inject({ method: "POST", url: `/api/v1/canchas/${CANCHA}/voltas/${volta}/premiacao`, headers: { authorization: `Bearer ${tokens.DIRETOR_CAMPEIRO}` },
    payload: { client_mutation_id: v7(), device_id: "diretor", pin: "222222", motivo: "Resultado conferido pela comissão", colocacoes: [{ inscricao_id: campea, colocacao: 1, valor_centavos: 50000 }] } });
  expect(assinatura.statusCode, assinatura.body).toBe(200);
  const [premio] = (await get(`rodeios/${RODEIO}/premiacoes`, "SECRETARIA")).json().premiacoes;
  const recibo = await get(`rodeios/${RODEIO}/premiacoes/${premio.id}/recibo`, "DIRETOR_CAMPEIRO");
  const documento = { tipo: "PREMIACAO", registro_id: premio.id };
  expect((await pedir(documento, "DIRETOR_CAMPEIRO")).json()).toMatchObject({ ...documento, estado: "ENVIADO" });
  expect(papeis).toEqual([Buffer.from(recibo.json().comprovante_base64, "base64")]);
  expect((await pdf(documento, "PATRAO")).statusCode).toBe(200);
}, 60_000);

it("o banco protege o registro de impressão contra troca, exclusão e outra entidade", async () => {
  const { abrirCaixa, local, pedir, post, registros } = await iniciar();
  const caixa = await abrirCaixa();
  await post(`financeiro/caixa/${caixa}/fechar`, "SECRETARIA", { client_mutation_id: v7(), device_id: "balcao", saldo_declarado_centavos: 0 });
  expect((await pedir({ tipo: "TURNO_CAIXA", registro_id: caixa })).statusCode).toBe(200);
  const [registro] = await registros();
  if (!registro) throw new Error("Impressão ausente.");
  const novo = { ...registro, client_mutation_id: v7(), status: "EM_ENVIO" as const };
  for (const alteracao of [{ status: "INCERTO" as const }, { status: "EM_ENVIO" as const }, { registro_id: v7() }]) await expect(local.db.update(impressoes).set(alteracao).where(eq(impressoes.client_mutation_id, registro.client_mutation_id))).rejects.toThrow();
  await expect(local.db.delete(impressoes)).rejects.toThrow();
  for (const fora of [{ tenant_id: v7() }, { registro_id: v7() }, { tipo: "INSCRICAO" as const }]) await expect(local.db.insert(impressoes).values({ ...novo, ...fora })).rejects.toThrow();
  expect(await registros()).toEqual([registro]);
}, 60_000);
