import { fileURLToPath } from "node:url";
import { asc, eq, ne, sql } from "drizzle-orm";
import { estadoJuradoSchema, TERMO_INSCRICAO } from "@gestao-campeira/contracts";
import { adiantarDiario } from "@gestao-campeira/api/restauro";
import { entradas_hub_cursores, hub_sync_receipts, inscricoes, julgamentos, local_event_store, modalidades, openDatabase, pre_inscricoes_fila } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { C1, INDIVIDUAL, RODEIO, SLUG, subirHub } from "./apoio-hub.js";
import type { Nuvem } from "./apoio-hub.js";
import { ligarInternet } from "./internet-de-teste.js";
import { compararBancos, conferirIntegridade } from "./paridade.js";

const PINS = { diretor: "222222", juizC1: "444444", narrador: "555555", secretaria: "666666" } as const;
const RASCUNHO = "018f7f11-0000-7000-8000-000000000003";

it("a nuvem volta de uma cópia antiga no meio do rodeio: o computador do parque reenvia o que ela perdeu, e os dois terminam iguais", async () => {
  let ligada: Awaited<ReturnType<typeof ligarInternet>> | undefined;
  const hub = await subirHub({ contas: PINS, intermediario: async (origem) => (ligada = await ligarInternet(origem, [])), variaveis: { PUBLIC_PORTAL_URL: "https://rodeio.example" }, preparar: async (db) => {
    await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(eq(inscricoes.modalidade_id, INDIVIDUAL));
    await db.update(modalidades).set({ intervalo_minimo_descanso: 0 }).where(eq(modalidades.id, INDIVIDUAL));
  } });
  try {
    if (!ligada) throw new Error("A internet de teste não subiu.");
    const internet = ligada, { nuvem, cloud, aoEncerrar, noBancoDoHub } = hub;
    const mandar = async (conta: keyof typeof PINS, caminho: string, corpo: object, esperado: number) => {
      const resposta = await hub.chamar(conta, "POST", caminho, { client_mutation_id: v7(), device_id: `aparelho-${conta}`, ...corpo });
      expect(resposta.status, `${caminho}: ${JSON.stringify(resposta.dados)}`).toBe(esperado);
      return resposta.dados;
    };
    const lancar = async (resultado_binario: "POSITIVA" | "NEGATIVA") => {
      const { fila } = estadoJuradoSchema.parse((await hub.chamar("juizC1", "GET", `canchas/${C1}/estado-jurado`)).dados), brete = fila.find(({ status }) => status === "NA_BRETE");
      if (!brete?.ponteiro) throw new Error("Cancha sem laçador na brete.");
      const { competidor_id, numero_tentativa } = brete.ponteiro;
      await mandar("juizC1", `canchas/${C1}/julgamentos`, { volta_id, inscricao_id: brete.inscricao_id, competidor_id, numero_tentativa, resultado_binario, occurred_at: new Date().toISOString() }, 201);
    };
    /** O público pede o código pelo celular, e ele chega ao computador do parque pela internet. */
    const pedirCodigo = async (na: Nuvem, cpf: string, nome: string) => {
      const resposta = await na.inject({ method: "POST", url: `/api/v1/publico/rodeios/${SLUG}/pre-fila`, payload: { client_mutation_id: v7(), modalidade_id: INDIVIDUAL, membros: [{ cpf, nome, data_nascimento: "1990-05-10", genero: "F" }], termo_aceite_versao: TERMO_INSCRICAO.versao } });
      expect(resposta.statusCode, resposta.body).toBe(201);
      return z.object({ codigo_curto: z.string() }).parse(resposta.json()).codigo_curto;
    };
    const chegouNoParque = (codigo: string) => vi.waitFor(async () => { expect(await noBancoDoHub((db) => db.$count(pre_inscricoes_fila, eq(pre_inscricoes_fila.codigo_curto, codigo)))).toBe(1); }, { timeout: 15_000, interval: 100 });
    const usarCodigo = (codigo_curto: string) => mandar("secretaria", `rodeios/${RODEIO}/inscricoes/turbo`, { codigo_curto, sessao_caixa_id, metodo: "DINHEIRO" }, 201);
    const porEnviar = () => noBancoDoHub((db) => db.$count(local_event_store, ne(local_event_store.sync_status, "SENT")));
    const tudoEnviado = (prazo = 20_000) => vi.waitFor(async () => { expect(await porEnviar()).toBe(0); }, { timeout: prazo, interval: 100 });

    // ---- O rodeio corre e a nuvem faz a cópia de sempre ----
    const { sessao_id: sessao_caixa_id } = z.object({ sessao_id: z.string() }).parse(await mandar("secretaria", "financeiro/caixa/abrir", { rodeio_id: RODEIO, saldo_inicial_centavos: 5000 }, 201));
    const { volta_id } = z.object({ volta_id: z.string() }).parse(await mandar("diretor", `modalidades/${INDIVIDUAL}/voltas/gerar-ordem`, { cancha_id: C1 }, 201));
    await mandar("narrador", `canchas/${C1}/chamar-proximo`, {}, 200);
    await lancar("POSITIVA");
    await chegouNoParque(await pedirCodigo(cloud, "39053344705", "Ana Luiza Fagundes"));
    await tudoEnviado();
    const urlCopia = new URL("copia.db", hub.urlNuvem).href;
    await nuvem.db.run(sql`VACUUM INTO ${fileURLToPath(urlCopia)}`);
    const naCopia = await noBancoDoHub((db) => db.$count(local_event_store));

    // ---- Depois da cópia: o parque segue, a nuvem recebe tudo, e o disco dela se perde ----
    const perdido = await pedirCodigo(cloud, "52998224725", "Maria Aparecida Rolim"), usadoDepois = await pedirCodigo(cloud, "11144477735", "Rosa Elaine Bicca");
    await chegouNoParque(usadoDepois);
    await usarCodigo(perdido);
    await lancar("NEGATIVA");
    await lancar("POSITIVA");
    await tudoEnviado();
    internet.cortar();
    await cloud.close();
    // Sem nuvem nenhuma, o parque não para.
    await lancar("POSITIVA");
    await usarCodigo(usadoDepois);
    const total = await noBancoDoHub((db) => db.$count(local_event_store)), [lido] = await noBancoDoHub((db) => db.select({ seq: entradas_hub_cursores.seq }).from(entradas_hub_cursores));

    // ---- A nuvem volta em outro servidor, com a cópia ----
    const copia = await openDatabase({ url: urlCopia });
    aoEncerrar(async () => { copia.client.close(); });
    await adiantarDiario(copia.client);
    expect(await copia.db.$count(hub_sync_receipts)).toBe(naCopia);
    const nova = await hub.subirNuvem(urlCopia);
    const depois = await pedirCodigo(nova.api, "28625587887", "Teresinha Goulart");
    internet.apontar(nova.origem);
    internet.religar();

    // Sozinho, o computador do parque descobre a falta e põe a nuvem em dia. O código novo não se perde, embora o diário da nuvem tenha voltado atrás.
    await tudoEnviado(30_000);
    await chegouNoParque(depois);
    await lancar("NEGATIVA");
    await usarCodigo(depois);
    await tudoEnviado();

    const { client, db } = await openDatabase({ url: hub.urlHub });
    aoEncerrar(async () => { client.close(); });
    expect((await compararBancos(client, copia.client, {})).diferencas).toEqual([{ tabela: "rodeios", id: RASCUNHO, situacao: "SO_NA_NUVEM" }]);
    const fila = await db.select({ seq: local_event_store.seq, id: local_event_store.client_mutation_id }).from(local_event_store).orderBy(asc(local_event_store.seq));
    expect(fila).toHaveLength(total + 2);
    expect(await copia.db.select({ seq: hub_sync_receipts.hub_seq, id: hub_sync_receipts.client_mutation_id }).from(hub_sync_receipts).orderBy(asc(hub_sync_receipts.hub_seq))).toEqual(fila);
    expect(await copia.db.$count(julgamentos, eq(julgamentos.volta_id, volta_id))).toBe(5);
    expect((await db.select({ seq: entradas_hub_cursores.seq }).from(entradas_hub_cursores))[0]?.seq).toBeGreaterThan(lido?.seq ?? 0);
    for (const banco of [client, copia.client]) expect(await conferirIntegridade(banco)).toEqual({ integridade: ["ok"], chavesQuebradas: 0 });
    expect(internet.relatorio().falhas).toEqual([]);
  } finally { await hub.encerrar(); }
}, 120_000);
