import { eq } from "drizzle-orm";
import { inicioParqueSchema, situacaoHubSchema } from "@gestao-campeira/contracts";
import { canchas, hub_substituicoes, local_event_store, rodeios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, beforeAll, expect, it } from "vitest";
import { lembrarTroca } from "../src/sync/troca-registro.js";
import { prepararBancos } from "./apoio-bancos.js";
import { CANCHA, iniciarOperacao, RODEIO } from "./apoio-operacao.js";
import type { Operacao } from "./apoio-operacao.js";
import { assinarTroca, ligarComputador } from "./apoio-troca.js";

const RASCUNHO = "018f7f11-0000-7000-8000-000000000003";
let modelo: Awaited<ReturnType<typeof prepararBancos>>;
beforeAll(async () => { modelo = await prepararBancos("camp-parque-situacao", { "cloud.db": "demonstracao", "hub.db": "vazio", "novo.db": "vazio" }); }, 40_000);
afterAll(() => modelo.apagar());

const pedirSituacao = ({ ligacao }: Operacao, api: Operacao["hub"], credencial = ligacao.hubSyncToken) => api.inject({ method: "GET", url: "/api/v1/sync/situacao", headers: { authorization: `Bearer ${credencial}` } });
const situacao = async (op: Operacao, api = op.hub) => {
  const resposta = await pedirSituacao(op, api);
  expect([resposta.statusCode, resposta.headers["cache-control"]], resposta.body).toEqual([200, "no-store"]);
  return situacaoHubSchema.parse(resposta.json());
};
/** Como quem abre o endereço do parque no navegador: sem PIN e sem credencial. */
const abrirInicio = (api: Operacao["hub"]) => api.inject({ method: "GET", url: "/api/v1/parque/inicio" });

it("o Hub conta ao próprio computador que rodeio tem e quanto a nuvem ainda não recebeu", async () => {
  const op = await iniciarOperacao(modelo);
  try {
    for (const credencial of ["", "outra-credencial-qualquer", op.tokens.PATRAO]) expect((await pedirSituacao(op, op.hub, credencial)).statusCode).toBe(401);
    // A nuvem também conhece a rota, mas não tem computador para contar.
    expect((await pedirSituacao(op, op.cloud)).statusCode).toBe(404);

    const carregado = await situacao(op);
    expect(carregado).toMatchObject({ device_id: op.ligacao.hubDeviceId, trocado: false, rodeios: [{ id: RODEIO, status: "EM_ANDAMENTO" }] });
    await op.sincronizar();
    expect((await situacao(op)).por_enviar).toBe(0);
    await op.abrirCaixa();
    const { por_enviar } = await situacao(op);
    expect(por_enviar).toBeGreaterThan(0);
    // O que a nuvem recusou continua faltando lá.
    await op.local.db.update(local_event_store).set({ sync_status: "FAILED" }).where(eq(local_event_store.sync_status, "PENDING"));
    expect((await situacao(op)).por_enviar).toBe(por_enviar);
  } finally { await op.encerrar(); }
}, 40_000);

it("sem rodeio e depois de trocado, o computador ainda responde o que tem", async () => {
  const op = await iniciarOperacao(modelo);
  try {
    const device = v7(), novo = await ligarComputador(op, "novo.db", device);
    try {
      expect(await situacao(op, novo.api)).toEqual({ device_id: device, trocado: false, rodeios: [], por_enviar: 0 });
      const vazio = await abrirInicio(novo.api);
      expect([vazio.statusCode, vazio.json().codigo]).toEqual([503, "HUB_SEM_RODEIO"]);

      await op.sincronizar(); await assinarTroca(op, device);
      expect((await situacao(op)).trocado).toBe(false);
      // O antigo fica sabendo pelo aviso que a nuvem manda ao recusar o envio seguinte.
      const [troca] = await op.nuvem.db.select().from(hub_substituicoes);
      if (!troca) throw new Error("Troca ausente.");
      await lembrarTroca(op.local.db, troca);
      expect(await situacao(op)).toMatchObject({ device_id: op.ligacao.hubDeviceId, trocado: true, rodeios: [{ id: RODEIO }], por_enviar: 0 });
      const antigo = await abrirInicio(op.hub);
      expect([antigo.statusCode, antigo.json().codigo]).toEqual([503, "HUB_SUBSTITUIDO"]);
    } finally { await novo.encerrar(); }
  } finally { await op.encerrar(); }
}, 40_000);

it("a primeira tela mostra, sem PIN, só o nome dos rodeios e das canchas em uso", async () => {
  const op = await iniciarOperacao(modelo, (db) => db.update(rodeios).set({ status: "INSCRICOES_ABERTAS" }).where(eq(rodeios.id, RASCUNHO)));
  try {
    const ler = async () => {
      const resposta = await abrirInicio(op.hub);
      expect([resposta.statusCode, resposta.headers["cache-control"]], resposta.body).toEqual([200, "no-store"]);
      // O contrato é fechado: qualquer campo a mais, como telefone ou CPF, derruba esta leitura.
      return inicioParqueSchema.parse(resposta.json()).rodeios;
    };
    const [unico, ...resto] = await ler();
    expect(resto).toEqual([]);
    const daNuvem = await op.nuvem.db.select({ id: canchas.id, nome: canchas.nome }).from(canchas).where(eq(canchas.rodeio_id, RODEIO));
    expect(unico).toMatchObject({ id: RODEIO, status: "EM_ANDAMENTO" });
    expect(new Set(unico?.canchas.map(({ id }) => id))).toEqual(new Set(daNuvem.map(({ id }) => id)));

    await op.local.db.update(canchas).set({ ativa: 0 }).where(eq(canchas.id, CANCHA));
    expect((await ler())[0]?.canchas.some(({ id }) => id === CANCHA)).toBe(false);

    // Com dois rodeios no computador, o que está valendo vem primeiro, seja qual for a data.
    await op.iniciarNaNuvem(RASCUNHO, { override: { pin: "111111", motivo: "Ensaio com dois rodeios no mesmo computador" } });
    const carga = await op.carregarNoHub(RASCUNHO);
    expect(carga.statusCode, carga.body).toBe(200);
    const ids = (await ler()).map(({ id }) => id), [primeiro = "", segundo = ""] = ids;
    expect(new Set(ids)).toEqual(new Set([RODEIO, RASCUNHO]));
    await op.local.db.update(rodeios).set({ status: "ENCERRADO" }).where(eq(rodeios.id, primeiro));
    expect((await ler()).map(({ id }) => id)).toEqual([segundo, primeiro]);
  } finally { await op.encerrar(); }
}, 40_000);
