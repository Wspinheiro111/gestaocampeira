import { and, asc, eq, inArray } from "drizzle-orm";
import { audit_logs, competidores, inscricao_membros, inscricoes, modalidades, ordem_chamada } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { prepararBancos } from "./apoio-bancos.js";
import { DUELO, DUPLA, iniciarOperacao, INDIVIDUAL, RODEIO, SLUG } from "./apoio-operacao.js";
import type { Banco, Operacao } from "./apoio-operacao.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-balcao-cavalo", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterEach(async () => { await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());
const iniciar = async (preparar?: (nuvem: Banco["db"]) => Promise<unknown>) => (operacao = await iniciarOperacao(modelo, preparar));

const PAI = { cpf: "52998224725", nome: "Valdomiro Rolim" }, FILHO = { cpf: "11144477735", nome: "Tiaraju Rolim" }, OUTRO = { cpf: "39053344705", nome: "Celso Prestes" }, VIZINHO = { cpf: "86288366757", nome: "Mateus Prestes" };
const turbo = `rodeios/${RODEIO}/inscricoes/turbo`, previa = `rodeios/${RODEIO}/inscricoes/previa-balcao`, busca = `rodeios/${RODEIO}/inscricoes/busca`;
/** Deixa pagas as primeiras inscrições do Duelo e simplifica a volta para uma armada. */
async function pagarDuelo(db: Banco["db"], quantidade: number, intervalo_minimo_descanso: number): Promise<void> {
  const [modalidade] = await db.select().from(modalidades).where(eq(modalidades.id, DUELO));
  const lista = await db.select({ id: inscricoes.id }).from(inscricoes).where(eq(inscricoes.modalidade_id, DUELO)).orderBy(asc(inscricoes.id)).limit(quantidade);
  if (!modalidade || lista.length !== quantidade) throw new Error("Duelo sem inscrições suficientes.");
  await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(inArray(inscricoes.id, lista.map(({ id }) => id)));
  const regras = z.record(z.string(), z.unknown()).parse(JSON.parse(modalidade.config_regras_json));
  await db.update(modalidades).set({ intervalo_minimo_descanso, config_regras_json: JSON.stringify({ ...regras, armadas_por_volta: 1, armadas_por_integrante: [1] }) }).where(eq(modalidades.id, DUELO));
}
const pagamento = (sessao_caixa_id: string) => ({ client_mutation_id: v7(), sessao_caixa_id, device_id: "balcao", metodo: "DINHEIRO" });

it("separa na fila dois laçadores que montam o mesmo cavalo, mesmo com o parceiro inscrito antes", async () => {
  const { local, nuvem, post, abrirCaixa, sortear, chamarPrimeira, ordem, integrantes, pendentes, enviar, sincronizar, retrato } = await iniciar(async (db) => {
    const lista = await db.select({ id: inscricoes.id }).from(inscricoes).where(eq(inscricoes.modalidade_id, DUPLA)).orderBy(asc(inscricoes.id));
    await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(inArray(inscricoes.id, lista.slice(6, 14).map(({ id }) => id)));
    await db.update(modalidades).set({ intervalo_minimo_descanso: 2 }).where(eq(modalidades.id, DUPLA));
  });
  const caixa = await abrirCaixa();
  const inscrever = (membros: object[], extra: object = {}, modalidade_id = DUPLA) => post(turbo, "SECRETARIA", { ...pagamento(caixa), modalidade_id, membros, ...extra });
  const comPai = { cavalos_compartilhados: [{ cpf: FILHO.cpf, com_cpf: PAI.cpf }] };

  // Sem o parceiro inscrito nesta modalidade, a tela avisa em vez de aceitar um vínculo que não separa ninguém.
  expect((await inscrever([PAI], {}, INDIVIDUAL)).statusCode).toBe(201);
  expect((await inscrever([FILHO, VIZINHO], comPai)).json()).toEqual({ erro: "Quem divide o cavalo com Tiaraju Rolim ainda não está inscrito nesta modalidade. Marque ao inscrever o segundo." });
  const doPai = await inscrever([PAI, OUTRO]);
  expect(doPai.statusCode, doPai.body).toBe(201);
  expect((await inscrever([FILHO, VIZINHO], { cavalos_compartilhados: [{ cpf: FILHO.cpf, com_cpf: FILHO.cpf }] })).statusCode).toBe(422);
  expect((await inscrever([FILHO, VIZINHO], { cavalos_compartilhados: [{ cpf: OUTRO.cpf, com_cpf: PAI.cpf }] })).json()).toEqual({ erro: "Escolha qual integrante da equipe divide o cavalo." });

  const voltaId = await sortear(DUPLA);
  await chamarPrimeira();
  const posicaoDo = async (id: string) => (await ordem(voltaId)).find(({ inscricao_id }) => inscricao_id === id)?.posicao ?? 0;
  const equipe = { modalidade_id: DUPLA, membros: [FILHO, VIZINHO] };
  const semCavalo = await post(previa, "SECRETARIA", equipe), comCavalo = await post(previa, "SECRETARIA", { ...equipe, ...comPai });
  expect([semCavalo.statusCode, comCavalo.statusCode], comCavalo.body).toEqual([200, 200]);
  // A prévia não grava nada: o pai continua sem chave.
  expect((await integrantes(doPai.json().inscricao_id))[0]?.chave_cavalo_compartilhado).toBeNull();

  const pedido = { ...pagamento(caixa), ...equipe, ...comPai };
  const doFilho = await post(turbo, "SECRETARIA", pedido);
  expect(doFilho.statusCode, doFilho.body).toBe(201);
  expect((await post(turbo, "SECRETARIA", pedido)).json()).toEqual(doFilho.json());
  expect((await post(turbo, "SECRETARIA", { ...pedido, cavalos_compartilhados: undefined })).statusCode).toBe(409);
  const { inscricao_id, posicao } = z.object({ inscricao_id: z.string(), posicao: z.number() }).parse(doFilho.json());
  expect(posicao).toBe(comCavalo.json().encaixe.posicao);
  expect(comCavalo.json().encaixe.descanso_reduzido).toBe(false);
  expect(Math.abs(posicao - await posicaoDo(doPai.json().inscricao_id))).toBeGreaterThan(2);

  const [pai] = await integrantes(doPai.json().inscricao_id), [filho] = await integrantes(inscricao_id);
  expect(filho?.chave_cavalo_compartilhado).toBeTruthy();
  expect(pai?.chave_cavalo_compartilhado).toBe(filho?.chave_cavalo_compartilhado);
  // A inscrição do pai em outra prova fica como estava: o descanso é por modalidade.
  const [naOutra] = await local.db.select({ chave: inscricao_membros.chave_cavalo_compartilhado }).from(inscricao_membros).innerJoin(inscricoes, eq(inscricoes.id, inscricao_membros.inscricao_id)).where(and(eq(inscricoes.modalidade_id, INDIVIDUAL), eq(inscricao_membros.competidor_id, pai?.competidor_id ?? "")));
  expect(naOutra).toEqual({ chave: null });
  expect(await local.db.select().from(audit_logs).where(eq(audit_logs.acao, "COMPARTILHAR_CAVALO"))).toMatchObject([{ registro_id: pai?.id, valor_novo_json: JSON.stringify({ chave: pai?.chave_cavalo_compartilhado, inscricao_id }) }]);

  // O vínculo mexe na inscrição de outra equipe, então a nuvem só aceita o que é desta modalidade e desta chave.
  const eventos = await pendentes(), alvo = eventos.findIndex(({ payload }) => JSON.stringify(payload).includes(FILHO.cpf));
  for (const evento of eventos.slice(0, alvo)) expect((await enviar([evento])).statusCode).toBe(200);
  const evento = eventos[alvo];
  if (!evento) throw new Error("Evento ausente.");
  const { comando, ...resto } = z.looseObject({ comando: z.looseObject({ cavalos_vinculados: z.array(z.looseObject({})).length(1) }) }).parse(evento.payload);
  const [deFora] = await nuvem.db.select({ id: inscricao_membros.id }).from(inscricao_membros).innerJoin(inscricoes, eq(inscricoes.id, inscricao_membros.inscricao_id)).where(eq(inscricoes.modalidade_id, DUELO)).limit(1);
  for (const troca of [{ membro_id: deFora?.id }, { chave: "outra-chave" }]) {
    const adulterado = { ...evento, payload: { ...resto, comando: { ...comando, cavalos_vinculados: comando.cavalos_vinculados.map((vinculo) => ({ ...vinculo, ...troca })) } } };
    expect((await enviar([adulterado])).statusCode).toBe(409);
  }
  await sincronizar();
  expect(await retrato(nuvem)).toEqual(await retrato(local));
}, 40_000);

it("divide o cavalo dentro da equipe e entre três pessoas, e recusa quem já divide cavalos diferentes", async () => {
  const { local, nuvem, post, abrirCaixa, integrantes, sincronizar, retrato } = await iniciar();
  const caixa = await abrirCaixa();
  const inscrever = (modalidade_id: string, membros: object[], pares?: object[]) => post(turbo, "SECRETARIA", { ...pagamento(caixa), modalidade_id, membros, cavalos_compartilhados: pares });
  const chaves = async (resposta: { json(): { inscricao_id: string } }) => (await integrantes(resposta.json().inscricao_id)).map(({ chave_cavalo_compartilhado }) => chave_cavalo_compartilhado);

  const dupla = await inscrever(DUPLA, [PAI, FILHO], [{ cpf: FILHO.cpf, com_cpf: PAI.cpf }]);
  expect(dupla.statusCode, dupla.body).toBe(201);
  const [chave, igual] = await chaves(dupla);
  expect(chave).toBeTruthy();
  expect(igual).toBe(chave);
  // O terceiro entra depois e usa a chave que os dois já tinham. Ninguém precisa ser alterado de novo.
  const segunda = await inscrever(DUPLA, [OUTRO, VIZINHO], [{ cpf: OUTRO.cpf, com_cpf: FILHO.cpf }]);
  expect(segunda.statusCode, segunda.body).toBe(201);
  expect(await chaves(segunda)).toEqual([chave, null]);
  expect(await local.db.select().from(audit_logs).where(eq(audit_logs.acao, "COMPARTILHAR_CAVALO"))).toHaveLength(0);

  // Cada um já divide um cavalo com outra pessoa: juntar os dois grupos exige alguém conferir antes.
  const conflito = await post(previa, "SECRETARIA", { modalidade_id: DUPLA, membros: [{ ...VIZINHO, chave_cavalo_compartilhado: "gateado" }, { cpf: "15350946056", nome: "Rui Antunes" }], cavalos_compartilhados: [{ cpf: VIZINHO.cpf, com_cpf: PAI.cpf }] });
  expect(conflito.statusCode).toBe(409);
  expect(conflito.json().erro).toContain("já dividem cavalos diferentes");
  await sincronizar();
  expect(await retrato(nuvem)).toEqual(await retrato(local));
}, 40_000);

it("conta à tela da secretaria o turno que ficou aberto e encontra inscrições por código, nome e CPF", async () => {
  const { hub, tokens, get, post, abrirCaixa, sortear, chamarPrimeira, ordem, julgar, local, reabrirHub } = await iniciar((db) => pagarDuelo(db, 3, 0));
  const antes = await get(`rodeios/${RODEIO}/balcao`, "SECRETARIA");
  expect(antes.statusCode, antes.body).toBe(200);
  expect(antes.headers["cache-control"]).toBe("no-store");
  expect(antes.json()).toMatchObject({ rodeio: { slug: SLUG, status: "EM_ANDAMENTO" }, turno: null, impressora: false });
  expect(antes.json().operador).toBeTruthy();
  expect(antes.json().entidades.length).toBeGreaterThan(1);
  expect(JSON.stringify(antes.json())).not.toMatch(/hash|email|cpf/i);

  const caixa = await abrirCaixa();
  expect((await get(`rodeios/${RODEIO}/balcao`, "SECRETARIA")).json().turno).toMatchObject({ sessao_id: caixa, saldo_inicial_centavos: 0 });
  expect((await get(`rodeios/${RODEIO}/balcao`, "NARRADOR")).statusCode).toBe(403);
  expect((await hub.inject({ method: "GET", url: `/api/v1/rodeios/${RODEIO}/balcao` })).statusCode).toBe(401);
  expect((await get(`rodeios/${v7()}/balcao`, "SECRETARIA")).statusCode).toBe(404);
  // Com impressora ligada, a tela já sabe que não precisa oferecer o PDF primeiro.
  const outro = await reabrirHub({ enviarImpressora: async () => ({ estado: "ENVIADO" }) });
  try { expect((await outro.inject({ method: "GET", url: `/api/v1/rodeios/${RODEIO}/balcao`, headers: { authorization: `Bearer ${tokens.SECRETARIA}` } })).json()).toMatchObject({ impressora: true, turno: { sessao_id: caixa } }); }
  finally { await outro.close(); }

  const buscar = async (texto?: string) => { const resposta = await post(busca, "SECRETARIA", { busca: texto }); expect(resposta.statusCode, resposta.body).toBe(200); return resposta.json().inscricoes; };
  // As inscrições online do rodeio não são deste operador.
  expect(await buscar()).toEqual([]);
  const inscrita = await post(turbo, "SECRETARIA", { ...pagamento(caixa), modalidade_id: DUELO, membros: [{ ...PAI, nome: "Valdomiro Ávila" }] });
  expect(inscrita.statusCode, inscrita.body).toBe(201);
  const esperada = { inscricao_id: inscrita.json().inscricao_id, codigo_formacao: "SEC-0001", modalidade: "Duelo Individual — Taça das Missões", categoria: null, integrantes: ["Valdomiro Ávila"], status_pagamento: "PAGO", valor_pago_centavos: 15000, is_recompra: false, eliminada: false, fila: null };
  for (const texto of [undefined, "sec-1", "SEC 0001", "avila", PAI.cpf, "529.982.247-25"]) expect(await buscar(texto)).toMatchObject([esperada]);
  expect(JSON.stringify(await buscar())).not.toContain(PAI.cpf);
  expect((await buscar("1")).map(({ codigo_formacao }: { codigo_formacao: string }) => codigo_formacao)).toEqual(expect.arrayContaining(["SEC-0001"]));
  expect(await buscar(FILHO.cpf)).toEqual([]);
  for (const texto of ["ab", "", " "]) expect((await post(busca, "SECRETARIA", { busca: texto })).statusCode).toBe(422);
  expect((await post(busca, "JUIZ", {})).statusCode).toBe(403);

  // Depois do sorteio, a busca mostra o lugar na fila e quem já pode pedir recompra.
  const voltaId = await sortear(DUELO);
  await chamarPrimeira();
  const [primeira] = await ordem(voltaId);
  if (!primeira) throw new Error("Fila vazia.");
  await julgar(voltaId, primeira.inscricao_id, "NEGATIVA");
  const [linha] = await local.db.select({ codigo: inscricoes.codigo_formacao }).from(inscricoes).where(eq(inscricoes.id, primeira.inscricao_id));
  expect(await buscar(linha?.codigo)).toMatchObject([{ inscricao_id: primeira.inscricao_id, eliminada: true, fila: { numero_volta: 1, posicao: 1, status: "CONCLUIDO" } }]);
  expect(await local.db.select().from(ordem_chamada).where(inArray(ordem_chamada.inscricao_id, [esperada.inscricao_id]))).toHaveLength(1);
  expect((await buscar())[0].fila).toMatchObject({ numero_volta: 1 });
  expect(await local.db.select().from(competidores).where(eq(competidores.cpf, FILHO.cpf))).toEqual([]);
}, 40_000);
