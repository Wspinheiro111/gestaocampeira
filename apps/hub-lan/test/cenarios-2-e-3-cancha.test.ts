import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq, inArray } from "drizzle-orm";
import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
import { criarApi } from "@gestao-campeira/api";
import { estadoJuradoSchema } from "@gestao-campeira/contracts";
import { inscricao_membros, inscricoes, julgamentos, modalidades, openDatabase, ordem_chamada, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";

const tenant = "018f7f11-0000-7000-8000-000000000001", rodeio = "018f7f11-0000-7000-8000-000000000002";
const C1 = "018f7f11-0000-7000-8000-000000000004", VP = "018f7f11-0000-7000-8000-000000000005";
const QUARTETO = "018f7f11-0000-7000-8000-000000000016", VACA = "018f7f11-0000-7000-8000-000000000017", INDIVIDUAL = "018f7f11-0000-7000-8000-000000000018";
const PINS = { diretor: "222222", juizC1: "444444", juizVP: "444445", narrador: "555555", telao: "666666" } as const;
const segredo = "segredo-exclusivo-dos-cenarios-dois-e-tres-32-bytes", credencial = "credencial-exclusiva-dos-cenarios-dois-e-tres";
const pastaHub = fileURLToPath(new URL("../", import.meta.url)), pastaBanco = fileURLToPath(new URL("../../../packages/db/", import.meta.url));
const respostaJulgamento = z.object({ julgamento_id: z.string(), conflito: z.boolean(), proxima_inscricao_id: z.string().nullable() });

type Limpeza = () => Promise<unknown>;
let limpezas: Limpeza[] = [];
let ambiente: Awaited<ReturnType<typeof montar>>;

/** Nuvem real e o processo real do Hub (`src/index.ts`), com o rodeio de demonstração copiado da nuvem para ele. */
async function montar() {
  const pasta = await mkdtemp(join(tmpdir(), "camp-cenarios-2-3-"));
  limpezas.push(() => rm(pasta, { recursive: true, force: true }));
  const urlNuvem = pathToFileURL(join(pasta, "nuvem.db")).href, urlHub = pathToFileURL(join(pasta, "hub.db")).href, device = v7();
  const rodar = (tarefa: string, url: string) => execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], { cwd: pastaBanco, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url } });
  rodar("migrate", urlNuvem); rodar("seed", urlNuvem); rodar("migrate", urlHub);
  const nuvem = await openDatabase({ url: urlNuvem });
  limpezas.push(async () => { nuvem.client.close(); });
  const usadas = [QUARTETO, VACA, INDIVIDUAL];
  await nuvem.db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(inArray(inscricoes.modalidade_id, usadas));
  await nuvem.db.update(modalidades).set({ intervalo_minimo_descanso: 0 }).where(inArray(modalidades.id, usadas));
  // A conta da secretaria vira o telão: papel sem acesso à sala interna da cancha.
  await nuvem.db.update(usuarios).set({ role: "MIDIA" }).where(eq(usuarios.email, "secretaria@sentinela.com.br"));
  const cloud = await criarApi({ databaseUrl: urlNuvem, jwtSecret: segredo, webOrigin: "http://localhost:3000", hubSyncCredentials: [{ tenantId: tenant, token: credencial }] });
  limpezas.push(() => cloud.close());
  const urlApi = await cloud.listen({ host: "127.0.0.1", port: 0 });
  const login = await cloud.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: "patrao@sentinela.com.br", senha: "campeira123" } });
  const inicio = await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${rodeio}/iniciar-operacao`, headers: { authorization: `Bearer ${login.json().token}` }, payload: { client_mutation_id: v7() } });
  expect(inicio.statusCode, inicio.body).toBe(200);

  const porta = await portaLivre(), base = `http://127.0.0.1:${porta}`;
  let processo: ChildProcess | undefined, saida = "";
  async function ligar(): Promise<number> {
    const novo = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], { cwd: pastaHub, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NODE_ENV: "test", HUB_PORT: String(porta), HUB_DATABASE_URL: urlHub, JWT_SECRET: segredo,
      WEB_ORIGIN: "http://localhost:3000", CLOUD_API_URL: urlApi, HUB_SYNC_TOKEN: credencial, HUB_DEVICE_ID: device, SYNC_PUSH_INTERVAL_MS: "250", PRINTER_MODE: "PREVIEW_ONLY" } });
    processo = novo;
    for (const fluxo of [novo.stdout, novo.stderr]) fluxo?.on("data", (dados: Buffer) => { saida = (saida + dados.toString()).slice(-8000); });
    await vi.waitFor(async () => {
      if (novo.exitCode !== null || novo.signalCode !== null) throw new Error(`O Hub encerrou ao iniciar: ${saida}`);
      expect((await fetch(`${base}/api/v1/canchas/${C1}/estado-jurado`)).status).toBe(401);
    }, { timeout: 30_000, interval: 100 });
    if (!novo.pid) throw new Error("Processo do Hub sem identificador.");
    return novo.pid;
  }
  /** SIGKILL equivale à queda de energia: nada do encerramento ordenado roda. */
  async function derrubar(sinal: "SIGKILL" | "SIGTERM"): Promise<void> {
    const atual = processo;
    if (!atual || atual.exitCode !== null || atual.signalCode !== null) return;
    const fim = once(atual, "exit");
    atual.kill(sinal);
    await fim;
    await expect(fetch(base)).rejects.toThrow();
  }
  limpezas.push(() => derrubar("SIGKILL"));
  const pid = await ligar();
  const carga = await fetch(`${base}/api/v1/sync/bootstrap/${rodeio}`, { method: "POST", headers: { authorization: `Bearer ${credencial}`, "content-type": "application/json" }, body: JSON.stringify({ client_mutation_id: v7() }) });
  expect(carga.status, await carga.clone().text()).toBe(200);

  async function entrar(pin: string): Promise<string> {
    const resposta = await fetch(`${base}/api/v1/auth/login-pin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rodeio_id: rodeio, pin }) });
    expect(resposta.status, await resposta.clone().text()).toBe(200);
    return z.object({ token: z.string() }).parse(await resposta.json()).token;
  }
  const tokens = { diretor: await entrar(PINS.diretor), juizC1: await entrar(PINS.juizC1), juizVP: await entrar(PINS.juizVP), narrador: await entrar(PINS.narrador), telao: await entrar(PINS.telao) };
  type Conta = keyof typeof tokens;
  async function chamar(conta: Conta, metodo: "GET" | "POST", caminho: string, corpo?: object) {
    const resposta = await fetch(`${base}/api/v1/${caminho}`, { method: metodo, headers: { authorization: `Bearer ${tokens[conta]}`, ...(corpo ? { "content-type": "application/json" } : {}) }, ...(corpo ? { body: JSON.stringify(corpo) } : {}) });
    const dados: unknown = await resposta.json();
    return { status: resposta.status, dados };
  }
  async function abrirVolta(modalidade: string, cancha: string): Promise<string> {
    const ordem = await chamar("diretor", "POST", `modalidades/${modalidade}/voltas/gerar-ordem`, { client_mutation_id: v7(), cancha_id: cancha, device_id: "diretor" });
    expect(ordem.status, JSON.stringify(ordem.dados)).toBe(201);
    const chamada = await chamar("narrador", "POST", `canchas/${cancha}/chamar-proximo`, { client_mutation_id: v7(), device_id: "cockpit" });
    expect(chamada.status, JSON.stringify(chamada.dados)).toBe(200);
    return z.object({ volta_id: z.string() }).parse(ordem.dados).volta_id;
  }
  const verCancha = async (conta: Conta, cancha: string) => {
    const resposta = await chamar(conta, "GET", `canchas/${cancha}/estado-jurado`);
    expect(resposta.status, JSON.stringify(resposta.dados)).toBe(200);
    const estado = estadoJuradoSchema.parse(resposta.dados);
    return { estado, brete: estado.fila.find((item) => item.status === "NA_BRETE") };
  };
  const julgar = (conta: Conta, cancha: string, corpo: object) => chamar(conta, "POST", `canchas/${cancha}/julgamentos`, { client_mutation_id: v7(), device_id: `tablet-${conta}`, occurred_at: new Date().toISOString(), ...corpo });
  /** Lê o banco do Hub por uma conexão própria, sem passar pela API testada. */
  async function noBancoDoHub<T>(ler: (db: typeof nuvem.db) => Promise<T>): Promise<T> {
    const banco = await openDatabase({ url: urlHub });
    try { return await ler(banco.db); } finally { banco.client.close(); }
  }
  return { base, pid, ligar, derrubar, tokens, chamar, abrirVolta, verCancha, julgar, noBancoDoHub, nuvem };
}
async function portaLivre(): Promise<number> {
  const servidor = createServer();
  servidor.listen(0, "127.0.0.1");
  await once(servidor, "listening");
  const endereco = servidor.address();
  if (!endereco || typeof endereco === "string") throw new Error("Porta de teste indisponível.");
  servidor.close();
  await once(servidor, "close");
  return endereco.port;
}

beforeEach(async () => { ambiente = await montar(); }, 90_000);
afterEach(async () => { for (const limpar of limpezas.splice(0).reverse()) await limpar(); limpezas = []; }, 30_000);

it("cenário 2: lançamentos simultâneos nas duas canchas não vazam eventos entre as telas", async () => {
  const { base, tokens, abrirVolta, verCancha, julgar, noBancoDoHub } = ambiente;
  type Recebido = { evento: string; texto: string };
  type Tela = { nome: string; cancha: string; interna: boolean; socket: Socket; recebidos: Recebido[] };
  const abrirTela = async (nome: string, cancha: string, token: string, interna: boolean): Promise<Tela> => {
    const socket = io(base, { auth: { token }, transports: ["websocket"], reconnection: false });
    limpezas.push(async () => { socket.disconnect(); });
    const recebidos: Recebido[] = [];
    socket.onAny((evento: string, ...dados: unknown[]) => { recebidos.push({ evento, texto: JSON.stringify(dados) }); });
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("connect_error", reject); });
    expect(await socket.timeout(3000).emitWithAck("cancha:entrar", cancha)).toEqual({ ok: true });
    return { nome, cancha, interna, socket, recebidos };
  };
  const telas = [
    await abrirTela("jurado da C1", C1, tokens.juizC1, true), await abrirTela("jurado da VP", VP, tokens.juizVP, true),
    await abrirTela("narrador da C1", C1, tokens.narrador, true), await abrirTela("narrador da VP", VP, tokens.narrador, true),
    await abrirTela("telão da C1", C1, tokens.telao, false), await abrirTela("telão da VP", VP, tokens.telao, false),
  ];
  const voltas: Record<string, string> = { [C1]: await abrirVolta(INDIVIDUAL, C1), [VP]: await abrirVolta(VACA, VP) };

  // As duas mesas lançam ao mesmo tempo, sempre pelo que o próprio retrato da cancha manda julgar.
  const lancados: Record<string, string[]> = { [C1]: [], [VP]: [] };
  const lancar = async (conta: "juizC1" | "juizVP", cancha: string, resultado: "POSITIVA" | "NEGATIVA") => {
    const { estado, brete } = await verCancha(conta, cancha);
    if (!brete?.ponteiro) throw new Error("Cancha sem laçador na brete.");
    expect(estado.volta?.id).toBe(voltas[cancha]);
    return { volta_id: voltas[cancha], inscricao_id: brete.inscricao_id, competidor_id: brete.ponteiro.competidor_id, numero_tentativa: brete.ponteiro.numero_tentativa, resultado_binario: resultado };
  };
  const RODADAS = 4;
  for (let rodada = 0; rodada < RODADAS; rodada++) {
    const [emC1, emVP] = [await lancar("juizC1", C1, "POSITIVA"), await lancar("juizVP", VP, "NEGATIVA")];
    const respostas = await Promise.all([julgar("juizC1", C1, emC1), julgar("juizVP", VP, emVP)]);
    for (const [indice, cancha] of [C1, VP].entries()) {
      const resposta = respostas[indice];
      expect(resposta?.status, JSON.stringify(resposta?.dados)).toBe(201);
      lancados[cancha]?.push(respostaJulgamento.parse(resposta?.dados).julgamento_id);
    }
  }
  const idsDe = (cancha: string) => { const ids = lancados[cancha]; if (!ids) throw new Error("Cancha sem lançamentos."); return ids; };

  // O telão só recebe o placar depois do atraso configurado; espera-se o último de cada cancha antes de comparar.
  await vi.waitFor(() => {
    for (const tela of telas) {
      const quantos = (evento: string) => tela.recebidos.filter((item) => item.evento === evento).length;
      expect(quantos("midia:placar_atualizado"), tela.nome).toBe(RODADAS);
      expect(quantos("cancha:julgamento_interno"), tela.nome).toBe(tela.interna ? RODADAS : 0);
    }
  }, { timeout: 10_000, interval: 100 });
  // Tempo extra para um evento perdido na sala errada aparecer.
  await new Promise((resolve) => setTimeout(resolve, 500));
  for (const tela of telas) {
    const outra = tela.cancha === C1 ? VP : C1, texto = tela.recebidos.map((item) => item.texto).join("\n");
    for (const estranho of [outra, voltas[outra], ...idsDe(outra)]) expect(texto.includes(String(estranho)), `${tela.nome} recebeu dado da outra cancha`).toBe(false);
    for (const proprio of idsDe(tela.cancha)) expect(texto.includes(proprio), `${tela.nome} perdeu um lançamento`).toBe(true);
    expect([...new Set(tela.recebidos.map((item) => item.evento))].sort()).toEqual([
      "cancha:brete_atualizada", ...(tela.interna ? ["cancha:julgamento_interno"] : []), "midia:placar_atualizado", "ordem:gerada"]);
  }

  // O mesmo vale para o que ficou gravado e para o retrato de cada mesa.
  for (const cancha of [C1, VP]) {
    const linhas = await noBancoDoHub((db) => db.select({ id: julgamentos.id, volta_id: julgamentos.volta_id }).from(julgamentos).where(eq(julgamentos.cancha_id, cancha)).orderBy(asc(julgamentos.id)));
    expect(linhas.map(({ id }) => id).sort()).toEqual([...idsDe(cancha)].sort());
    expect(new Set(linhas.map(({ volta_id }) => volta_id))).toEqual(new Set([voltas[cancha]]));
  }
  // A mesa de uma cancha não lança na volta da outra.
  const cruzado = await julgar("juizC1", C1, await lancar("juizVP", VP, "POSITIVA"));
  expect(cruzado.status, JSON.stringify(cruzado.dados)).toBe(409);
}, 60_000);

it("cenário 3: Quarteto retoma exatamente no Membro 3 depois de o processo do Hub ser derrubado e reaberto", async () => {
  const { pid, ligar, derrubar, abrirVolta, verCancha, julgar, noBancoDoHub, nuvem } = ambiente;
  const volta = await abrirVolta(QUARTETO, C1);
  const antes = await verCancha("juizC1", C1);
  if (!antes.brete) throw new Error("Nenhum quarteto na brete.");
  const equipe = antes.brete.inscricao_id, membros = antes.brete.membros;
  expect(membros.map(({ ordem }) => ordem)).toEqual([1, 2, 3, 4]);
  const armada = (ordem: number, resultado: "POSITIVA" | "NEGATIVA" = "POSITIVA") => {
    const membro = membros.find((item) => item.ordem === ordem);
    if (!membro) throw new Error(`Membro ${ordem} ausente.`);
    return julgar("juizC1", C1, { volta_id: volta, inscricao_id: equipe, competidor_id: membro.competidor_id, numero_tentativa: 1, resultado_binario: resultado });
  };
  const ponteiro = async () => {
    const { brete } = await verCancha("juizC1", C1);
    expect(brete?.inscricao_id).toBe(equipe);
    return { ordem: brete?.ponteiro?.ordem_membro, competidor: brete?.ponteiro?.competidor_id, armadas: brete?.armadas.length };
  };
  const competidor = (ordem: number) => membros.find((item) => item.ordem === ordem)?.competidor_id;

  expect((await armada(1)).status).toBe(201);
  expect((await armada(2, "NEGATIVA")).status).toBe(201);
  const retrato = await verCancha("juizC1", C1);
  await derrubar("SIGKILL");
  const segundo = await ligar();
  expect(segundo).not.toBe(pid);

  // O mesmo aparelho, com a mesma sessão, vê o Membro 3 na brete e as duas armadas anteriores intactas.
  expect(await ponteiro()).toEqual({ ordem: 3, competidor: competidor(3), armadas: 2 });
  const { gerado_em: _antes, ...estadoAntes } = retrato.estado, { gerado_em: _depois, ...estadoDepois } = (await verCancha("juizC1", C1)).estado;
  expect(estadoDepois).toEqual(estadoAntes);
  const [linha] = await noBancoDoHub((db) => db.select().from(ordem_chamada).where(eq(ordem_chamada.inscricao_id, equipe)));
  expect(linha).toMatchObject({ status: "NA_BRETE", ordem_membro_atual: 3, competidor_atual_id: competidor(3) });

  // Ninguém fura a sequência: o Membro 4 é recusado e o Membro 3 segue.
  expect((await armada(4)).status).toBe(409);
  expect((await armada(3)).status).toBe(201);
  await derrubar("SIGTERM");
  await ligar();
  expect(await ponteiro()).toEqual({ ordem: 4, competidor: competidor(4), armadas: 3 });
  const ultima = await armada(4);
  expect(ultima.status).toBe(201);
  const proxima = respostaJulgamento.parse(ultima.dados).proxima_inscricao_id;
  expect(proxima).not.toBeNull();
  expect((await verCancha("juizC1", C1)).brete?.inscricao_id).toBe(proxima);

  // A nuvem recebe do serviço de sincronização as quatro armadas, uma vez cada, na ordem da equipe.
  const lerArmadas = (db: typeof nuvem.db) => db.select({ id: julgamentos.id, resultado: julgamentos.resultado_binario, membro: inscricao_membros.ordem_na_equipe, substituido: julgamentos.is_superseded }).from(julgamentos)
    .innerJoin(inscricao_membros, eq(inscricao_membros.competidor_id, julgamentos.competidor_id)).where(eq(inscricao_membros.inscricao_id, equipe)).orderBy(asc(inscricao_membros.ordem_na_equipe));
  const noHub = await noBancoDoHub(lerArmadas);
  expect(noHub.map(({ membro, resultado, substituido }) => [membro, resultado, substituido])).toEqual([[1, "POSITIVA", 0], [2, "NEGATIVA", 0], [3, "POSITIVA", 0], [4, "POSITIVA", 0]]);
  await vi.waitFor(async () => { expect(await lerArmadas(nuvem.db)).toEqual(noHub); }, { timeout: 15_000, interval: 200 });
  const [espelho] = await nuvem.db.select({ status: voltas_baterias.status }).from(voltas_baterias).where(eq(voltas_baterias.id, volta));
  expect(espelho?.status).toBe("EM_ANDAMENTO");
}, 60_000);
