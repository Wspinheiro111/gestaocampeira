import { copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { asc, eq, inArray, ne, sql } from "drizzle-orm";
import { io } from "socket.io-client";
import { computadorParqueSchema, estadoJuradoSchema, syncStatusSchema } from "@gestao-campeira/contracts";
import { audit_logs, hub_sync_receipts, inscricoes, julgamentos, local_event_store, modalidades, openDatabase, rodeios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { C1, INDIVIDUAL, RODEIO, subirHub } from "./apoio-hub.js";
import { ligarInternet } from "./internet-de-teste.js";
import { compararBancos, compararComputadores, conferirIntegridade } from "./paridade.js";

const PINS = { diretor: "222222", juizC1: "444444", narrador: "555555", secretaria: "666666" } as const;
const RASCUNHO = "018f7f11-0000-7000-8000-000000000003", TROCADO = { codigo: "HUB_SUBSTITUIDO", erro: "Este computador foi trocado por outro pela direção do rodeio. Desligue-o e use o computador novo." };
const SEM_RODEIO = { status: 503, dados: { codigo: "HUB_SEM_RODEIO", erro: "O computador do parque ainda está sem o rodeio. Aguarde a organização carregar e tente de novo." } };

it("o computador do parque queima sem internet e outro assume: refaz o banco, os mesmos aparelhos seguem e o antigo não volta a mandar", async () => {
  let ligada: Awaited<ReturnType<typeof ligarInternet>> | undefined;
  const hub = await subirHub({ contas: PINS, intermediario: async (origem) => (ligada = await ligarInternet(origem, [])), variaveis: { PUBLIC_PORTAL_URL: "https://rodeio.example" }, preparar: async (db) => {
    await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(eq(inscricoes.modalidade_id, INDIVIDUAL));
    await db.update(modalidades).set({ intervalo_minimo_descanso: 0 }).where(eq(modalidades.id, INDIVIDUAL));
  } });
  try {
    if (!ligada) throw new Error("A internet de teste não subiu.");
    const internet = ligada, { nuvem, cloud, tokenNuvem, aoEncerrar } = hub;
    const novo = await hub.montarComputador("novo.db");
    type Computador = Pick<typeof novo, "chamar">;
    const mandar = async (em: Computador, conta: keyof typeof PINS, caminho: string, corpo: object, esperado: number) => {
      const resposta = await em.chamar(conta, "POST", caminho, { client_mutation_id: v7(), device_id: `aparelho-${conta}`, ...corpo });
      expect(resposta.status, `${caminho}: ${JSON.stringify(resposta.dados)}`).toBe(esperado);
      return resposta.dados;
    };
    const inscrever = async (em: Computador, cpf: string, nome: string) => z.object({ codigo_formacao: z.string() }).parse(await mandar(em, "secretaria", `rodeios/${RODEIO}/inscricoes/turbo`,
      { sessao_caixa_id, modalidade_id: INDIVIDUAL, membros: [{ cpf, nome }], metodo: "DINHEIRO" }, 201)).codigo_formacao;
    const verCancha = async (em: Computador) => {
      const resposta = await em.chamar("juizC1", "GET", `canchas/${C1}/estado-jurado`);
      expect(resposta.status, JSON.stringify(resposta.dados)).toBe(200);
      return estadoJuradoSchema.parse(resposta.dados);
    };
    /** A armada que a tela do jurado lançaria agora. */
    const armadaDaVez = async (em: Computador, resultado_binario: "POSITIVA" | "NEGATIVA") => {
      const { fila } = await verCancha(em), brete = fila.find(({ status }) => status === "NA_BRETE");
      if (!brete?.ponteiro) throw new Error("Cancha sem laçador na brete.");
      const { competidor_id, numero_tentativa } = brete.ponteiro;
      return { client_mutation_id: v7(), volta_id, inscricao_id: brete.inscricao_id, competidor_id, numero_tentativa, resultado_binario, occurred_at: new Date().toISOString() };
    };
    const julgar = (em: Computador, armada: object) => mandar(em, "juizC1", `canchas/${C1}/julgamentos`, armada, 201);
    const tudoEnviado = (em: Pick<typeof novo, "noBanco">) => vi.waitFor(async () => { expect(await em.noBanco((db) => db.$count(local_event_store, ne(local_event_store.sync_status, "SENT")))).toBe(0); }, { timeout: 20_000, interval: 100 });

    // ---- O rodeio corre no computador antigo ----
    const { sessao_id: sessao_caixa_id } = z.object({ sessao_id: z.string() }).parse(await mandar(hub, "secretaria", "financeiro/caixa/abrir", { rodeio_id: RODEIO, saldo_inicial_centavos: 5000 }, 201));
    expect(await inscrever(hub, "39053344705", "Ana Luiza Fagundes")).toBe("SEC-0001");
    const { volta_id } = z.object({ volta_id: z.string() }).parse(await mandar(hub, "diretor", `modalidades/${INDIVIDUAL}/voltas/gerar-ordem`, { cancha_id: C1 }, 201));
    await mandar(hub, "narrador", `canchas/${C1}/chamar-proximo`, {}, 200);
    for (const resultado of ["POSITIVA", "NEGATIVA", "POSITIVA"] as const) await julgar(hub, await armadaDaVez(hub, resultado));
    await tudoEnviado({ noBanco: hub.noBancoDoHub });
    const { gerado_em: _antes, ...canchaAntes } = await verCancha(hub);

    // Retrato do banco com tudo enviado: é a ele que o computador novo tem de ficar igual.
    const urlRetrato = new URL("retrato.db", hub.urlHub).href;
    await hub.noBancoDoHub((db) => db.run(sql`VACUUM INTO ${fileURLToPath(urlRetrato)}`));

    // Cai a internet; o parque segue lançando no computador, que logo depois queima.
    internet.cortar();
    const perdida = await armadaDaVez(hub, "NEGATIVA");
    await julgar(hub, perdida);
    expect(await inscrever(hub, "52998224725", "Maria Aparecida Rolim")).toBe("SEC-0002");
    await hub.derrubar("SIGKILL");
    const enviados = await hub.noBancoDoHub((db) => db.select().from(local_event_store).where(eq(local_event_store.sync_status, "SENT")));
    const presos = await hub.noBancoDoHub((db) => db.select({ id: local_event_store.client_mutation_id }).from(local_event_store).where(ne(local_event_store.sync_status, "SENT")));
    expect(presos.length).toBeGreaterThanOrEqual(2);

    // ---- A direção troca no painel e o computador novo refaz o banco ----
    internet.religar();
    const autorizacao = { authorization: `Bearer ${tokenNuvem}` }, painel = await cloud.inject({ method: "GET", url: `/api/v1/rodeios/${RODEIO}/hub`, headers: autorizacao });
    const { atual, impedimento } = computadorParqueSchema.parse(painel.json());
    expect({ atual, impedimento }).toMatchObject({ atual: { device_id: hub.device, ultima_seq: enviados.length }, impedimento: null });
    await novo.ligar();
    // Ligado e ainda vazio, ele já atende no endereço do antigo. Ninguém perde a sessão nem a armada: tablet e telas esperam o rodeio chegar.
    expect(await novo.chamar("juizC1", "GET", `canchas/${C1}/estado-jurado`)).toEqual(SEM_RODEIO);
    expect(await novo.chamar("juizC1", "POST", `canchas/${C1}/julgamentos`, { ...perdida, device_id: "aparelho-juizC1" })).toEqual(SEM_RODEIO);
    expect(await novo.chamar("juizC1", "POST", "auth/login-pin", { rodeio_id: RODEIO, pin: PINS.juizC1 })).toEqual(SEM_RODEIO);
    const tela = io(novo.base, { auth: { token: hub.token("juizC1") }, transports: ["websocket"] }), avisos: string[] = [], recusas: string[] = [];
    aoEncerrar(async () => { tela.disconnect(); });
    tela.on("connect_error", ({ message }) => { recusas.push(message); });
    tela.on("sistema:sync_status", (aviso: unknown) => { avisos.push(syncStatusSchema.parse(aviso).modo); });
    await new Promise<void>((resolve) => { tela.io.once("reconnect_attempt", () => resolve()); });
    expect((await novo.instalar("recuperar")).status).toBe(409);
    const troca = await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${RODEIO}/trocar-hub`, headers: autorizacao, payload: { client_mutation_id: v7(), device_novo: novo.device, ultima_seq: enviados.length, motivo: "O notebook do parque queimou na chuva" } });
    expect(troca.statusCode, troca.body).toBe(200);
    const pronto = await novo.instalar("recuperar");
    expect([pronto.status, pronto.dados]).toEqual([200, { rodeio_id: RODEIO, tenant_id: expect.any(String), eventos: enviados.length, ultima_seq: enviados.length }]);

    const noNovo = await openDatabase({ url: novo.url }), retrato = await openDatabase({ url: urlRetrato });
    aoEncerrar(async () => { noNovo.client.close(); retrato.client.close(); });
    const [assinatura] = await noNovo.db.select({ id: audit_logs.id }).from(audit_logs).where(eq(audit_logs.acao, "TROCAR_HUB"));
    const { diferencas: contraRetrato, linhas } = await compararComputadores(noNovo.client, retrato.client);
    expect(contraRetrato).toEqual([`audit_logs ${assinatura?.id} só no novo`, `hub_substituicoes ${novo.device} só no novo`]);
    expect(linhas).toMatchObject({ julgamentos: 3, local_event_store: enviados.length });

    // Com a sessão que já tinham, as telas veem a cancha como ela estava no último registro que chegou à nuvem.
    const { gerado_em: _depois, ...canchaDepois } = await verCancha(novo);
    expect(canchaDepois).toEqual(canchaAntes);
    // A tela que esperava se liga sozinha, sem recarregar.
    await vi.waitFor(() => { expect(tela.connected).toBe(true); }, { timeout: 10_000, interval: 50 });
    expect(recusas).toEqual([]);
    expect(await tela.timeout(3000).emitWithAck("rodeio:entrar", RODEIO)).toEqual({ ok: true });

    // A armada que só o tablet ainda tinha entra de novo com o mesmo número, e o rodeio continua. A inscrição perdida é refeita no balcão.
    await julgar(novo, perdida);
    await julgar(novo, await armadaDaVez(novo, "POSITIVA"));
    expect(await inscrever(novo, "52998224725", "Maria Aparecida Rolim")).toBe("SEC-1001");
    await tudoEnviado(novo);
    await vi.waitFor(() => { expect(avisos).toContain("ONLINE"); }, { timeout: 10_000, interval: 100 });

    // ---- O antigo é religado por engano ----
    await hub.ligar();
    await vi.waitFor(async () => { expect(await hub.chamar("juizC1", "GET", `canchas/${C1}/estado-jurado`)).toEqual({ status: 503, dados: TROCADO }); }, { timeout: 15_000, interval: 200 });
    expect((await hub.chamar("juizC1", "POST", `canchas/${C1}/julgamentos`, { ...perdida, client_mutation_id: v7(), device_id: "aparelho-juizC1" })).status).toBe(503);
    expect((await hub.chamar("diretor", "GET", `rodeios/${RODEIO}/auditoria`)).status).toBe(200);
    // Desligado e ligado outra vez, agora sem internet, ele ainda sabe.
    await hub.derrubar("SIGTERM");
    internet.cortar();
    await hub.ligar();
    expect(await hub.chamar("juizC1", "GET", `canchas/${C1}/estado-jurado`)).toEqual({ status: 503, dados: TROCADO });
    internet.religar();
    expect((await hub.noBancoDoHub((db) => db.select({ id: local_event_store.client_mutation_id }).from(local_event_store).where(ne(local_event_store.sync_status, "SENT"))))).toEqual(presos);

    // ---- O novo e a nuvem ----
    const { diferencas } = await compararBancos(noNovo.client, nuvem.client, {});
    expect(diferencas).toEqual([{ tabela: "rodeios", id: RASCUNHO, situacao: "SO_NA_NUVEM" }]);
    const fila = await noNovo.db.select({ seq: local_event_store.seq, id: local_event_store.client_mutation_id }).from(local_event_store).orderBy(asc(local_event_store.seq));
    expect(await nuvem.db.select({ seq: hub_sync_receipts.hub_seq, id: hub_sync_receipts.client_mutation_id }).from(hub_sync_receipts).orderBy(asc(hub_sync_receipts.hub_seq))).toEqual(fila);
    expect(fila.map(({ seq }) => seq)).toEqual(fila.map((_, i) => i + 1));
    expect(fila.slice(0, enviados.length).map(({ id }) => id)).toEqual(enviados.map(({ client_mutation_id }) => client_mutation_id));
    // Nada do que o antigo refez depois do último envio chegou à nuvem por ele; a armada do tablet chegou uma vez só, pelo novo.
    expect(await nuvem.db.$count(julgamentos, eq(julgamentos.volta_id, volta_id))).toBe(5);
    expect((await nuvem.db.select({ codigo: inscricoes.codigo_formacao }).from(inscricoes).where(inArray(inscricoes.codigo_formacao, ["SEC-0001", "SEC-0002", "SEC-1001"])).orderBy(asc(inscricoes.codigo_formacao))).map(({ codigo }) => codigo)).toEqual(["SEC-0001", "SEC-1001"]);
    for (const { client } of [noNovo, nuvem]) expect(await conferirIntegridade(client)).toEqual({ integridade: ["ok"], chavesQuebradas: 0 });
    expect(await noNovo.db.$count(rodeios)).toBe(1);
  } finally { await hub.encerrar(); }
}, 120_000);

it("o computador não liga mais, mas o disco dele abre: o banco copiado segue em outro, com a mesma identificação e sem perder nada", async () => {
  let ligada: Awaited<ReturnType<typeof ligarInternet>> | undefined;
  const hub = await subirHub({ contas: { secretaria: PINS.secretaria }, intermediario: async (origem) => (ligada = await ligarInternet(origem, [])), variaveis: { PUBLIC_PORTAL_URL: "https://rodeio.example" } });
  try {
    if (!ligada) throw new Error("A internet de teste não subiu.");
    const { nuvem } = hub, comum = () => ({ client_mutation_id: v7(), device_id: "aparelho-secretaria" });
    ligada.cortar();
    const caixa = await hub.chamar("secretaria", "POST", "financeiro/caixa/abrir", { ...comum(), rodeio_id: RODEIO, saldo_inicial_centavos: 5000 });
    expect(caixa.status, JSON.stringify(caixa.dados)).toBe(201);
    const { sessao_id: sessao_caixa_id } = z.object({ sessao_id: z.string() }).parse(caixa.dados);
    const inscrever = (em: Pick<typeof hub, "chamar">, cpf: string, nome: string) => em.chamar("secretaria", "POST", `rodeios/${RODEIO}/inscricoes/turbo`, { ...comum(), sessao_caixa_id, modalidade_id: INDIVIDUAL, membros: [{ cpf, nome }], metodo: "DINHEIRO" });
    expect(await inscrever(hub, "39053344705", "Ana Luiza Fagundes")).toMatchObject({ status: 201, dados: { codigo_formacao: "SEC-0001" } });
    await hub.derrubar("SIGKILL");
    const parados = await nuvem.db.$count(hub_sync_receipts);

    // Os três arquivos do banco, como a pessoa copiaria do disco. O que ainda não tinha saído do "-wal" vai junto.
    for (const parte of ["", "-wal", "-shm"]) await copyFile(fileURLToPath(new URL(`hub.db${parte}`, hub.urlHub)), fileURLToPath(new URL(`copia.db${parte}`, hub.urlHub)));
    const outro = await hub.montarComputador("copia.db", hub.device);
    await outro.ligar();
    ligada.religar();
    expect(await inscrever(outro, "52998224725", "Maria Aparecida Rolim")).toMatchObject({ status: 201, dados: { codigo_formacao: "SEC-0002" } });
    await vi.waitFor(async () => { expect(await outro.noBanco((db) => db.$count(local_event_store, ne(local_event_store.sync_status, "SENT")))).toBe(0); }, { timeout: 20_000, interval: 100 });

    expect(await nuvem.db.$count(hub_sync_receipts)).toBeGreaterThan(parados);
    expect((await nuvem.db.select({ codigo: inscricoes.codigo_formacao }).from(inscricoes).where(inArray(inscricoes.codigo_formacao, ["SEC-0001", "SEC-0002"])).orderBy(asc(inscricoes.codigo_formacao))).map(({ codigo }) => codigo)).toEqual(["SEC-0001", "SEC-0002"]);
    expect(await nuvem.db.$count(audit_logs, eq(audit_logs.acao, "TROCAR_HUB"))).toBe(0);
  } finally { await hub.encerrar(); }
}, 120_000);
