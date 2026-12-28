import { readFile } from "node:fs/promises";
import { and, asc, eq, getTableName, gt } from "drizzle-orm";
import { computadorParqueSchema, escreverAncora, recusaHistoricoSchema, TERMO_INSCRICAO } from "@gestao-campeira/contracts";
import { audit_logs, competidores, competidores_vinculos_hub, hub_authorities, hub_cargas, hub_eventos, hub_substituicoes, inscricoes, julgamentos, local_event_store, mutation_receipts, openDatabase, ordem_chamada, rodeios, transacoes_financeiras } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { TABELAS_DA_CARGA } from "../src/sync/contrato.js";
import { lembrarTroca } from "../src/sync/troca-registro.js";
import { prepararBancos } from "./apoio-bancos.js";
import { avisarPagamento, CANCHA, comprar, DUELO, INDIVIDUAL, iniciarOperacao, prepararFinais, RODEIO, SLUG, TENANT } from "./apoio-operacao.js";
import type { Compra, Operacao } from "./apoio-operacao.js";
import { assinarTroca, comNuvemAtualizada, copiarBanco, ligarComputador, MOTIVO, painel, trocar, verComputador } from "./apoio-troca.js";
import type { Computador } from "./apoio-troca.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
const abertos: Computador[] = [];
beforeAll(async () => { modelo = await prepararBancos("camp-troca", { "cloud.db": "demonstracao", "hub.db": "vazio", "novo.db": "vazio", "terceiro.db": "vazio" }); }, 40_000);
afterEach(async () => { while (abertos.length) await abertos.pop()?.encerrar(); await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());
type Preparar = NonNullable<Parameters<typeof iniciarOperacao>[1]>;
const iniciar = async (preparar?: Preparar) => (operacao = await iniciarOperacao(modelo, preparar));

const MARIA = { cpf: "52998224725", nome: "Maria Aparecida Rolim", data_nascimento: "1990-05-10", genero: "F" }, JOSE = { cpf: "11144477735", nome: "José Antônio Prestes", data_nascimento: "1985-02-01", genero: "M" };
const ANA = { cpf: "39053344705", nome: "Ana Luiza Fagundes" };
const TROCADO = "Este computador foi trocado por outro pela direção do rodeio. Desligue-o e use o computador novo.";
/** Liga outro computador e o desliga no fim do teste. */
async function ligar(...partes: Parameters<typeof ligarComputador>): Promise<Computador> {
  const computador = await ligarComputador(...partes);
  abertos.push(computador);
  return computador;
}
const turbo = `rodeios/${RODEIO}/inscricoes/turbo`;
const inscreverAna = (caixa: string) => ({ client_mutation_id: v7(), device_id: "balcao", sessao_caixa_id: caixa, modalidade_id: INDIVIDUAL, membros: [ANA], metodo: "DINHEIRO" });

it("refaz o banco em outro computador, igual ao que se perdeu, e a operação segue de lá", async () => {
  let compra: Compra | undefined;
  const op = await iniciar(async (db, cloud) => { await prepararFinais(db, 3); compra = await comprar(cloud, db, JOSE); });
  if (!compra) throw new Error("Compra ausente.");
  const { cloud, nuvem, local, post, receber, abrirCaixa, sortear, chamarPrimeira, ordem, integrantes, homologar, sincronizar, enviar, pendentes } = op;
  const caixa = await abrirCaixa();
  // Pré-fila feita com o rodeio em andamento e pagamento online que chegou tarde: os dois entram pela nuvem, fora dos eventos.
  const preFila = await cloud.inject({ method: "POST", url: `/api/v1/publico/rodeios/${SLUG}/pre-fila`, payload: { client_mutation_id: v7(), termo_aceite_versao: TERMO_INSCRICAO.versao, modalidade_id: INDIVIDUAL, membros: [MARIA] } });
  expect(preFila.statusCode, preFila.body).toBe(201);
  expect(await avisarPagamento(cloud, compra.transacao_id, compra.valor, "PAGO")).toBe("AGUARDANDO_HUB");
  await receber();
  const resgate = await post(turbo, "SECRETARIA", { client_mutation_id: v7(), codigo_curto: preFila.json().codigo_curto, sessao_caixa_id: caixa, device_id: "balcao", metodo: "PIX" });
  expect(resgate.statusCode, resgate.body).toBe(201);
  const inclusao = await post(`rodeios/${RODEIO}/inscricoes/${compra.inscricao_id}/decisao-online`, "SECRETARIA", { client_mutation_id: v7(), device_id: "balcao", transacao_id: compra.transacao_id, acao: "INCLUIR" });
  expect(inclusao.statusCode, inclusao.body).toBe(201);
  // Ana já era conhecida da nuvem, mas o Hub não sabia: a mesma pessoa tem um identificador em cada lado.
  await nuvem.db.insert(competidores).values({ id: v7(), cpf: ANA.cpf, nome: ANA.nome, created_at: "2026-12-01T12:00:00.000Z", updated_at: "2026-12-01T12:00:00.000Z" });
  const pedidoAna = inscreverAna(caixa), ana = await post(turbo, "SECRETARIA", pedidoAna);
  expect(ana.statusCode, ana.body).toBe(201);
  expect(ana.json().codigo_formacao).toBe("SEC-0002");

  const volta = await sortear(INDIVIDUAL), fila = (await ordem(volta)).map(({ inscricao_id }) => inscricao_id);
  expect(fila).toHaveLength(6);
  await chamarPrimeira();
  const armada = async (inscricao_id: string, resultado_binario: "POSITIVA" | "NEGATIVA", voltaId = volta) => ({ client_mutation_id: v7(), volta_id: voltaId, inscricao_id, competidor_id: (await integrantes(inscricao_id))[0]?.competidor_id, numero_tentativa: 1, resultado_binario, device_id: "tablet", occurred_at: new Date().toISOString() });
  const [primeira = "", segunda = "", ...demais] = fila, rotaJulgar = `canchas/${CANCHA}/julgamentos`;
  const lancada = await armada(primeira, "POSITIVA"), resposta = await post(rotaJulgar, "JUIZ", lancada);
  expect(resposta.statusCode, resposta.body).toBe(201);
  const errada = await armada(segunda, "NEGATIVA"), cancelamento = { client_mutation_id: v7(), ocorrido_no_dispositivo_em: new Date(Date.parse(errada.occurred_at) + 1000).toISOString() };
  const par = { julgamento: errada, cancelamento }, desfeita = await post(`canchas/${CANCHA}/julgamentos-desfeitos-offline`, "JUIZ", par);
  expect(desfeita.json()).toMatchObject({ desfeito: true });
  for (const [indice, id] of [segunda, ...demais].entries()) expect((await post(rotaJulgar, "JUIZ", await armada(id, indice % 2 ? "NEGATIVA" : "POSITIVA"))).statusCode).toBe(201);
  const assinada = await homologar(volta);
  expect(assinada.statusCode, assinada.body).toBe(200);
  await sincronizar();
  expect(await nuvem.db.select().from(competidores_vinculos_hub)).toHaveLength(1);
  const antes = await copiarBanco(local);

  // Isto o computador antigo gravou e nunca enviou.
  const perdida = await post(turbo, "SECRETARIA", { ...inscreverAna(caixa), modalidade_id: DUELO, membros: [{ cpf: "12345678909", nome: "Pedro Nunes" }] });
  expect(perdida.statusCode, perdida.body).toBe(201);
  expect(perdida.json().codigo_formacao).toBe("SEC-0003");
  const NOVO = v7(), ultima_seq = await assinarTroca(op, NOVO);
  expect(ultima_seq).toBe(antes.local_event_store?.length);
  const novo = await ligar(op, "novo.db", NOVO), pedido = v7(), pronto = await novo.recuperar(pedido);
  expect(pronto.statusCode, pronto.body).toBe(200);
  expect(pronto.json()).toEqual({ rodeio_id: RODEIO, tenant_id: TENANT, eventos: ultima_seq, ultima_seq });
  expect((await novo.recuperar(pedido)).json()).toEqual(pronto.json());

  const depois = await copiarBanco(novo.banco), [troca] = await novo.banco.db.select().from(hub_substituicoes), [assinatura] = await novo.banco.db.select().from(audit_logs).where(eq(audit_logs.acao, "TROCAR_HUB"));
  expect(troca).toMatchObject({ device_novo: NOVO, device_anterior: op.ligacao.hubDeviceId, rodeio_id: RODEIO, ultima_seq, piso_codigo: 1000, audit_log_id: assinatura?.id });
  expect(assinatura).toMatchObject({ motivo: MOTIVO, registro_id: RODEIO, pin_verificado: 0 });
  expect(depois.audit_logs?.filter((linha) => !linha.includes('"TROCAR_HUB"'))).toEqual(antes.audit_logs);
  expect({ ...depois, audit_logs: [], hub_substituicoes: [] }).toEqual({ ...antes, audit_logs: [], hub_substituicoes: [] });
  expect((await novo.banco.client.execute("PRAGMA foreign_key_check")).rows).toEqual([]);

  // O tablet que não soube da resposta repete a armada e o cancelamento: recebe o mesmo que o antigo respondeu, sem lançar de novo.
  const quantas = await novo.banco.db.$count(julgamentos);
  const repetida = await novo.post(rotaJulgar, "JUIZ", lancada);
  expect([repetida.statusCode, repetida.json()]).toEqual([201, resposta.json()]);
  const parRepetido = await novo.post(`canchas/${CANCHA}/julgamentos-desfeitos-offline`, "JUIZ", par);
  expect([parRepetido.statusCode, parRepetido.json()]).toEqual([201, desfeita.json()]);
  expect(await novo.banco.db.$count(julgamentos)).toBe(quantas);
  // As outras telas ficam sabendo que o pedido já valeu.
  const balcaoRepetido = await novo.post(turbo, "SECRETARIA", pedidoAna);
  expect([balcaoRepetido.statusCode, balcaoRepetido.json()]).toEqual([409, { erro: "Este pedido já estava gravado quando o computador do parque foi trocado. Atualize a tela para ver o resultado." }]);

  // Os números de SEC- que o antigo pode ter impresso sem enviar nunca se repetem.
  const pedro = await novo.post(turbo, "SECRETARIA", { ...inscreverAna(caixa), modalidade_id: DUELO, membros: [{ cpf: "12345678909", nome: "Pedro Nunes" }] });
  expect(pedro.statusCode, pedro.body).toBe(201);
  expect(pedro.json().codigo_formacao).toBe("SEC-1001");
  const proximas = await novo.banco.db.select().from(ordem_chamada).where(gt(ordem_chamada.posicao, 0));
  expect(proximas.length).toBeGreaterThanOrEqual(6);
  expect(await novo.sincronizar()).toContain("INSCRICAO_PRESENCIAL_CRIADA");
  const daNuvem = await nuvem.db.select({ codigo: inscricoes.codigo_formacao }).from(inscricoes).where(and(eq(inscricoes.rodeio_id, RODEIO), eq(inscricoes.codigo_formacao, "SEC-1001")));
  expect(daNuvem).toHaveLength(1);
  // O que a nuvem recebeu depois da troca também chega ao novo.
  expect(await avisarPagamento(cloud, compra.transacao_id, compra.valor, "ESTORNADO")).toBe("AGUARDANDO_HUB");
  await novo.receber();
  expect(await novo.banco.db.select({ status: transacoes_financeiras.status }).from(transacoes_financeiras).where(eq(transacoes_financeiras.id, compra.transacao_id))).toEqual([{ status: "ESTORNADO" }]);

  // O antigo não envia mais nada, nem o que ficou para trás.
  const recusado = await enviar(await pendentes());
  expect([recusado.statusCode, recusado.json()]).toMatchObject([409, { codigo: "HUB_SUBSTITUIDO", erro: TROCADO, troca: { device_novo: NOVO } }]);
  await expect(receber()).rejects.toThrow("A direção trocou este computador por outro. Ele não recebe nem envia mais nada.");
}, 60_000);

/** Operação curta: caixa aberto e uma inscrição no balcão, já na nuvem. */
async function operar(op: Operacao) {
  const caixa = await op.abrirCaixa(), pedido = inscreverAna(caixa), ana = await op.post(turbo, "SECRETARIA", pedido);
  expect(ana.statusCode, ana.body).toBe(201);
  await op.sincronizar();
  return { caixa, ana: ana.json() };
}
const pedro = (caixa: string, n = 0) => ({ ...inscreverAna(caixa), membros: [{ cpf: ["12345678909", "98765432100"][n], nome: ["Pedro Nunes", "Paulo Nunes"][n] }] });

it("só troca com quem dirige, no número que a pessoa viu, e nunca para um computador já usado", async () => {
  const op = await iniciar();
  const { ligacao, cloud, nuvem, post, sincronizar } = op, { caixa } = await operar(op);
  for (const papel of ["SECRETARIA", "JUIZ_CHEFE", "NARRADOR"] as const) {
    expect((await painel(op, papel)).statusCode, papel).toBe(403);
    expect((await trocar(op, { device_novo: v7(), ultima_seq: 2 }, papel)).statusCode, papel).toBe(403);
  }
  const antes = await verComputador(op);
  expect(antes).toEqual({ atual: { device_id: ligacao.hubDeviceId, nome: null, assumiu_em: expect.any(String), ultima_seq: 2, ultimo_registro_em: expect.any(String) }, impedimento: null, outros_rodeios: [], trocas: [], reservas: [], instalacao: false });

  const NOVO = v7(), novo = await ligar(op, "novo.db", NOVO);
  expect([(await novo.recuperar()).statusCode, (await novo.recuperar()).json()]).toEqual([409, { erro: "A direção ainda não passou este rodeio para este computador. Faça a troca no painel e confira a identificação." }]);
  for (const errado of [{ device_novo: "notebook-2" }, { motivo: "quebrou" }, { ultima_seq: -1 }]) expect((await trocar(op, { device_novo: NOVO, ultima_seq: 2, ...errado })).statusCode, JSON.stringify(errado)).toBe(422);
  expect((await trocar(op, { device_novo: ligacao.hubDeviceId, ultima_seq: 2 })).json()).toEqual({ erro: "Esta identificação já foi usada por outro computador. Gere uma nova para o computador que vai entrar." });
  // O antigo ainda está vivo e mandou mais um registro enquanto a pessoa lia a tela.
  expect((await post(turbo, "SECRETARIA", pedro(caixa))).statusCode).toBe(201);
  await sincronizar();
  expect((await trocar(op, { device_novo: NOVO, ultima_seq: 2 })).json()).toEqual({ erro: "Chegaram registros novos do computador atual enquanto você conferia. Ele ainda está funcionando: confira de novo antes de trocar." });
  expect(await verComputador(op)).toMatchObject({ atual: { device_id: ligacao.hubDeviceId, ultima_seq: 3 }, trocas: [] });
  expect(await nuvem.db.$count(hub_substituicoes)).toBe(0);

  const client_mutation_id = v7(), troca = await trocar(op, { client_mutation_id, device_novo: NOVO, ultima_seq: 3 });
  expect(troca.statusCode, troca.body).toBe(200);
  expect(computadorParqueSchema.parse(troca.json())).toMatchObject({ atual: { device_id: NOVO, ultima_seq: 3 }, trocas: [{ device_anterior: ligacao.hubDeviceId, device_novo: NOVO, ultima_seq: 3, motivo: MOTIVO, por: expect.any(String) }] });
  expect((await trocar(op, { client_mutation_id, device_novo: NOVO, ultima_seq: 3 })).json()).toEqual(troca.json());
  expect((await trocar(op, { client_mutation_id, device_novo: v7(), ultima_seq: 3 })).statusCode).toBe(409);
  expect((await trocar(op, { device_novo: ligacao.hubDeviceId, ultima_seq: 3 })).statusCode).toBe(409);
  expect(await nuvem.db.select({ acao: audit_logs.acao, motivo: audit_logs.motivo }).from(audit_logs).where(eq(audit_logs.acao, "TROCAR_HUB"))).toEqual([{ acao: "TROCAR_HUB", motivo: MOTIVO }]);

  // O antigo com o banco apagado, ou quem não tem a credencial, não leva nada; carregar do zero o rodeio que já correu também é recusado.
  const antigo = await ligar(op, "terceiro.db", ligacao.hubDeviceId);
  expect([(await antigo.recuperar()).statusCode, (await antigo.recuperar()).json()]).toEqual([409, { erro: TROCADO }]);
  expect((await novo.api.inject({ method: "POST", url: `/api/v1/sync/recuperar/${RODEIO}`, headers: { authorization: "Bearer outra-credencial-qualquer" }, payload: { client_mutation_id: v7() } })).statusCode).toBe(401);
  for (const caminho of [`sync/recuperacao/${RODEIO}`, `sync/recuperacao/${RODEIO}/eventos?desde=0`]) {
    expect((await cloud.inject({ method: "GET", url: `/api/v1/${caminho}`, headers: { "x-hub-device-id": NOVO } })).statusCode, caminho).toBe(401);
    expect((await cloud.inject({ method: "GET", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${ligacao.hubSyncToken}`, "x-hub-device-id": v7() } })).statusCode, caminho).toBe(403);
  }
  const doZero = await op.carregarNoHub(RODEIO, novo.api);
  expect(doZero.statusCode).toBe(409);
  expect(doZero.json().erro).toContain("ecuper");
  expect(await novo.banco.db.$count(rodeios)).toBe(0);
  expect((await novo.recuperar()).statusCode).toBe(200);
}, 60_000);

it("não toca em banco que já tem rodeio e não grava nada pela metade quando a cópia ou a conexão falha", async () => {
  const op = await iniciar();
  const { nuvem, local } = op;
  await operar(op);
  const NOVO = v7();
  await assinarTroca(op, NOVO);
  // Notebook novo com a cópia antiga do banco: recuperar por cima misturaria duas histórias.
  const usado = await ligar(op, "hub.db", NOVO), comoEstava = await copiarBanco(local);
  expect((await usado.recuperar()).json()).toEqual({ erro: "Este computador já tem um rodeio gravado. A recuperação só entra em um banco novo e vazio." });
  expect(await copiarBanco(local)).toEqual(comoEstava);

  const semInternet = await ligar(op, "novo.db", NOVO, { cloudApiUrl: "http://127.0.0.1:9" });
  expect([(await semInternet.recuperar()).statusCode, (await semInternet.recuperar()).json()]).toEqual([503, { erro: "Não foi possível acessar a nuvem para recuperar o rodeio." }]);
  const novo = await ligar(op, "novo.db", NOVO), vazio = await copiarBanco(novo.banco);
  // Um registro guardado que não bate com os outros: melhor parar do que montar um banco diferente do que se perdeu.
  await nuvem.client.execute("DROP TRIGGER trg_hub_evento_imutavel");
  const [guardado] = await nuvem.db.select().from(hub_eventos).where(eq(hub_eventos.hub_seq, 2));
  if (!guardado) throw new Error("Evento ausente.");
  const mudar = (evento_json: string) => nuvem.db.update(hub_eventos).set({ evento_json }).where(eq(hub_eventos.client_mutation_id, guardado.client_mutation_id));
  await mudar(guardado.evento_json.replace("SEC-0001", "SEC-0007"));
  const recusa = await novo.recuperar();
  expect(recusa.statusCode).toBe(409);
  expect(recusa.json().erro).toMatch(/^O registro 2 não pôde ser refeito: .+ Nada foi gravado neste computador\.$/);
  expect(await copiarBanco(novo.banco)).toEqual(vazio);
  await mudar(guardado.evento_json);
  const pronto = await novo.recuperar();
  expect(pronto.statusCode, pronto.body).toBe(200);
  const refeito = await copiarBanco(novo.banco);
  expect({ inscricoes: refeito.inscricoes, eventos: refeito.local_event_store }).toEqual({ inscricoes: comoEstava.inscricoes, eventos: comoEstava.local_event_store });
}, 60_000);

it("aguenta perder também o computador novo: outra troca, outra identificação e códigos que nunca se repetem", async () => {
  const op = await iniciar();
  const { nuvem, retrato } = op, { caixa } = await operar(op);
  const NOVO = v7(), TERCEIRO = v7();
  await assinarTroca(op, NOVO);
  const novo = await ligar(op, "novo.db", NOVO);
  expect((await novo.recuperar()).statusCode).toBe(200);
  const segunda = await novo.post(turbo, "SECRETARIA", pedro(caixa));
  expect(segunda.json().codigo_formacao).toBe("SEC-1001");
  await novo.sincronizar();
  const antes = await copiarBanco(novo.banco);

  // Banco apagado de novo, com a mesma identificação: ela já enviou registros, então não serve mais.
  const mesmo = await ligar(op, "terceiro.db", NOVO);
  expect((await mesmo.recuperar()).json()).toEqual({ erro: "Este computador já assumiu o rodeio e enviou registros. Se o banco dele se perdeu, faça outra troca no painel, com uma identificação nova." });
  await assinarTroca(op, TERCEIRO);
  const terceiro = await ligar(op, "terceiro.db", TERCEIRO), pronto = await terceiro.recuperar();
  expect(pronto.statusCode, pronto.body).toBe(200);
  const depois = await copiarBanco(terceiro.banco);
  expect({ ...depois, audit_logs: [], hub_substituicoes: [] }).toEqual({ ...antes, audit_logs: [], hub_substituicoes: [] });
  expect(depois.audit_logs).toHaveLength((antes.audit_logs?.length ?? 0) + 1);
  expect((await terceiro.banco.db.select().from(hub_substituicoes).orderBy(asc(hub_substituicoes.criado_em))).map(({ device_anterior, device_novo, piso_codigo }) => [device_anterior, device_novo, piso_codigo]))
    .toEqual([[op.ligacao.hubDeviceId, NOVO, 1000], [NOVO, TERCEIRO, 2000]]);
  const terceira = await terceiro.post(turbo, "SECRETARIA", pedro(caixa, 1));
  expect(terceira.json().codigo_formacao, terceira.body).toBe("SEC-2001");
  await terceiro.sincronizar();
  const { inscricoes: noParque, pagamentos } = await retrato(terceiro.banco), espelho = await retrato(nuvem);
  expect({ inscricoes: espelho.inscricoes, pagamentos: espelho.pagamentos }).toEqual({ inscricoes: noParque, pagamentos });
  expect((await verComputador(op)).trocas.map(({ device_novo }) => device_novo)).toEqual([NOVO, TERCEIRO]);
}, 60_000);

it("troca antes de o primeiro registro chegar: o novo começa da mesma carga", async () => {
  const op = await iniciar(), NOVO = v7();
  expect(await op.nuvem.db.$count(hub_cargas)).toBe(1);
  expect(await assinarTroca(op, NOVO)).toBe(0);
  const novo = await ligar(op, "novo.db", NOVO), pronto = await novo.recuperar();
  expect(pronto.json(), pronto.body).toEqual({ rodeio_id: RODEIO, tenant_id: TENANT, eventos: 0, ultima_seq: 0 });
  const caixa = await novo.post("financeiro/caixa/abrir", "SECRETARIA", { client_mutation_id: v7(), rodeio_id: RODEIO, device_id: "balcao", saldo_inicial_centavos: 0 });
  expect(caixa.statusCode, caixa.body).toBe(201);
  expect(await novo.sincronizar()).toHaveLength(1);
  expect(await novo.banco.db.select({ seq: local_event_store.seq }).from(local_event_store)).toEqual([{ seq: 1 }]);
}, 60_000);

const esquemaSchema = z.object({ tables: z.record(z.string(), z.object({ columns: z.record(z.string(), z.unknown()) })) });
const linhaSchema = z.record(z.string(), z.unknown()), cargaSchema = z.record(z.string(), z.unknown());
/** A carga como a primeira versão que a guardou (migração 0009) teria escrito: sem as tabelas e as colunas que vieram depois. Migração nova entra aqui sozinha. */
async function comoNaPrimeiraVersao(snapshot_json: string): Promise<{ antiga: string; retiradas: string[] }> {
  const { tables } = esquemaSchema.parse(JSON.parse(await readFile(new URL("../../../packages/db/drizzle/meta/0009_snapshot.json", import.meta.url), "utf8")));
  const carga = cargaSchema.parse(JSON.parse(snapshot_json)), retiradas: string[] = [];
  for (const [lista, tabela] of Object.entries(TABELAS_DA_CARGA)) {
    const nome = getTableName(tabela), colunas = tables[nome]?.columns, conteudo = carga[lista];
    if (!colunas) { delete carga[lista]; retiradas.push(nome); continue; }
    const cortar = (linha: unknown) => Object.fromEntries(Object.entries(linhaSchema.parse(linha)).filter(([coluna]) => {
      if (!colunas[coluna]) retiradas.push(`${nome}.${coluna}`);
      return colunas[coluna];
    }));
    if (conteudo) carga[lista] = Array.isArray(conteudo) ? conteudo.map(cortar) : cortar(conteudo);
  }
  return { antiga: JSON.stringify(carga), retiradas: [...new Set(retiradas)].sort() };
}
const guardada = async ({ nuvem }: Operacao) => {
  const [carga] = await nuvem.db.select().from(hub_cargas);
  if (!carga) throw new Error("Carga ausente.");
  return carga.snapshot_json;
};

it("refaz o rodeio com a carga guardada por uma versão anterior do sistema, sem mexer nela", async () => {
  const op = await iniciar(async (db, cloud) => { await prepararFinais(db, 2); await comprar(cloud, db, JOSE); });
  // O sistema da nuvem foi atualizado com o rodeio em andamento: a carga é de antes, e tudo o que veio depois é de agora.
  const { antiga, retiradas } = await comoNaPrimeiraVersao(await guardada(op));
  expect(retiradas).toEqual(expect.arrayContaining(["lacadores_entidade", "modalidades.lotes_json", "rodeios.cartao_parcelas_max", "rodeios.pix_dividido", "rodeios.pix_parcelas_max", "transacoes_financeiras.disponivel_em", "transacoes_financeiras.parcela_numero", "transacoes_financeiras.parcela_total"]));
  await op.nuvem.db.update(hub_cargas).set({ snapshot_json: antiga });
  await operar(op);
  const antes = await copiarBanco(op.local), NOVO = v7();
  expect(await assinarTroca(op, NOVO)).toBe(2);
  const novo = await ligar(op, "novo.db", NOVO), pronto = await novo.recuperar();
  expect(pronto.statusCode, pronto.body).toBe(200);
  const depois = await copiarBanco(novo.banco);
  expect({ ...depois, audit_logs: [], hub_substituicoes: [] }).toEqual({ ...antes, audit_logs: [], hub_substituicoes: [] });
  expect(await guardada(op)).toBe(antiga);
}, 60_000);

it("reserva em versão anterior à da nuvem: nada é gravado, a mensagem manda atualizar, e depois ele refaz o rodeio", async () => {
  const op = await iniciar(), NOVO = v7();
  await assinarTroca(op, NOVO);
  const cedo = await comNuvemAtualizada(op, async (cloudApiUrl) => (await ligar(op, "novo.db", NOVO, { cloudApiUrl })).recuperar());
  expect([cedo.statusCode, cedo.json().erro]).toEqual([502, expect.stringContaining("sudo campeira atualizar")]);
  const atualizado = await ligar(op, "novo.db", NOVO);
  expect(await atualizado.banco.db.$count(inscricoes)).toBe(0);
  expect((await atualizado.recuperar()).statusCode).toBe(200);
}, 60_000);

it("não assina a troca quando a carga guardada não pode ser lida: o computador antigo continua valendo", async () => {
  const op = await iniciar(), inteira = cargaSchema.parse(JSON.parse(await guardada(op)));
  const erro = "A nuvem guardou a cópia deste rodeio, mas não consegue lê-la. Não troque de computador: recupere o banco do antigo e procure o suporte.";
  const [primeira, ...outras] = z.array(linhaSchema).parse(inteira.modalidades), { nome: _nome, ...semNome } = primeira ?? {}, { lotes_json: _lotes, ...semLotes } = primeira ?? {};
  // Coluna que falta só em parte das linhas não é versão antiga: é cópia estragada, e completar seria inventar.
  for (const [caso, estragada] of Object.entries({ cortada: JSON.stringify(inteira).slice(0, -40), "sem um nome": JSON.stringify({ ...inteira, modalidades: [semNome, ...outras] }), "sem uma coluna em uma linha": JSON.stringify({ ...inteira, modalidades: [semLotes, ...outras] }), "de outra versão": JSON.stringify({ ...inteira, versao: 2 }) })) {
    await op.nuvem.db.update(hub_cargas).set({ snapshot_json: estragada });
    expect(await verComputador(op), caso).toMatchObject({ impedimento: erro, atual: { device_id: op.ligacao.hubDeviceId } });
    const recusa = await trocar(op, { device_novo: v7(), ultima_seq: 0 });
    expect([recusa.statusCode, recusa.json()], caso).toEqual([409, { erro }]);
  }
  expect(await op.nuvem.db.$count(hub_substituicoes)).toBe(0);
  expect(await op.nuvem.db.select({ device_id: hub_authorities.device_id }).from(hub_authorities)).toEqual([{ device_id: op.ligacao.hubDeviceId }]);
  await op.nuvem.db.update(hub_cargas).set({ snapshot_json: JSON.stringify(inteira) });
  expect(await verComputador(op)).toMatchObject({ impedimento: null });
}, 60_000);

it("devolve à fila do tablet as armadas que o antigo confirmou e não chegaram à nuvem", async () => {
  const op = await iniciar((db) => prepararFinais(db, 3));
  const { local, post, sortear, chamarPrimeira, ordem, integrantes, sincronizar } = op, rota = `canchas/${CANCHA}/julgamentos`;
  const volta_id = await sortear(INDIVIDUAL);
  await chamarPrimeira();
  await sincronizar();
  const [primeira, segunda] = await ordem(volta_id);
  if (!primeira || !segunda) throw new Error("Ordem incompleta.");
  const armada = async (inscricao_id: string) => ({ client_mutation_id: v7(), volta_id, inscricao_id, competidor_id: (await integrantes(inscricao_id))[0]?.competidor_id, numero_tentativa: 1, resultado_binario: "POSITIVA", device_id: "tablet", occurred_at: new Date().toISOString() });
  const perdida = await armada(primeira.inscricao_id), seguinte = await armada(segunda.inscricao_id);
  expect((await post(rota, "JUIZ", perdida)).statusCode).toBe(201);
  const [confirmado] = await local.db.select({ seq: local_event_store.seq, id: local_event_store.client_mutation_id }).from(local_event_store).where(eq(local_event_store.client_mutation_id, perdida.client_mutation_id));
  if (!confirmado) throw new Error("Evento ausente.");

  const NOVO = v7();
  await assinarTroca(op, NOVO);
  const novo = await ligar(op, "novo.db", NOVO);
  expect((await novo.recuperar()).statusCode).toBe(200);
  // O tablet diz até onde o Hub tinha confirmado. O novo não conhece aquele registro, e o tablet descobre que precisa conferir a própria fila.
  const divergente = await novo.post(`${rota}?ancora=${escreverAncora({ seq: confirmado.seq, client_mutation_id: confirmado.id })}`, "JUIZ", seguinte);
  expect(divergente.statusCode, divergente.body).toBe(409);
  expect(recusaHistoricoSchema.parse(divergente.json()).codigo).toBe("HISTORICO_DIVERGENTE");
  expect((await novo.get(`canchas/${CANCHA}/armadas/situacao?ids=${perdida.client_mutation_id}`, "JUIZ")).json()).toEqual({ armadas: [{ client_mutation_id: perdida.client_mutation_id, situacao: "DESCONHECIDA", resultado_ativo: null }] });
  for (const lancamento of [perdida, seguinte]) { const aceita = await novo.post(rota, "JUIZ", lancamento); expect(aceita.statusCode, aceita.body).toBe(201); }
  expect((await novo.sincronizar()).filter((tipo) => tipo === "JULGAMENTO_REGISTRADO").length).toBeGreaterThan(0);
  expect(await op.nuvem.db.$count(julgamentos, eq(julgamentos.volta_id, volta_id))).toBe(2);
}, 60_000);

it("no computador que saiu, para tudo menos o que ajuda a salvar o que não foi enviado", async () => {
  const op = await iniciar((db) => prepararFinais(db, 2));
  const { local, nuvem, hub, get, post, ligacao } = op;
  await operar(op);
  await assinarTroca(op, v7());
  const [troca] = await nuvem.db.select().from(hub_substituicoes);
  if (!troca) throw new Error("Troca ausente.");
  // Sem internet ele não tem como saber; é por isso que a instrução é desligá-lo.
  expect((await get(`canchas/${CANCHA}/estado-narrador`, "NARRADOR")).statusCode).toBe(200);
  await lembrarTroca(local.db, troca);
  await lembrarTroca(local.db, troca);
  expect(await local.db.$count(hub_substituicoes)).toBe(1);
  const total = await local.db.$count(local_event_store);
  for (const resposta of [await get(`canchas/${CANCHA}/estado-narrador`, "NARRADOR"), await post(turbo, "SECRETARIA", pedro(v7())), await hub.inject({ method: "GET", url: `/api/v1/telao/${RODEIO}/${CANCHA}` })]) {
    expect([resposta.statusCode, resposta.json()]).toEqual([503, { codigo: "HUB_SUBSTITUIDO", erro: TROCADO }]);
  }
  expect(await local.db.$count(local_event_store)).toBe(total);
  expect((await hub.inject({ method: "POST", url: "/api/v1/auth/login-pin", payload: { rodeio_id: RODEIO, pin: "222222" } })).statusCode).toBe(200);
  expect((await get(`canchas/${CANCHA}/contingencia/export?formato=csv`, "DIRETOR_CAMPEIRO")).statusCode).toBe(200);
  expect((await get(`rodeios/${RODEIO}/auditoria`, "PATRAO")).statusCode).toBe(200);
  // Reiniciado e sem nuvem, continua sabendo.
  const reiniciado = await ligar(op, "hub.db", ligacao.hubDeviceId, { cloudApiUrl: undefined, hubSyncToken: undefined });
  expect((await reiniciado.get(`canchas/${CANCHA}/estado-narrador`, "NARRADOR")).statusCode).toBe(503);
}, 60_000);

it("guarda as cópias enquanto o parque ainda tem o que fazer e apaga quando não tem mais", async () => {
  const op = await iniciar();
  const { nuvem, get, post, sincronizar } = op, { caixa } = await operar(op);
  const copias = async () => [await nuvem.db.$count(hub_cargas), await nuvem.db.$count(hub_eventos)];
  const previa = await get(`rodeios/${RODEIO}/encerrar-operacao`, "PATRAO");
  const encerramento = await post(`rodeios/${RODEIO}/encerrar-operacao`, "PATRAO", { client_mutation_id: v7(), device_id: "direcao", motivo: "Rodeio terminou no domingo", versao_previa: previa.json().versao });
  expect(encerramento.statusCode, encerramento.body).toBe(200);
  await sincronizar();
  // Falta fechar o caixa: se o computador se perder agora, outro ainda precisa assumir.
  expect(await copias()).toEqual([1, 3]);
  expect(await verComputador(op)).toMatchObject({ impedimento: null, atual: { ultima_seq: 3 } });
  const fechamento = await post(`financeiro/caixa/${caixa}/fechar`, "SECRETARIA", { client_mutation_id: v7(), device_id: "balcao", saldo_declarado_centavos: 12000 });
  expect(fechamento.statusCode, fechamento.body).toBe(200);
  await sincronizar();
  expect(await copias()).toEqual([0, 0]);
  const erro = "O rodeio terminou, o caixa foi fechado e os prêmios foram pagos. Não resta nada para um computador do parque fazer.";
  expect(await verComputador(op)).toMatchObject({ impedimento: erro, atual: { ultima_seq: 4 } });
  expect((await trocar(op, { device_novo: v7(), ultima_seq: 4 })).json()).toEqual({ erro });
}, 60_000);
