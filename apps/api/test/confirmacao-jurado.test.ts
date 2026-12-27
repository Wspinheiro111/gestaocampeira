import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq, inArray } from "drizzle-orm";
import { audit_logs, inscricoes, julgamentos, local_event_store, modalidades, openDatabase, ordem_chamada, rodeios, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterEach, expect, it } from "vitest";
import { confirmacaoJuradoSchema, escreverAncora, estadoJuradoSchema, recusaHistoricoSchema, situacaoArmadasSchema } from "@gestao-campeira/contracts";
import { criarApi } from "../src/app.js";

const rodeioId = "018f7f11-0000-7000-8000-000000000002", canchaId = "018f7f11-0000-7000-8000-000000000004";
const segredo = "chave-exclusiva-do-teste-http-com-mais-de-32-bytes";
const limpezas: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const limpar of limpezas.splice(0).reverse()) await limpar(); });

/** Hub real em arquivo descartável, com duas duplas de duas armadas e a primeira na brete. */
async function prepararHub() {
  const pasta = await mkdtemp(join(tmpdir(), "camp-confirmacao-")); limpezas.push(() => rm(pasta, { recursive: true, force: true }));
  const arquivo = join(pasta, "hub.db"), databaseUrl = pathToFileURL(arquivo).href;
  for (const tarefa of ["migrate", "seed"]) execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl } });
  const { client, db } = await openDatabase({ url: databaseUrl });
  const [modalidade] = await db.select().from(modalidades).where(eq(modalidades.nome, "Laço Dupla"));
  const contas = await db.select().from(usuarios);
  const conta = (papel: string) => { const achada = contas.find((u) => u.role === papel); if (!achada) throw new Error("Fixture ausente."); return achada; };
  if (!modalidade) throw new Error("Fixture ausente.");
  const candidatas = await db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidade.id)).orderBy(asc(inscricoes.id)).limit(2);
  await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(inArray(inscricoes.id, candidatas.map((i) => i.id)));
  await db.update(modalidades).set({ intervalo_minimo_descanso: 0, config_regras_json: JSON.stringify({ ...JSON.parse(modalidade.config_regras_json), armadas_por_volta: 2, armadas_por_integrante: [1, 1] }) }).where(eq(modalidades.id, modalidade.id));
  await db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, rodeioId));
  client.close();
  let api = await criarApi({ databaseUrl, jwtSecret: segredo, webOrigin: "http://localhost:3000", servico: "HUB" });
  limpezas.push(() => api.close());
  const assinar = (papel: string) => api.jwt.sign({ sub: conta(papel).id, tenant_id: modalidade.tenant_id, rodeio_id: rodeioId });
  const tokens = { juiz: assinar("JUIZ"), chefe: assinar("JUIZ_CHEFE"), diretor: assinar("DIRETOR_CAMPEIRO"), secretaria: assinar("SECRETARIA"), narrador: assinar("NARRADOR") };
  const post = (url: string, token: string, payload: object, remoteAddress = "127.0.0.1") => api.inject({ method: "POST", url: `/api/v1/${url}`, headers: { authorization: `Bearer ${token}` }, payload, remoteAddress });
  const get = (url: string, token: string) => api.inject({ method: "GET", url: `/api/v1/${url}`, headers: { authorization: `Bearer ${token}` } });
  const estado = async (ancora?: string) => { const r = await get(`canchas/${canchaId}/estado-jurado${ancora ? `?ancora=${ancora}` : ""}`, tokens.juiz); expect(r.statusCode, r.body).toBe(200); return estadoJuradoSchema.parse(r.json()); };
  const sorteio = await post(`modalidades/${modalidade.id}/voltas/gerar-ordem`, tokens.diretor, { client_mutation_id: v7(), cancha_id: canchaId, device_id: "teste" });
  expect(sorteio.statusCode, sorteio.body).toBe(201);
  expect((await post(`canchas/${canchaId}/chamar-proximo`, tokens.diretor, { client_mutation_id: v7(), device_id: "teste" })).statusCode).toBe(200);
  const armadaAtual = async (resultado = "POSITIVA") => {
    const retrato = await estado(), equipe = retrato.fila.find((item) => item.status === "NA_BRETE");
    if (!retrato.volta || !equipe?.ponteiro) throw new Error("Brete vazia.");
    return { client_mutation_id: v7(), volta_id: retrato.volta.id, inscricao_id: equipe.inscricao_id, competidor_id: equipe.ponteiro.competidor_id, numero_tentativa: equipe.ponteiro.numero_tentativa, resultado_binario: resultado, device_id: "tablet", occurred_at: new Date().toISOString() };
  };
  const abrir = async () => { const conexao = await openDatabase({ url: databaseUrl }); limpezas.push(async () => conexao.client.close()); return conexao; };
  return { arquivo, databaseUrl, modalidade, conta, tokens, post, get, estado, armadaAtual, abrir,
    copiar: async (destino: string) => { const conexao = await openDatabase({ url: databaseUrl }); await conexao.client.execute("PRAGMA wal_checkpoint(TRUNCATE)"); conexao.client.close(); await copyFile(arquivo, destino); },
    // O Hub volta a operar a partir da cópia, como numa troca de máquina com backup antigo.
    restaurar: async (copia: string) => { await api.close(); api = await criarApi({ databaseUrl: pathToFileURL(copia).href, jwtSecret: segredo, webOrigin: "http://localhost:3000", servico: "HUB" }); } };
}

it("devolve com a confirmação o retrato que já inclui a armada, e só quando o terminal pede", async () => {
  const hub = await prepararHub(), rota = `canchas/${canchaId}/julgamentos`;
  const inicial = await hub.estado();
  expect(inicial.ancora).toMatchObject({ seq: inicial.cursor_seq }); expect(inicial.ancora_conferida).toBeNull();
  if (!inicial.ancora) throw new Error("Âncora ausente.");
  const armada = await hub.armadaAtual();
  const resposta = await hub.post(`${rota}?confirmacao=retrato&ancora=${escreverAncora(inicial.ancora)}`, hub.tokens.juiz, armada);
  expect(resposta.statusCode, resposta.body).toBe(201);
  const { confirmacao: bruta, ...decisao } = resposta.json();
  expect(decisao).toEqual({ julgamento_id: expect.any(String), julgamento_ativo_id: decisao.julgamento_id, conflito: false, proxima_inscricao_id: null });
  const confirmacao = confirmacaoJuradoSchema.parse(bruta);
  expect(confirmacao.evento).toMatchObject({ client_mutation_id: armada.client_mutation_id });
  expect(confirmacao.ancora_conferida).toEqual({ ...inicial.ancora, reconhecida: true });
  expect(confirmacao.retrato?.ancora).toEqual(confirmacao.evento);
  expect(confirmacao.retrato?.fila[0]).toMatchObject({ armadas: [{ competidor_id: armada.competidor_id, resultado_binario: "POSITIVA" }], ponteiro: { ordem_membro: 2 } });

  // Clientes que não pedem continuam recebendo exatamente o contrato anterior.
  const segunda = await hub.armadaAtual("NEGATIVA");
  const simples = await hub.post(rota, hub.tokens.juiz, segunda);
  expect(simples.json()).not.toHaveProperty("confirmacao");
  const evento = await hub.post(`${rota}?confirmacao=evento`, hub.tokens.juiz, segunda);
  expect(confirmacaoJuradoSchema.parse(evento.json().confirmacao)).toMatchObject({ evento: { client_mutation_id: segunda.client_mutation_id }, retrato: null });

  // A repetição não grava de novo e descreve o Hub agora, não o instante do primeiro envio.
  const repetida = await hub.post(`${rota}?confirmacao=retrato`, hub.tokens.juiz, armada);
  expect(repetida.statusCode).toBe(201);
  expect(confirmacaoJuradoSchema.parse(repetida.json().confirmacao)).toMatchObject({ evento: confirmacao.evento, retrato: { fila: [{ status: "CONCLUIDO" }, { status: "NA_BRETE" }] } });
  const { db } = await hub.abrir();
  expect(await db.select().from(julgamentos)).toHaveLength(2);

  // Falha ao ler o retrato não desfaz nem esconde a confirmação.
  await db.update(modalidades).set({ config_regras_json: "{" }).where(eq(modalidades.id, hub.modalidade.id));
  const semRetrato = await hub.post(`${rota}?confirmacao=retrato`, hub.tokens.juiz, segunda);
  expect(semRetrato.statusCode).toBe(201);
  expect(confirmacaoJuradoSchema.parse(semRetrato.json().confirmacao)).toMatchObject({ evento: { client_mutation_id: segunda.client_mutation_id }, retrato: null });
  for (const consulta of ["confirmacao=tudo", "confirmacao=retrato&ancora=0.x", `ancora=1.${"g".repeat(36)}`]) expect((await hub.post(`${rota}?${consulta}`, hub.tokens.juiz, segunda)).statusCode).toBe(422);
}, 45_000);

it("inclui o retrato ao confirmar uma armada desfeita antes do envio", async () => {
  const hub = await prepararHub(), julgamento = await hub.armadaAtual();
  const cancelamento = { client_mutation_id: v7(), ocorrido_no_dispositivo_em: new Date(Date.parse(julgamento.occurred_at) + 1000).toISOString() };
  const resposta = await hub.post(`canchas/${canchaId}/julgamentos-desfeitos-offline?confirmacao=retrato`, hub.tokens.juiz, { julgamento, cancelamento });
  expect(resposta.statusCode, resposta.body).toBe(201);
  expect(resposta.json()).toMatchObject({ desfeito: true });
  expect(confirmacaoJuradoSchema.parse(resposta.json().confirmacao)).toMatchObject({ evento: { client_mutation_id: julgamento.client_mutation_id }, retrato: { fila: [{ status: "NA_BRETE", armadas: [], ponteiro: { competidor_id: julgamento.competidor_id, numero_tentativa: 1 } }, {}] } });
}, 45_000);

it("reconhece Hub restaurado de cópia antiga mesmo depois que a sequência alcança a anterior", async () => {
  const hub = await prepararHub(), copia = `${hub.arquivo}.copia`;
  const antes = await hub.estado();
  if (!antes.ancora) throw new Error("Âncora ausente.");
  // Movimento da secretaria não pertence à cancha, mas faz parte do mesmo histórico.
  const turno = await hub.post("financeiro/caixa/abrir", hub.tokens.secretaria, { client_mutation_id: v7(), rodeio_id: rodeioId, saldo_inicial_centavos: 0, device_id: "caixa" });
  expect(turno.statusCode, turno.body).toBe(201);
  expect((await hub.estado()).cursor_seq).toBeGreaterThan(antes.cursor_seq);
  await hub.copiar(copia);
  const perdida = await hub.armadaAtual();
  const confirmada = await hub.post(`canchas/${canchaId}/julgamentos?confirmacao=retrato`, hub.tokens.juiz, perdida);
  const { evento } = confirmacaoJuradoSchema.parse(confirmada.json().confirmacao);
  if (!evento) throw new Error("Evento ausente.");
  expect((await hub.estado(escreverAncora(evento))).ancora_conferida).toEqual({ ...evento, reconhecida: true });

  await hub.restaurar(copia);
  const restaurado = await hub.estado(escreverAncora(evento));
  expect(restaurado.ancora_conferida).toEqual({ ...evento, reconhecida: false });
  expect(restaurado.cursor_seq).toBeLessThan(evento.seq);
  // Quem já viu o histórico posterior não consegue lançar neste Hub sem decisão humana, nem pela operação composta.
  const nova = await hub.armadaAtual("NEGATIVA"), rota = `canchas/${canchaId}`, consulta = `?confirmacao=retrato&ancora=${escreverAncora(evento)}`;
  const barrada = await hub.post(`${rota}/julgamentos${consulta}`, hub.tokens.juiz, nova);
  expect(barrada.statusCode).toBe(409); expect(recusaHistoricoSchema.safeParse(barrada.json()).success).toBe(true);
  const par = await hub.post(`${rota}/julgamentos-desfeitos-offline${consulta}`, hub.tokens.juiz, { julgamento: nova, cancelamento: { client_mutation_id: v7(), ocorrido_no_dispositivo_em: nova.occurred_at } });
  expect(par.statusCode).toBe(409); expect(par.json().codigo).toBe("HISTORICO_DIVERGENTE");
  expect((await hub.estado()).cursor_seq).toBe(restaurado.cursor_seq);
  // Outra armada ocupa o mesmo número: só o cursor diria que está tudo em ordem.
  expect((await hub.post(`canchas/${canchaId}/julgamentos`, hub.tokens.juiz, nova)).statusCode).toBe(201);
  const alcancado = await hub.estado(escreverAncora(evento));
  expect(alcancado.cursor_seq).toBeGreaterThanOrEqual(evento.seq);
  expect(alcancado.ancora_conferida?.reconhecida).toBe(false);
  // A repetição de uma armada que este Hub já recebeu é respondida, mas avisa que o histórico não confere.
  const repetida = await hub.post(`${rota}/julgamentos${consulta}`, hub.tokens.juiz, nova);
  expect(repetida.statusCode).toBe(201); expect(repetida.json().confirmacao.ancora_conferida.reconhecida).toBe(false);
  // O que existia antes da cópia continua reconhecido.
  expect((await hub.estado(escreverAncora(antes.ancora))).ancora_conferida?.reconhecida).toBe(true);
}, 60_000);

it("registra com PIN e motivo a armada recusada que a comissão decide não aproveitar", async () => {
  const hub = await prepararHub(), { db } = await hub.abrir();
  const armada = await hub.armadaAtual();
  // O narrador pula a equipe enquanto o tablet está sem rede: a armada chega tarde e é recusada.
  expect((await hub.post(`canchas/${canchaId}/pular`, hub.tokens.narrador, { client_mutation_id: v7(), device_id: "narrador", volta_id: armada.volta_id, inscricao_id: armada.inscricao_id, motivo: "Não se apresentou" })).statusCode).toBe(200);
  expect((await hub.post(`canchas/${canchaId}/julgamentos`, hub.tokens.juiz, armada)).statusCode).toBe(409);
  const juiz_id = hub.conta("JUIZ").id, rota = `canchas/${canchaId}/armadas-recusadas/desconsiderar`;
  const pedido = { client_mutation_id: v7(), pin: "333333", motivo: "Equipe não estava na brete", device_id: "tablet", armadas: [{ juiz_id, julgamento: armada, cancelamento: null }] };
  expect((await hub.post(rota, hub.tokens.juiz, pedido)).statusCode).toBe(403);
  expect((await hub.post(rota, hub.tokens.chefe, { ...pedido, pin: "444444" })).statusCode).toBe(403);
  expect((await hub.post(rota, hub.tokens.chefe, { ...pedido, motivo: "curto" })).statusCode).toBe(422);
  expect(await db.select().from(audit_logs).where(eq(audit_logs.registro_id, armada.client_mutation_id))).toHaveLength(0);
  const decisao = await hub.post(rota, hub.tokens.chefe, pedido);
  expect(decisao.statusCode, decisao.body).toBe(200); expect(decisao.json()).toEqual({ desconsideradas: 1 });
  expect((await hub.post(rota, hub.tokens.chefe, pedido)).json()).toEqual({ desconsideradas: 1 });
  const registros = await db.select().from(audit_logs).where(eq(audit_logs.registro_id, armada.client_mutation_id));
  expect(registros).toMatchObject([{ acao: "DESCONSIDERAR_ARMADA_RECUSADA", pin_verificado: 1, usuario_id: hub.conta("JUIZ_CHEFE").id, motivo: pedido.motivo }]);
  expect(JSON.parse(registros[0]?.valor_anterior_json ?? "")).toEqual({ juiz_id, julgamento: armada, cancelamento: null });
  expect(await db.select().from(julgamentos)).toHaveLength(0);
  const [evento] = await db.select().from(local_event_store).where(eq(local_event_store.client_mutation_id, pedido.client_mutation_id));
  expect(evento?.event_type).toBe("ARMADA_RECUSADA_DESCONSIDERADA"); expect(evento?.payload_json).not.toContain("333333");

  // Mesmo que a equipe volte à brete, a armada desconsiderada não entra pela repetição do envio.
  const [fila] = await db.select().from(ordem_chamada).where(eq(ordem_chamada.inscricao_id, armada.inscricao_id));
  expect(fila?.status).toBe("PULADO");
  await db.update(ordem_chamada).set({ status: "CONCLUIDO" }).where(eq(ordem_chamada.status, "NA_BRETE"));
  await db.update(ordem_chamada).set({ status: "NA_BRETE" }).where(eq(ordem_chamada.id, fila?.id ?? ""));
  expect((await hub.post(`canchas/${canchaId}/julgamentos`, hub.tokens.juiz, armada)).statusCode).toBe(409);
  // Uma armada já aceita não pode ser descartada por este caminho.
  const aceita = { ...armada, client_mutation_id: v7() };
  expect((await hub.post(`canchas/${canchaId}/julgamentos`, hub.tokens.juiz, aceita)).statusCode).toBe(201);
  const tarde = await hub.post(rota, hub.tokens.diretor, { ...pedido, client_mutation_id: v7(), pin: "222222", armadas: [{ juiz_id, julgamento: aceita, cancelamento: null }] }, "10.0.0.9");
  expect(tarde.statusCode).toBe(409); expect(tarde.json().erro).toMatch(/já registrou/);
}, 45_000);

it("informa a situação das armadas do aparelho antes e depois da decisão da comissão", async () => {
  const hub = await prepararHub(), armada = await hub.armadaAtual();
  expect((await hub.post(`canchas/${canchaId}/julgamentos`, hub.tokens.juiz, armada)).statusCode).toBe(201);
  const divergente = { ...armada, client_mutation_id: v7(), resultado_binario: "NEGATIVA", device_id: "outro" };
  const conflito = await hub.post(`canchas/${canchaId}/julgamentos`, hub.tokens.chefe, divergente);
  const recusada = { ...armada, client_mutation_id: v7(), numero_tentativa: 9 }, nunca = v7();
  expect((await hub.post(`canchas/${canchaId}/julgamentos`, hub.tokens.juiz, recusada)).statusCode).toBe(409);
  expect((await hub.post(`canchas/${canchaId}/armadas-recusadas/desconsiderar`, hub.tokens.chefe, { client_mutation_id: v7(), pin: "333333", motivo: "Tentativa inexistente", device_id: "tablet", armadas: [{ juiz_id: hub.conta("JUIZ").id, julgamento: recusada, cancelamento: null }] })).statusCode).toBe(200);
  const ids = [armada, divergente, recusada].map((item) => item.client_mutation_id).concat(nunca);
  const consultar = (token = hub.tokens.juiz, lista = ids) => hub.get(`canchas/${canchaId}/armadas/situacao?ids=${lista.join(",")}`, token);
  const situacoes = async () => situacaoArmadasSchema.parse((await consultar()).json()).armadas.map((item) => [item.situacao, item.resultado_ativo]);
  expect((await consultar(hub.tokens.narrador)).statusCode).toBe(403);
  expect((await consultar(hub.tokens.juiz, ["invalido"])).statusCode).toBe(422);
  expect((await consultar(hub.tokens.juiz, Array.from({ length: 41 }, () => v7()))).statusCode).toBe(422);
  expect(await situacoes()).toEqual([["REGISTRADA", "POSITIVA"], ["CONFLITO_PENDENTE", "POSITIVA"], ["DESCONSIDERADA", null], ["DESCONHECIDA", null]]);
  const revisao = await hub.post(`canchas/${canchaId}/julgamentos/${conflito.json().julgamento_id}/revisar`, hub.tokens.chefe, { client_mutation_id: v7(), pin: "333333", motivo: "Comissão conferiu o vídeo", resultado_binario: "NEGATIVA", device_id: "tablet" });
  expect(revisao.statusCode, revisao.body).toBe(200);
  expect(await situacoes()).toEqual([["REGISTRADA", "NEGATIVA"], ["REGISTRADA", "NEGATIVA"], ["DESCONSIDERADA", null], ["DESCONHECIDA", null]]);
}, 45_000);
