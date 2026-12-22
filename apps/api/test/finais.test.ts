import { and, eq, inArray } from "drizzle-orm";
import { audit_logs, inscricoes, julgamentos, premiacoes_homologadas, voltas_baterias } from "@gestao-campeira/db";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { prepararBancos } from "./apoio-bancos.js";
import { CANCHA, iniciarOperacao, INDIVIDUAL, prepararFinais } from "./apoio-operacao.js";
import type { Operacao } from "./apoio-operacao.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-finais", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterEach(async () => { await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());

const duelo = (voltas: number) => ({ modo_avaliacao: "ELIMINACAO_DIRETA", voltas_classificatorias: voltas, forcas: [], eliminacao_direta: { min_armadas_por_volta_para_seguir: 1, volta_corte_recompra: 1 } });
const positivas = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, "POSITIVA" as const]));

async function iniciar(quantidade: number, ajustes: Record<string, unknown>, preparar?: Parameters<typeof iniciarOperacao>[1]) {
  let ids: string[] = [];
  operacao = await iniciarOperacao(modelo, async (nuvem, cloud) => { ids = await prepararFinais(nuvem, quantidade, ajustes); await preparar?.(nuvem, cloud); });
  const op = operacao;
  const [a, b, c] = ids;
  if (!a || !b || !c) throw new Error("Inscrições ausentes.");
  const previa = async (volta: string) => {
    const resposta = await op.get(`canchas/${CANCHA}/voltas/${volta}/previa-homologacao`, "DIRETOR_CAMPEIRO");
    expect(resposta.statusCode, resposta.body).toBe(200);
    return resposta.json();
  };
  const eliminados = async (banco = op.local) => (await banco.db.select({ id: inscricoes.id }).from(inscricoes).where(and(inArray(inscricoes.id, ids), eq(inscricoes.eliminado, 1)))).map(({ id }) => id).sort();
  const voltaDe = async (id: string, banco = op.local) => (await banco.db.select().from(voltas_baterias).where(eq(voltas_baterias.id, id)))[0];
  const conferirEspelho = async () => {
    await op.sincronizar();
    const [noHub, naNuvem] = [await op.retrato(op.local), await op.retrato(op.nuvem)];
    for (const parte of ["inscricoes", "ordem", "voltas", "canchas", "pins"] as const) expect(naNuvem[parte], parte).toEqual(noHub[parte]);
  };
  return { ...op, a, b, c, previa, eliminados, voltaDe, conferirEspelho };
}

it("leva o duelo das voltas de eliminação ao campeão, com a comissão decidindo quando ninguém passa", async () => {
  const { a, b, c, sortear, correrVolta, homologar, previa, eliminados, voltaDe, conferirEspelho, get, local, nuvem } = await iniciar(3, duelo(2));
  const primeira = await sortear(INDIVIDUAL);
  await correrVolta(primeira, positivas(a, b));
  expect((await previa(primeira)).desfecho_sugerido).toMatchObject({ situacao: "SEGUE", decisoes: [] });
  expect((await homologar(primeira, { decisao_comissao: "MANTER_TODAS" })).json()).toEqual({ erro: "A decisão da comissão não corresponde ao resultado da volta." });
  const segunda: string = (await homologar(primeira)).json().proxima_volta_id;
  expect(await voltaDe(segunda)).toMatchObject({ fase: "CLASSIFICATORIA", numero_volta: 2, forca: null, status: "PENDENTE" });
  expect(await eliminados()).toEqual([c]);

  await sortear(INDIVIDUAL, segunda);
  await correrVolta(segunda, {});
  expect(await eliminados()).toEqual([a, b, c].sort());
  const ninguem = await previa(segunda);
  expect({ ...ninguem.desfecho_sugerido, inscricoes: ninguem.desfecho_sugerido.inscricoes.sort() }).toEqual({ situacao: "NINGUEM_PASSOU", inscricoes: [a, b].sort(), decisoes: ["MANTER_TODAS"] });
  expect((await homologar(segunda)).json()).toEqual({ erro: "Nenhuma equipe atingiu o corte. A comissão precisa decidir antes de homologar." });
  expect((await homologar(segunda, { decisao_comissao: "DECLARAR_CAMPEA" })).statusCode).toBe(409);
  expect((await homologar(segunda, { decisao_comissao: "OUTRA" })).statusCode).toBe(422);
  const mantidas = await homologar(segunda, { decisao_comissao: "MANTER_TODAS" });
  expect(mantidas.statusCode, mantidas.body).toBe(200);
  const mata: string = mantidas.json().proxima_volta_id;
  // Voltam as duas que estavam na volta; quem caiu antes continua fora.
  expect(await eliminados()).toEqual([c]);
  expect(await voltaDe(mata)).toMatchObject({ fase: "MATA_MATA", numero_volta: 3, forca: null, status: "PENDENTE" });
  const [auditoria] = await local.db.select().from(audit_logs).where(eq(audit_logs.registro_id, segunda));
  expect(JSON.parse(auditoria?.valor_novo_json ?? "null")).toMatchObject({ decisao_comissao: "MANTER_TODAS", apuracao_final: { status: "REPETIR_RODADA_TODOS_ERRARAM" }, forca: null });
  // Entre rodadas do duelo também cabe acordo.
  const racha = await get(`canchas/${CANCHA}/voltas/${mata}/acordo-racha`, "PATRAO");
  expect(racha.statusCode, racha.body).toBe(200);
  expect(racha.json()).toMatchObject({ forca: null, fase: "MATA_MATA" });

  await sortear(INDIVIDUAL, mata);
  await correrVolta(mata, positivas(b));
  expect(await previa(mata)).toMatchObject({ desfecho_sugerido: null, apuracao_final_sugerida: { status: "CAMPEAO_DEFINIDO", finalistas: [b] }, resultado_homologado: null });
  const final = await homologar(mata);
  expect(final.statusCode, final.body).toBe(200);
  expect(final.json()).toEqual({ volta_id: mata, campeao_inscricao_id: b, homologada_em: expect.any(String) });
  expect((await previa(mata)).resultado_homologado).toEqual({ campeao_inscricao_id: b, forca: null, homologado_em: final.json().homologada_em });
  await conferirEspelho();
  expect(await eliminados(nuvem)).toEqual([a, c].sort());
  expect(await local.db.select().from(premiacoes_homologadas)).toHaveLength(0);
}, 45_000);

it("só declara campeã a equipe que restou no duelo depois de a comissão confirmar", async () => {
  const { a, b, c, sortear, correrVolta, homologar, previa, eliminados, conferirEspelho, pendentes, enviar } = await iniciar(3, duelo(1));
  const volta = await sortear(INDIVIDUAL);
  await correrVolta(volta, positivas(b));
  expect((await previa(volta)).desfecho_sugerido).toEqual({ situacao: "EQUIPE_UNICA", inscricoes: [b], decisoes: ["DECLARAR_CAMPEA"] });
  expect((await homologar(volta)).json()).toEqual({ erro: "Restou uma única equipe na disputa. A comissão precisa decidir antes de homologar." });
  // Acabaram as voltas de eliminação: não há próxima para a equipe seguir sozinha.
  expect((await homologar(volta, { decisao_comissao: "SEGUIR_DISPUTA" })).statusCode).toBe(409);
  const declarada = await homologar(volta, { decisao_comissao: "DECLARAR_CAMPEA" });
  expect(declarada.statusCode, declarada.body).toBe(200);
  expect(declarada.json()).toMatchObject({ campeao_inscricao_id: b });
  expect(declarada.json()).not.toHaveProperty("proxima_volta_id");
  expect(await eliminados()).toEqual([a, c].sort());
  const eventos = await pendentes();
  const ultimo = eventos.at(-1);
  if (!ultimo) throw new Error("Evento ausente.");
  const { decisao_comissao: _decisao, ...semDecisao } = ultimo.payload;
  expect((await enviar([...eventos.slice(0, -1), { ...ultimo, payload: semDecisao }])).statusCode).toBe(409);
  expect((await enviar([...eventos.slice(0, -1), { ...ultimo, payload: { ...ultimo.payload, campeao_inscricao_id: a } }])).statusCode).toBe(409);
  await conferirEspelho();
}, 45_000);

it("resolve a força com uma equipe só, sem laçar e com outra força em andamento", async () => {
  const { a, b, c, sortear, correrVolta, homologar, previa, voltaDe, conferirEspelho, local } = await iniciar(3, {});
  const classificatoria = await sortear(INDIVIDUAL);
  await correrVolta(classificatoria, positivas(a, b));
  const finais: { volta_id: string; forca: string }[] = (await homologar(classificatoria)).json().finais;
  const [forcaA, forcaB] = ["A", "B"].map((forca) => finais.find((item) => item.forca === forca)?.volta_id);
  if (!forcaA || !forcaB) throw new Error("Finais ausentes.");
  // Com duas equipes, a final precisa ser disputada: não há decisão que a encerre antes.
  expect((await homologar(forcaA, { decisao_comissao: "DECLARAR_CAMPEA" })).json()).toEqual({ erro: "A volta não está disponível para homologação nesta cancha." });
  await sortear(INDIVIDUAL, forcaA);
  // Sem sorteio não há resultado, mas quem assina precisa ver o nome de quem vai declarar campeã.
  const semLacar = await previa(forcaB), [equipeC] = await local.db.select({ codigo: inscricoes.codigo_formacao }).from(inscricoes).where(eq(inscricoes.id, c));
  expect(semLacar).toMatchObject({ desfecho_sugerido: { situacao: "EQUIPE_UNICA", inscricoes: [c], decisoes: ["DECLARAR_CAMPEA"] }, resultados: [], equipes: [{ inscricao_id: c, codigo_formacao: equipeC?.codigo }] });
  expect(semLacar.equipes[0].integrantes).toEqual([expect.any(String)]);
  expect((await previa(forcaA)).equipes.map(({ inscricao_id }: { inscricao_id: string }) => inscricao_id).sort()).toEqual([a, b].sort());
  expect((await homologar(forcaB)).statusCode).toBe(409);
  const unica = await homologar(forcaB, { decisao_comissao: "DECLARAR_CAMPEA" });
  expect(unica.statusCode, unica.body).toBe(200);
  expect(unica.json()).toMatchObject({ campeao_inscricao_id: c });
  expect(await voltaDe(forcaB)).toMatchObject({ status: "HOMOLOGADA", encerrado_por_acordo_racha: 0 });
  expect(await local.db.select().from(julgamentos).where(eq(julgamentos.volta_id, forcaB))).toHaveLength(0);
  expect(await previa(forcaB)).toMatchObject({ resultado_homologado: { campeao_inscricao_id: c, forca: "B" }, equipes: semLacar.equipes });
  // A Força A segue na cancha como estava.
  await correrVolta(forcaA, positivas(a));
  expect((await homologar(forcaA)).json()).toMatchObject({ campeao_inscricao_id: a });
  await conferirEspelho();
}, 45_000);

it("quando todas erram, a equipe que já pagou recompra volta só pela inscrição nova", async () => {
  let origem = "";
  const { a, b, c, sortear, correrVolta, homologar, previa, eliminados } = await iniciar(3, duelo(2), async (nuvem) => {
    // Dado da fixture: a segunda inscrição é a recompra da primeira.
    const [antiga] = await nuvem.select().from(inscricoes).where(and(eq(inscricoes.modalidade_id, INDIVIDUAL), eq(inscricoes.status_pagamento, "PAGO"))).orderBy(inscricoes.id).limit(1);
    origem = antiga?.id ?? "";
    const pagas = await nuvem.select({ id: inscricoes.id }).from(inscricoes).where(and(eq(inscricoes.modalidade_id, INDIVIDUAL), eq(inscricoes.status_pagamento, "PAGO"))).orderBy(inscricoes.id).limit(2);
    await nuvem.update(inscricoes).set({ is_recompra: 1, inscricao_origem_id: origem }).where(eq(inscricoes.id, pagas[1]?.id ?? ""));
  });
  expect(origem).toBe(a);
  const volta = await sortear(INDIVIDUAL);
  await correrVolta(volta, {});
  expect((await previa(volta)).desfecho_sugerido.inscricoes.sort()).toEqual([b, c].sort());
  const mantidas = await homologar(volta, { decisao_comissao: "MANTER_TODAS" });
  expect(mantidas.statusCode, mantidas.body).toBe(200);
  expect(await eliminados()).toEqual([a]);
  await sortear(INDIVIDUAL, mantidas.json().proxima_volta_id);
}, 45_000);
