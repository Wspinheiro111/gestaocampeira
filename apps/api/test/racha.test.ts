import { and, asc, eq, inArray } from "drizzle-orm";
import { audit_logs, homologacao_pin, inscricoes, julgamentos, local_event_store, modalidades, ordem_chamada, premiacoes_homologadas, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { AVISO_HOMOLOGACAO, previaRachaSchema, resultadoRachaSchema } from "@gestao-campeira/contracts";
import { prepararBancos } from "./apoio-bancos.js";
import { CANCHA, iniciarOperacao, INDIVIDUAL, prepararFinais, TENANT } from "./apoio-operacao.js";
import type { Operacao } from "./apoio-operacao.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-racha", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterEach(async () => { await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());

const caminho = (volta: string, cancha = CANCHA) => `canchas/${cancha}/voltas/${volta}/acordo-racha`;
const positivas = (ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id, "POSITIVA" as const]));
const soma = (parcelas: readonly { valor_centavos: number }[]) => parcelas.reduce((total, { valor_centavos }) => total + valor_centavos, 0);

/** Classificatória homologada com todas as inscrições na Força A: a final fica pendente, pronta para acordo ou sorteio. */
async function chegarNaFinal(quantidade: number, ajustes: Record<string, unknown> = {}) {
  let ids: string[] = [];
  operacao = await iniciarOperacao(modelo, async (nuvem) => { ids = await prepararFinais(nuvem, quantidade, ajustes); });
  const op = operacao;
  const classificatoria = await op.sortear(INDIVIDUAL);
  await op.correrVolta(classificatoria, positivas(ids));
  const homologada = await op.homologar(classificatoria);
  expect(homologada.statusCode, homologada.body).toBe(200);
  const final: string = homologada.json().finais.find((item: { forca: string }) => item.forca === "A").volta_id;
  let endereco = 0;
  const assinar = (volta: string, corpo: object, papel: keyof Operacao["tokens"] = "DIRETOR_CAMPEIRO", remoteAddress = `10.2.0.${++endereco}`) =>
    op.hub.inject({ method: "POST", url: `/api/v1/${caminho(volta)}`, remoteAddress, headers: { authorization: `Bearer ${op.tokens[papel]}` }, payload: corpo });
  const consultar = async (volta: string, pote?: number) => {
    const resposta = await op.get(`${caminho(volta)}${pote === undefined ? "" : `?valor_pote_centavos=${pote}`}`, "DIRETOR_CAMPEIRO");
    expect(resposta.statusCode, resposta.body).toBe(200);
    expect(resposta.headers["cache-control"]).toBe("no-store");
    return previaRachaSchema.parse(resposta.json());
  };
  const acordo = (versao_previa: string, valor_pote_centavos: number, pin = "222222") => ({ client_mutation_id: v7(), device_id: "mesa-diretor", pin, motivo: "Finalistas pediram a divisão do prêmio", versao_previa, valor_pote_centavos });
  const sortearVolta = async (volta_id: string) => {
    const resposta = await op.post(`modalidades/${INDIVIDUAL}/voltas/gerar-ordem`, "DIRETOR_CAMPEIRO", { client_mutation_id: v7(), cancha_id: CANCHA, device_id: "diretor", volta_id });
    expect(resposta.statusCode, resposta.body).toBe(201);
  };
  return { ...op, ids, classificatoria, final, assinar, consultar, acordo, sortearVolta };
}

it("divide R$ 1.000,00 entre três finalistas sem perder centavo e só com PIN de quem pode assinar", async () => {
  const { local, nuvem, hub, tokens, get, ids, classificatoria, final, assinar, consultar, acordo, sincronizar, pendentes, enviar, retrato } = await chegarNaFinal(3);
  const previa = await consultar(final);
  expect(previa).toMatchObject({ modalidade_nome: "Tiro de Laço Individual", forca: "A", fase: "FORCA_FINAL", numero_volta: 2, aviso: AVISO_HOMOLOGACAO, referencia_cadastro_centavos: 75000, divisao: null });
  expect(AVISO_HOMOLOGACAO).toBe("Os cálculos abaixo são sugestão técnica. A homologação esportiva é soberana da Comissão Julgadora.");
  expect(previa.finalistas.map(({ inscricao_id }) => inscricao_id).sort()).toEqual([...ids].sort());
  for (const finalista of previa.finalistas) expect(finalista.integrantes).toHaveLength(1);
  const primeiro = previa.finalistas[0]?.inscricao_id;
  const comValor = await consultar(final, 100_000);
  expect(comValor.versao).toBe(previa.versao);
  expect(comValor.divisao?.map(({ valor_centavos }) => valor_centavos)).toEqual([33_334, 33_333, 33_333]);
  expect(comValor.divisao?.[0]?.inscricao_id).toBe(primeiro);
  expect((await get(`${caminho(final)}?valor_pote_centavos=2`, "DIRETOR_CAMPEIRO")).statusCode).toBe(409);
  expect((await get(`${caminho(final)}?valor_pote_centavos=10.5`, "DIRETOR_CAMPEIRO")).statusCode).toBe(422);
  expect((await get(caminho(final), "SECRETARIA")).statusCode).toBe(403);
  expect((await get(caminho(final), "JUIZ_CHEFE")).statusCode).toBe(403);

  const pedido = acordo(previa.versao, 100_000);
  const antes = await retrato(local);
  const { pin: _pin, ...semPin } = pedido;
  const recusas = await Promise.all([assinar(final, semPin), assinar(final, { ...pedido, pin: "12" }), assinar(final, { ...pedido, pin: "999999" }), assinar(final, { ...pedido, pin: "333333" })]);
  expect(recusas.map(({ statusCode }) => statusCode)).toEqual([403, 403, 403, 403]);
  expect((await assinar(final, { ...pedido, pin: "333333" }, "JUIZ_CHEFE")).statusCode).toBe(403);
  expect((await assinar(final, { ...pedido, motivo: "curto" })).statusCode).toBe(422);
  expect((await assinar(final, { ...pedido, valor_pote_centavos: 0 })).statusCode).toBe(422);
  expect((await assinar(final, { ...pedido, valor_pote_centavos: 1000.5 })).statusCode).toBe(422);
  expect((await assinar(final, { ...pedido, valor_pote_centavos: 2 })).statusCode).toBe(409);
  expect((await assinar(final, { ...pedido, versao_previa: "0".repeat(64) })).json()).toEqual({ erro: "A prévia mudou; confira novamente antes de assinar." });
  expect((await assinar(classificatoria, pedido)).statusCode).toBe(409);
  expect((await hub.inject({ method: "POST", url: `/api/v1/${caminho(final)}`, remoteAddress: "10.3.0.1", payload: pedido })).statusCode).toBe(401);
  expect((await hub.inject({ method: "POST", url: `/api/v1/${caminho(final, v7())}`, remoteAddress: "10.3.0.1", headers: { authorization: `Bearer ${tokens.DIRETOR_CAMPEIRO}` }, payload: pedido })).statusCode).toBe(404);
  // Nenhuma recusa deixa rastro de premiação, assinatura ou evento.
  expect(await retrato(local)).toEqual(antes);

  const respostas = await Promise.all([assinar(final, pedido), assinar(final, pedido)]);
  const [resposta] = respostas.filter(({ statusCode }) => statusCode === 200);
  if (!resposta) throw new Error(respostas.map(({ body }) => body).join());
  const acertado = resultadoRachaSchema.parse(resposta.json());
  expect(soma(acertado.premiacoes)).toBe(100_000);
  expect(acertado.premiacoes.map(({ valor_centavos }) => valor_centavos)).toEqual([33_334, 33_333, 33_333]);
  const repeticao = await assinar(final, pedido);
  expect(repeticao.statusCode, repeticao.body).toBe(200);
  expect(repeticao.json()).toEqual(resposta.json());
  expect((await assinar(final, { ...pedido, valor_pote_centavos: 90_000 })).json()).toEqual({ erro: "Identificador da solicitação já utilizado." });
  expect((await assinar(final, acordo(previa.versao, 100_000))).json()).toEqual({ erro: "Esta volta já foi homologada." });

  const [volta] = await local.db.select().from(voltas_baterias).where(eq(voltas_baterias.id, final));
  const [diretor] = await local.db.select().from(usuarios).where(and(eq(usuarios.tenant_id, TENANT), eq(usuarios.role, "DIRETOR_CAMPEIRO")));
  expect(volta).toMatchObject({ status: "HOMOLOGADA", encerrado_por_acordo_racha: 1, homologada_por: diretor?.id, homologada_por_pin_em: acertado.homologada_em });
  const premiacoes = await local.db.select().from(premiacoes_homologadas).orderBy(asc(premiacoes_homologadas.id));
  expect(premiacoes).toHaveLength(3);
  for (const premiacao of premiacoes) {
    expect(premiacao).toMatchObject({ modalidade_id: INDIVIDUAL, forca: "A", colocacao: 1, por_acordo_racha: 1, homologado_por: diretor?.id, homologado_por_pin_em: acertado.homologada_em, pago: 0, pago_em: null });
    expect(premiacao.recibo_codigo).toMatch(/^PR-[0-9A-F]{10}$/);
  }
  const assinaturas = await local.db.select().from(homologacao_pin).where(eq(homologacao_pin.volta_id, final));
  expect(assinaturas).toMatchObject([{ acao: "ACORDO_RACHA", usuario_id: diretor?.id, client_mutation_id: pedido.client_mutation_id }]);
  const auditoria = await local.db.select().from(audit_logs).where(eq(audit_logs.registro_id, final));
  expect(auditoria).toMatchObject([{ acao: "ACORDO_RACHA", pin_verificado: 1, motivo: pedido.motivo, device_id: "mesa-diretor" }]);
  const [gravado] = await local.db.select().from(local_event_store).where(eq(local_event_store.event_type, "FORCA_ENCERRADA_RACHA_PIN"));
  expect(gravado?.payload_json).not.toContain("222222");
  // Quem fechou acordo não pode ser sorteado de novo nem perder o registro assinado.
  expect((await operacao!.post(`modalidades/${INDIVIDUAL}/voltas/gerar-ordem`, "DIRETOR_CAMPEIRO", { client_mutation_id: v7(), cancha_id: CANCHA, device_id: "diretor", volta_id: final })).statusCode).toBe(409);
  await expect(local.db.delete(premiacoes_homologadas)).rejects.toThrow();
  await expect(local.db.update(premiacoes_homologadas).set({ valor_premio_centavos: 1 })).rejects.toThrow();

  const eventos = await pendentes();
  const ultimo = eventos.at(-1);
  if (ultimo?.event_type !== "FORCA_ENCERRADA_RACHA_PIN") throw new Error("Evento do acordo ausente.");
  const alterar = (payload: Record<string, unknown>) => enviar([...eventos.slice(0, -1), { ...ultimo, payload: { ...ultimo.payload, ...payload } }]);
  const parcelas = acertado.premiacoes.map(({ recibo_codigo: _codigo, ...parcela }) => parcela);
  const [a, b, c] = parcelas;
  if (!a || !b || !c) throw new Error("Parcelas ausentes.");
  expect((await alterar({ premiacoes: [{ ...a, valor_centavos: 33_333 }, { ...b, valor_centavos: 33_334 }, c] })).statusCode).toBe(409);
  expect((await alterar({ premiacoes: [a, b] })).statusCode).toBe(409);
  expect((await alterar({ valor_pote_centavos: 90_000 })).statusCode).toBe(409);
  expect((await alterar({ premiacoes: [a] })).statusCode).toBe(422);
  expect((await enviar([...eventos.slice(0, -1), { ...ultimo, actor_user_id: (await local.db.select().from(usuarios).where(eq(usuarios.role, "JUIZ_CHEFE")))[0]?.id }])).statusCode).toBe(409);
  expect(await nuvem.db.select().from(premiacoes_homologadas)).toHaveLength(0);
  expect((await sincronizar()).at(-1)).toBe("FORCA_ENCERRADA_RACHA_PIN");
  const [noHub, naNuvem] = [await retrato(local), await retrato(nuvem)];
  for (const parte of ["inscricoes", "ordem", "voltas", "premiacoes", "pins"] as const) expect(naNuvem[parte], parte).toEqual(noHub[parte]);
}, 45_000);

it("entre rodadas divide só com quem continua e recusa acordo no meio ou depois do campeão", async () => {
  const { local, nuvem, ids, final, assinar, consultar, acordo, sortearVolta, correrVolta, julgar, ordem, get, homologar, sincronizar, retrato } = await chegarNaFinal(3);
  const [um, dois, tres] = ids;
  if (!um || !dois || !tres) throw new Error("Finalistas ausentes.");
  await sortearVolta(final);
  // Sorteada e ainda sem armada, os três continuam na disputa.
  const sorteada = await consultar(final);
  expect(sorteada.finalistas).toHaveLength(3);
  await correrVolta(final, positivas([um, dois]), 1);
  const noMeio = await get(caminho(final), "DIRETOR_CAMPEIRO");
  expect([noMeio.statusCode, noMeio.json()]).toEqual([409, { erro: "A rodada está pela metade. Conclua as armadas e resolva os conflitos antes de registrar o acordo." }]);
  expect((await assinar(final, acordo(sorteada.versao, 80_000))).statusCode).toBe(409);
  for (const { inscricao_id } of (await ordem(final)).slice(1)) await julgar(final, inscricao_id, inscricao_id === tres ? "NEGATIVA" : "POSITIVA");
  const completa = await consultar(final, 80_001);
  expect(completa.finalistas.map(({ inscricao_id }) => inscricao_id).sort()).toEqual([um, dois].sort());
  expect(completa.divisao?.map(({ valor_centavos }) => valor_centavos)).toEqual([40_001, 40_000]);
  expect(completa.versao).not.toBe(sorteada.versao);
  expect((await assinar(final, acordo(sorteada.versao, 80_001))).statusCode).toBe(409);
  // O patrão também pode assinar, com o PIN dele.
  const fechado = await assinar(final, acordo(completa.versao, 80_001, "111111"), "PATRAO");
  expect(fechado.statusCode, fechado.body).toBe(200);
  const equipes = await local.db.select({ id: inscricoes.id, eliminado: inscricoes.eliminado }).from(inscricoes).where(inArray(inscricoes.id, ids));
  expect(Object.fromEntries(equipes.map(({ id, eliminado }) => [id, eliminado]))).toEqual({ [um]: 0, [dois]: 0, [tres]: 1 });
  expect((await homologar(final)).statusCode).toBe(409);
  expect(await local.db.select().from(julgamentos).where(eq(julgamentos.volta_id, final))).toHaveLength(3);
  await sincronizar();
  const [noHub, naNuvem] = [await retrato(local), await retrato(nuvem)];
  for (const parte of ["inscricoes", "ordem", "voltas", "canchas", "premiacoes", "pins"] as const) expect(naNuvem[parte], parte).toEqual(noHub[parte]);
  expect(noHub.canchas.find(({ id }) => id === CANCHA)?.volta_ativa_id).toBeNull();
}, 45_000);

it("no mata-mata usa a última assinatura; com campeão definido ou regra que proíbe, não há acordo", async () => {
  const { local, ids, final, assinar, consultar, acordo, sortearVolta, correrVolta, homologar, get } = await chegarNaFinal(2);
  const [um, dois] = ids;
  if (!um || !dois) throw new Error("Finalistas ausentes.");
  await sortearVolta(final);
  await correrVolta(final, {});
  const repetir = await homologar(final);
  expect(repetir.statusCode, repetir.body).toBe(200);
  const mata: string = repetir.json().proxima_volta_id;
  const previa = await consultar(mata, 5);
  expect(previa).toMatchObject({ fase: "MATA_MATA", numero_volta: 3 });
  expect(previa.divisao?.map(({ valor_centavos }) => valor_centavos)).toEqual([3, 2]);

  // Uma mudança feita por fora da assinatura não vira acordo.
  await local.db.update(inscricoes).set({ eliminado: 1 }).where(eq(inscricoes.id, dois));
  expect((await assinar(mata, acordo(previa.versao, 50_000))).json()).toEqual({ erro: "As inscrições finalistas divergem da decisão homologada por PIN." });
  await local.db.update(inscricoes).set({ eliminado: 0 }).where(eq(inscricoes.id, dois));

  await sortearVolta(mata);
  await correrVolta(mata, positivas([um]));
  const decidida = await get(caminho(mata), "DIRETOR_CAMPEIRO");
  expect([decidida.statusCode, decidida.json()]).toEqual([409, { erro: "Esta rodada já definiu o vencedor. Homologue o resultado." }]);
  expect(await local.db.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, mata))).toHaveLength(2);

  const [modalidade] = await local.db.select().from(modalidades).where(eq(modalidades.id, INDIVIDUAL));
  await local.db.update(modalidades).set({ config_regras_json: JSON.stringify({ ...JSON.parse(modalidade!.config_regras_json), permite_acordo_racha: false }) }).where(eq(modalidades.id, INDIVIDUAL));
  expect((await get(caminho(mata), "DIRETOR_CAMPEIRO")).json()).toEqual({ erro: "O regulamento desta modalidade não permite acordo de racha." });
  expect(await local.db.select().from(premiacoes_homologadas)).toHaveLength(0);
}, 45_000);
