import http from "node:http";
import { and, eq } from "drizzle-orm";
import { hash } from "bcryptjs";
import { acessosParqueSchema, equipeRodeioSchema } from "@gestao-campeira/contracts";
import { audit_logs, hub_cargas, julgamentos, openDatabase, rodeios, usuarios } from "@gestao-campeira/db";
import { io } from "socket.io-client";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { lerCargaGuardada } from "../src/sync/contrato.js";
import { receberEntradas } from "../src/sync/entradas.js";
import { importarSnapshot } from "../src/sync/importar.js";
import { prepararBancos } from "./apoio-bancos.js";
import { CANCHA, INDIVIDUAL, iniciarOperacao, prepararFinais, RODEIO, TENANT } from "./apoio-operacao.js";
import type { Operacao } from "./apoio-operacao.js";
import { assinarTroca, ligarComputador } from "./apoio-troca.js";

/*
 * Quem saiu da equipe, trocou o PIN ou perdeu o aparelho no meio do rodeio não pode continuar dentro do sistema do parque.
 */
let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-acesso-parque", { "cloud.db": "demonstracao", "hub.db": "vazio", "reserva.db": "vazio" }); }, 40_000);
afterEach(async () => { await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());

type Api = Operacao["hub"];
const SEGUNDO = v7();
async function copiarRodeio(db: Operacao["nuvem"]["db"]): Promise<void> {
  const [rodeio] = await db.select().from(rodeios).where(eq(rodeios.id, RODEIO));
  if (!rodeio) throw new Error("Rodeio ausente.");
  await db.insert(rodeios).values({ ...rodeio, id: SEGUNDO, slug: `segundo-${SEGUNDO}`, nome: "Segundo rodeio" });
}
let endereco = 0;
/** Cada entrada sai de um aparelho diferente, para o limite por endereço não atrapalhar o que o teste mede. */
const entrar = (api: Api, pin: string, extra: object = {}) => api.inject({ method: "POST", url: "/api/v1/auth/login-pin", remoteAddress: `10.9.${Math.floor(++endereco / 250)}.${endereco % 250}`, payload: { rodeio_id: RODEIO, pin, ...extra } });
const consultar = async (api: Api, caminho: string, token: string) => (await api.inject({ method: "GET", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${token}` } })).statusCode;

it("trocar ou retirar o PIN encerra a sessão aberta com o PIN antigo", async () => {
  const { cloud, hub, nuvem, local } = operacao = await iniciarOperacao(modelo);
  const doJurado = and(eq(usuarios.tenant_id, TENANT), eq(usuarios.role, "JUIZ"));
  const jurado = async (api: Api) => { const resposta = await entrar(api, "444444"); expect(resposta.statusCode, resposta.body).toBe(200); return String(resposta.json().token); };
  for (const [api, { db }, caminho] of [[cloud, nuvem, `rodeios/${RODEIO}/canchas`], [hub, local, `canchas/${CANCHA}/placar`]] as const) {
    const canchas = (token: string) => consultar(api, caminho, token);
    const antiga = await jurado(api);
    expect(await canchas(antiga)).toBe(200);
    const { sub } = api.jwt.decode<{ sub: string }>(antiga) ?? { sub: "" };
    await db.update(usuarios).set({ pin_cancha_hash: await hash("918273", 4) }).where(and(doJurado, eq(usuarios.id, sub)));
    expect(await canchas(antiga)).toBe(401);
    const nova = (await entrar(api, "918273")).json().token;
    expect(await canchas(nova)).toBe(200);
    await db.update(usuarios).set({ pin_cancha_hash: null }).where(eq(usuarios.id, sub));
    expect(await canchas(nova)).toBe(401);
  }
  // A senha da nuvem não tem a ver com a sessão do PIN, e quem nunca trocou o PIN continua dentro.
  const chefe = (await entrar(hub, "333333")).json().token;
  await local.db.update(usuarios).set({ password_hash: await hash("outra-senha-qualquer", 4) }).where(eq(usuarios.role, "JUIZ_CHEFE"));
  expect(await consultar(hub, `canchas/${CANCHA}/placar`, chefe)).toBe(200);
}, 30_000);

it("o computador do parque não recebe a senha de ninguém, nem o PIN de quem está sem acesso", async () => {
  const afastado = v7(), agora = new Date().toISOString();
  const { hub, nuvem, local, url } = operacao = await iniciarOperacao(modelo, async (db) => {
    await db.insert(usuarios).values({ id: afastado, tenant_id: TENANT, nome: "Jurado afastado", role: "JUIZ", ativo: 0, pin_cancha_hash: await hash("918273", 4), created_at: agora });
  });
  const naNuvem = await nuvem.db.select().from(usuarios).where(eq(usuarios.tenant_id, TENANT)), noParque = await local.db.select().from(usuarios).where(eq(usuarios.tenant_id, TENANT));
  expect(naNuvem.some(({ password_hash }) => password_hash !== null)).toBe(true);
  expect(noParque.map(({ id }) => id).sort()).toEqual(naNuvem.map(({ id }) => id).sort());
  for (const linha of noParque) {
    const original = naNuvem.find(({ id }) => id === linha.id);
    expect(linha).toEqual({ ...original, password_hash: null, pin_cancha_hash: linha.id === afastado ? null : original?.pin_cancha_hash });
  }
  // A cópia que a nuvem guarda para refazer o computador é a mesma que ele levou.
  const [guardada] = await nuvem.db.select({ carga: hub_cargas.snapshot_json }).from(hub_cargas).where(eq(hub_cargas.rodeio_id, RODEIO));
  for (const { password_hash } of naNuvem) if (password_hash) expect(guardada?.carga).not.toContain(password_hash);
  expect((await entrar(hub, "444444")).statusCode).toBe(200);

  // Carga feita por uma versão anterior ainda traz as senhas: o computador que for refeito com ela as deixa de fora.
  const antiga = lerCargaGuardada(JSON.stringify({ ...JSON.parse(guardada?.carga ?? "{}"), usuarios: naNuvem }));
  if (!antiga) throw new Error("Carga ilegível.");
  const reserva = await openDatabase({ url: url("reserva.db") });
  try {
    await reserva.db.transaction((tx) => importarSnapshot(tx, antiga));
    const ordenar = (linhas: typeof noParque) => [...linhas].sort((a, b) => a.id.localeCompare(b.id));
    expect(ordenar(await reserva.db.select().from(usuarios))).toEqual(ordenar(noParque));
  } finally { reserva.client.close(); }
}, 30_000);

it("quem perdeu o acesso no parque continua com o PIN guardado lá, para o acesso poder voltar", async () => {
  const { nuvem, local, carregarNoHub, iniciarNaNuvem } = operacao = await iniciarOperacao(modelo, async (db) => { await copiarRodeio(db); });
  const jurado = and(eq(usuarios.tenant_id, TENANT), eq(usuarios.role, "JUIZ"));
  const [antes] = await local.db.select().from(usuarios).where(jurado);
  if (!antes) throw new Error("Jurado ausente.");
  // O corte já valeu nos dois lados. Carregar outro rodeio neste computador não pode esbarrar nisso nem perder o PIN.
  for (const { db } of [nuvem, local]) await db.update(usuarios).set({ ativo: 0 }).where(eq(usuarios.id, antes.id));
  await iniciarNaNuvem(SEGUNDO, { override: { pin: "111111", motivo: "Segundo rodeio na mesma semana" } });
  const carga = await carregarNoHub(SEGUNDO);
  expect(carga.statusCode, carga.body).toBe(200);
  expect(await local.db.select().from(usuarios).where(eq(usuarios.id, antes.id))).toEqual([{ ...antes, ativo: 0 }]);
}, 30_000);

const MOTIVO = "Aparelho emprestado a outra pessoa";
const JURADO = and(eq(usuarios.tenant_id, TENANT), eq(usuarios.role, "JUIZ"));
async function comecar(preparar?: Parameters<typeof iniciarOperacao>[1]) {
  const base = operacao = await iniciarOperacao(modelo, preparar);
  const { cloud, hub, nuvem, local } = base;
  const entrada = await entrar(hub, "444444");
  const sessao = String(entrada.json().token), { sub: jurado } = z.object({ sub: z.string() }).parse(hub.jwt.decode(sessao));
  const patrao = String((await cloud.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: "patrao@sentinela.com.br", senha: "campeira123" } })).json().token);
  /** O endereço varia para o limite por aparelho não interferir no cenário. */
  const mudar = (acao: "RETIRAR" | "DEVOLVER", token = base.tokens.JUIZ_CHEFE, extra: object = {}, alvo = jurado) => hub.inject({ method: "POST", url: `/api/v1/rodeios/${RODEIO}/acessos/${alvo}`, remoteAddress: `10.8.0.${++endereco % 250}`,
    headers: { authorization: `Bearer ${token}` }, payload: { client_mutation_id: v7(), device_id: "painel", acao, motivo: MOTIVO, pin: "333333", ...extra } });
  const listar = async (papel: "PATRAO" | "JUIZ_CHEFE" | "JUIZ" = "JUIZ_CHEFE") => base.get(`rodeios/${RODEIO}/acessos`, papel);
  const naNuvem = async (caminho: string, corpo: object, alvo = jurado) => {
    const resposta = await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${RODEIO}/equipe/${alvo}/${caminho}`, headers: { authorization: `Bearer ${patrao}` }, payload: { client_mutation_id: v7(), ...corpo } });
    expect(resposta.statusCode, resposta.body).toBe(200);
    return resposta.json().membro;
  };
  const editarNaNuvem = async (mudanca: object, alvo = jurado) => {
    const { equipe } = equipeRodeioSchema.parse((await cloud.inject({ method: "GET", url: `/api/v1/rodeios/${RODEIO}/equipe`, headers: { authorization: `Bearer ${patrao}` } })).json());
    const atual = equipe.find(({ id }) => id === alvo);
    if (!atual) throw new Error("Pessoa ausente.");
    return naNuvem("editar", { membro: { nome: atual.nome, email: atual.email, papel: atual.papel, ativo: atual.ativo, ...mudanca }, versao_esperada: atual.versao, motivo: MOTIVO }, alvo);
  };
  const ativos = async () => Promise.all([nuvem, local].map(async ({ db }) => (await db.select({ ativo: usuarios.ativo }).from(usuarios).where(eq(usuarios.id, jurado)))[0]?.ativo));
  const dentro = (token: string) => consultar(hub, `canchas/${CANCHA}/estado-jurado`, token);
  return { ...base, patrao, jurado, sessao, mudar, listar, naNuvem, editarNaNuvem, ativos, dentro };
}

it("a comissão tira o acesso de um jurado no parque, na hora, e devolve com o mesmo PIN", async () => {
  const { hub, nuvem, local, tokens, jurado, sessao, mudar, listar, ativos, dentro, sincronizar, receber, retrato, sortear, chamarPrimeira, ordem, integrantes, post } = await comecar((db) => prepararFinais(db, 3));
  const volta = await sortear(INDIVIDUAL);
  await chamarPrimeira();
  const [equipe] = await ordem(volta), [lacador] = await integrantes(equipe?.inscricao_id ?? "");
  const armada = (numero_tentativa: number) => ({ client_mutation_id: v7(), volta_id: volta, inscricao_id: equipe?.inscricao_id, competidor_id: lacador?.competidor_id, numero_tentativa, resultado_binario: "POSITIVA", device_id: "tablet", occurred_at: new Date().toISOString() });
  expect((await post(`canchas/${CANCHA}/julgamentos`, "JUIZ", armada(1))).statusCode).toBe(201);
  const base = await hub.listen({ host: "127.0.0.1", port: 0 }), tablet = io(base, { auth: { token: sessao }, transports: ["websocket"] });
  try {
    await new Promise<void>((resolve, reject) => { tablet.once("connect", resolve); tablet.once("connect_error", reject); });
    expect(await dentro(sessao)).toBe(200);
    expect(acessosParqueSchema.parse((await listar()).json()).jurados).toContainEqual({ id: jurado, nome: expect.any(String), ativo: 1, tem_pin: true, corte: null });

    // Quem não decide, quem erra o PIN e quem não diz o motivo não mudam nada.
    for (const [resposta, codigo] of [[await mudar("RETIRAR", tokens.JUIZ, { pin: "444444" }), 403], [await mudar("RETIRAR", tokens.NARRADOR, { pin: "555555" }), 403], [await mudar("RETIRAR", tokens.SECRETARIA, { pin: "666666" }), 403],
      [await mudar("RETIRAR", tokens.JUIZ_CHEFE, { pin: "000000" }), 403], [await mudar("RETIRAR", tokens.JUIZ_CHEFE, { motivo: "curto" }), 422], [await mudar("DEVOLVER"), 409], [await mudar("RETIRAR", undefined, {}, v7()), 404]] as const) expect(resposta.statusCode, resposta.body).toBe(codigo);
    expect((await listar("JUIZ")).statusCode).toBe(403);
    // A direção responde ao patrão: quem está no parque não a tira do sistema.
    const [chefe] = await local.db.select().from(usuarios).where(eq(usuarios.role, "PATRAO"));
    expect((await mudar("RETIRAR", tokens.JUIZ_CHEFE, {}, chefe?.id)).statusCode).toBe(404);
    expect(await ativos()).toEqual([1, 1]);

    const caiu = new Promise<void>((resolve) => tablet.once("disconnect", () => resolve())), client_mutation_id = v7();
    const corte = await mudar("RETIRAR", tokens.JUIZ_CHEFE, { client_mutation_id });
    expect(corte.statusCode, corte.body).toBe(200);
    await caiu;
    expect(await dentro(sessao)).toBe(401);
    expect((await entrar(hub, "444444")).statusCode).toBe(401);
    expect((await post(`canchas/${CANCHA}/julgamentos`, "JUIZ", armada(2))).statusCode).toBe(401);
    expect(acessosParqueSchema.parse((await listar("PATRAO")).json()).jurados).toContainEqual({ id: jurado, nome: expect.any(String), ativo: 0, tem_pin: true, corte: { motivo: MOTIVO, em: expect.any(String), responsavel: expect.any(String) } });
    // Repetir o mesmo pedido devolve a mesma resposta; repetir o identificador com outro pedido, não.
    expect((await mudar("RETIRAR", tokens.JUIZ_CHEFE, { client_mutation_id })).json()).toEqual(corte.json());
    expect((await mudar("DEVOLVER", tokens.JUIZ_CHEFE, { client_mutation_id })).statusCode).toBe(409);
    expect((await mudar("RETIRAR")).statusCode).toBe(409);
  } finally { tablet.disconnect(); }

  // Sem internet o corte já vale no parque. Uma leitura da nuvem antes do envio não o desfaz.
  expect(await ativos()).toEqual([1, 0]);
  await receber();
  expect(await ativos()).toEqual([1, 0]);
  expect(await sincronizar()).toContain("ACESSO_EQUIPE_ATUALIZADO");
  await receber();
  expect(await ativos()).toEqual([0, 0]);
  expect(await retrato(nuvem)).toEqual(await retrato(local));
  // O que foi lançado antes do corte continua valendo.
  expect((await local.db.select().from(julgamentos).where(eq(julgamentos.juiz_id, jurado))).filter(({ is_superseded }) => is_superseded === 0)).toHaveLength(1);

  const devolucao = await mudar("DEVOLVER", tokens.PATRAO, { pin: "111111" });
  expect(devolucao.statusCode, devolucao.body).toBe(200);
  expect(await dentro(String((await entrar(hub, "444444")).json().token))).toBe(200);
  await sincronizar(); await receber();
  expect(await ativos()).toEqual([1, 1]);
  expect(await retrato(nuvem)).toEqual(await retrato(local));
}, 40_000);

it("o que o patrão muda pela internet na equipe chega ao parque durante o rodeio", async () => {
  const { hub, cloud, nuvem, local, patrao, jurado, sessao, mudar, listar, naNuvem, editarNaNuvem, ativos, dentro, receber } = await comecar();
  await editarNaNuvem({ ativo: 0 });
  expect(await dentro(sessao)).toBe(200);
  await receber();
  expect(await ativos()).toEqual([0, 0]);
  expect(await dentro(sessao)).toBe(401);
  // Quem tirou foi o patrão, pela internet: no parque ninguém devolve por cima dele.
  expect(acessosParqueSchema.parse((await listar()).json()).jurados).toContainEqual({ id: jurado, nome: expect.any(String), ativo: 0, tem_pin: true, corte: null });
  const recusa = await mudar("DEVOLVER");
  expect(recusa.statusCode, recusa.body).toBe(409);
  expect(recusa.json().erro).toContain("internet");
  await editarNaNuvem({ ativo: 1 });
  await receber();
  const deNovo = String((await entrar(hub, "444444")).json().token);
  expect(await dentro(deNovo)).toBe(200);

  await naNuvem("pin", { pin: "918273" });
  await receber();
  expect(await dentro(deNovo)).toBe(401);
  // O aviso ao vivo segue a mesma regra: com a sessão do PIN antigo não se conecta mais.
  const base = await hub.listen({ host: "127.0.0.1", port: 0 }), tablet = io(base, { auth: { token: deNovo }, transports: ["websocket"], reconnection: false });
  try { expect(await new Promise((resolve) => { tablet.once("connect", () => resolve("entrou")); tablet.once("connect_error", ({ message }) => resolve(message)); })).toBe("Sessão inválida."); }
  finally { tablet.disconnect(); }
  expect((await entrar(hub, "444444")).statusCode).toBe(401);
  const comNovo = String((await entrar(hub, "918273")).json().token);
  expect(await dentro(comNovo)).toBe(200);
  await naNuvem("pin", { pin: null });
  await receber();
  expect(await dentro(comNovo)).toBe(401);

  // Função nova e pessoa nova continuam só para o próximo rodeio: aqui a escala já foi feita com quem veio na carga.
  await editarNaNuvem({ papel: "NARRADOR" });
  const nova = await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${RODEIO}/equipe`, headers: { authorization: `Bearer ${patrao}` }, payload: { client_mutation_id: v7(), membro: { nome: "Pessoa Nova", email: null, papel: "JUIZ" } } });
  expect(nova.statusCode, nova.body).toBe(201);
  await receber();
  expect(await local.db.select({ id: usuarios.id }).from(usuarios).where(JURADO)).toContainEqual({ id: jurado });
  expect(await local.db.select().from(usuarios).where(eq(usuarios.nome, "Pessoa Nova"))).toEqual([]);
  expect(await nuvem.db.select().from(usuarios).where(eq(usuarios.nome, "Pessoa Nova"))).toHaveLength(1);
  // Nenhuma senha desce, nem por aqui.
  expect((await local.db.select().from(usuarios)).every(({ password_hash }) => password_hash === null)).toBe(true);
}, 40_000);

it("devolver no parque não passa por cima de um corte do patrão que ainda não tinha chegado", async () => {
  const { local, jurado, mudar, listar, editarNaNuvem, ativos, sincronizar, ligacao } = await comecar();
  const memoria = new Map(), receber = () => receberEntradas(local.db, { cloudApiUrl: ligacao.cloudApiUrl, token: ligacao.hubSyncToken, hubDeviceId: ligacao.hubDeviceId, sinal: new AbortController().signal, equipes: memoria });
  expect((await mudar("RETIRAR")).statusCode).toBe(200);
  await sincronizar(); await receber();
  expect(await ativos()).toEqual([0, 0]);
  // Pela internet o patrão devolveu e depois tirou de novo. O parque, sem conexão, só conhece o próprio corte.
  await editarNaNuvem({ ativo: 1 }); await editarNaNuvem({ ativo: 0 });
  expect((await mudar("DEVOLVER")).statusCode).toBe(200);
  expect(await ativos()).toEqual([0, 1]);
  await sincronizar();
  expect(await ativos()).toEqual([0, 1]);
  await receber();
  expect(await ativos()).toEqual([0, 0]);
  // Daqui em diante o parque sabe que o corte é do patrão, e não volta a se achar dono dele.
  expect(acessosParqueSchema.parse((await listar()).json()).jurados).toContainEqual({ id: jurado, nome: expect.any(String), ativo: 0, tem_pin: true, corte: null });
  expect((await mudar("DEVOLVER")).statusCode).toBe(409);
  // Com nada novo na nuvem, reler não anota de novo nem muda ninguém.
  const auditoria = await local.db.$count(audit_logs);
  await receber(); await receberEntradas(local.db, { cloudApiUrl: ligacao.cloudApiUrl, token: ligacao.hubSyncToken, hubDeviceId: ligacao.hubDeviceId, sinal: new AbortController().signal });
  expect(await local.db.$count(audit_logs)).toBe(auditoria);
}, 40_000);

it("o computador que entra no lugar de outro mantém fora quem foi cortado no parque", async () => {
  const base = await comecar(), { tokens, jurado, mudar, sincronizar } = base;
  expect((await mudar("RETIRAR", tokens.DIRETOR_CAMPEIRO, { pin: "222222" })).statusCode).toBe(200);
  await sincronizar();
  const reserva = v7(), novo = await ligarComputador(base, "reserva.db", reserva);
  try {
    await assinarTroca(base, reserva);
    const recuperado = await novo.recuperar();
    expect(recuperado.statusCode, recuperado.body).toBe(200);
    const equipe = await novo.banco.db.select().from(usuarios).where(eq(usuarios.tenant_id, TENANT));
    expect(equipe.find(({ id }) => id === jurado)).toMatchObject({ ativo: 0 });
    expect(equipe.every(({ password_hash }) => password_hash === null)).toBe(true);
    expect((await entrar(novo.api, "444444")).statusCode).toBe(401);
    // Quem cortou foi o parque, e o computador novo sabe disso: devolve sem esperar a internet.
    const devolvido = await novo.post(`rodeios/${RODEIO}/acessos/${jurado}`, "JUIZ_CHEFE", { client_mutation_id: v7(), device_id: "painel", acao: "DEVOLVER", motivo: MOTIVO, pin: "333333" });
    expect(devolvido.statusCode, devolvido.body).toBe(200);
    expect((await entrar(novo.api, "444444")).statusCode).toBe(200);
    expect(await novo.sincronizar()).toEqual(["ACESSO_EQUIPE_ATUALIZADO"]);
    await novo.receber();
    expect((await base.nuvem.db.select({ ativo: usuarios.ativo }).from(usuarios).where(eq(usuarios.id, jurado)))[0]).toEqual({ ativo: 1 });
  } finally { await novo.encerrar(); }
}, 40_000);

it("a equipe só desce quando mudou, e só para o computador que sabe recebê-la", async () => {
  const { cloud, local, editarNaNuvem, ativos, ligacao } = await comecar();
  const ler = async (marca?: string) => (await cloud.inject({ method: "GET", url: `/api/v1/sync/entradas/${RODEIO}?desde=0`, headers: { authorization: `Bearer ${ligacao.hubSyncToken}`, "x-hub-device-id": ligacao.hubDeviceId, ...(marca ? { "x-equipe-marca": marca } : {}) } })).json();
  expect(await ler()).not.toHaveProperty("equipe");
  const primeira = await ler("nenhuma");
  expect(primeira.equipe.pessoas.every((pessoa: object) => Object.keys(pessoa).sort().join() === "ativo,id,pin,tirado_por")).toBe(true);
  expect(await ler(primeira.equipe.marca)).not.toHaveProperty("equipe");
  await editarNaNuvem({ ativo: 0 });
  const depois = await ler(primeira.equipe.marca);
  expect(depois.equipe.marca).not.toBe(primeira.equipe.marca);
  expect(depois.equipe.pessoas).toContainEqual({ id: expect.any(String), ativo: 0, pin: null, tirado_por: expect.any(String) });

  // Nuvem de uma versão anterior não manda a equipe: a leitura segue como sempre.
  const antiga = http.createServer((_pedido, resposta) => { resposta.setHeader("content-type", "application/json"); resposta.end(JSON.stringify({ entradas: [], quadro_social: false })); });
  await new Promise<void>((resolve) => antiga.listen(0, "127.0.0.1", resolve));
  try {
    const endereco = antiga.address();
    if (!endereco || typeof endereco === "string") throw new Error("Porta ausente.");
    expect(await receberEntradas(local.db, { cloudApiUrl: `http://127.0.0.1:${endereco.port}`, token: ligacao.hubSyncToken, hubDeviceId: ligacao.hubDeviceId, sinal: new AbortController().signal })).toEqual({ entradas: 0, leituras: 1 });
    expect(await ativos()).toEqual([0, 1]);
  } finally { antiga.closeAllConnections(); antiga.close(); }
}, 40_000);

it("mudar a função de alguém pela internet não segura o que ele já tinha feito no parque", async () => {
  const { nuvem, jurado, editarNaNuvem, sortear, chamarPrimeira, ordem, julgar, pendentes, enviar } = await comecar((db) => prepararFinais(db, 3));
  const volta = await sortear(INDIVIDUAL); await chamarPrimeira();
  const [primeira] = await ordem(volta), [secretaria] = await nuvem.db.select({ id: usuarios.id }).from(usuarios).where(and(eq(usuarios.tenant_id, TENANT), eq(usuarios.role, "SECRETARIA")));
  if (!primeira || !secretaria) throw new Error("Cenário incompleto.");
  await julgar(volta, primeira.inscricao_id, "POSITIVA");
  const eventos = await pendentes();
  expect(eventos.map(({ event_type, actor_user_id }) => [event_type, actor_user_id === jurado])).toContainEqual(["JULGAMENTO_REGISTRADO", true]);
  // Com o parque sem internet, o patrão troca as funções. Vale a que cada um tinha quando o rodeio foi carregado, para os dois lados.
  await editarNaNuvem({ papel: "NARRADOR" }); await editarNaNuvem({ papel: "TESOUREIRO" }); await editarNaNuvem({ papel: "JUIZ" }, secretaria.id);
  for (const evento of eventos) {
    if (evento.event_type === "JULGAMENTO_REGISTRADO") expect((await enviar([{ ...evento, actor_user_id: secretaria.id }])).statusCode).toBe(409);
    const resposta = await enviar([evento]);
    expect(resposta.statusCode, `${evento.event_type}: ${resposta.body}`).toBe(200);
  }
  expect(await nuvem.db.$count(julgamentos)).toBe(1);
  expect(await nuvem.db.select({ papel: usuarios.role }).from(usuarios).where(eq(usuarios.id, jurado))).toEqual([{ papel: "TESOUREIRO" }]);
}, 40_000);
