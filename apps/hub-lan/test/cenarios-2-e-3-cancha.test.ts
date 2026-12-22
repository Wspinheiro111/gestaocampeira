import { asc, eq, inArray } from "drizzle-orm";
import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
import { estadoJuradoSchema } from "@gestao-campeira/contracts";
import { inscricao_membros, inscricoes, julgamentos, modalidades, ordem_chamada, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { C1, INDIVIDUAL, QUARTETO, subirHub, VACA, VP } from "./apoio-hub.js";

const PINS = { diretor: "222222", juizC1: "444444", juizVP: "444445", narrador: "555555", telao: "666666" } as const;
const respostaJulgamento = z.object({ julgamento_id: z.string(), conflito: z.boolean(), proxima_inscricao_id: z.string().nullable() });
let ambiente: Awaited<ReturnType<typeof montar>>;

async function montar() {
  const usadas = [QUARTETO, VACA, INDIVIDUAL];
  const hub = await subirHub({ contas: PINS, preparar: async (db) => {
    await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(inArray(inscricoes.modalidade_id, usadas));
    await db.update(modalidades).set({ intervalo_minimo_descanso: 0 }).where(inArray(modalidades.id, usadas));
    // A conta da secretaria vira o telão: papel sem acesso à sala interna da cancha.
    await db.update(usuarios).set({ role: "MIDIA" }).where(eq(usuarios.email, "secretaria@sentinela.com.br"));
  } });
  const { chamar } = hub;
  type Conta = keyof typeof PINS;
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
  return { ...hub, abrirVolta, verCancha, julgar };
}

beforeEach(async () => { ambiente = await montar(); }, 90_000);
afterEach(async () => { await ambiente.encerrar(); }, 30_000);

it("cenário 2: lançamentos simultâneos nas duas canchas não vazam eventos entre as telas", async () => {
  const { base, token, aoEncerrar, abrirVolta, verCancha, julgar, noBancoDoHub } = ambiente;
  type Recebido = { evento: string; texto: string };
  type Tela = { nome: string; cancha: string; interna: boolean; socket: Socket; recebidos: Recebido[] };
  const abrirTela = async (nome: string, cancha: string, credencial: string, interna: boolean): Promise<Tela> => {
    const socket = io(base, { auth: { token: credencial }, transports: ["websocket"], reconnection: false });
    aoEncerrar(async () => { socket.disconnect(); });
    const recebidos: Recebido[] = [];
    socket.onAny((evento: string, ...dados: unknown[]) => { recebidos.push({ evento, texto: JSON.stringify(dados) }); });
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("connect_error", reject); });
    expect(await socket.timeout(3000).emitWithAck("cancha:entrar", cancha)).toEqual({ ok: true });
    return { nome, cancha, interna, socket, recebidos };
  };
  const telas = [
    await abrirTela("jurado da C1", C1, token("juizC1"), true), await abrirTela("jurado da VP", VP, token("juizVP"), true),
    await abrirTela("narrador da C1", C1, token("narrador"), true), await abrirTela("narrador da VP", VP, token("narrador"), true),
    await abrirTela("telão da C1", C1, token("telao"), false), await abrirTela("telão da VP", VP, token("telao"), false),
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
