import { and, asc, eq } from "drizzle-orm";
import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
import { avisoMidiaSchema, placarPortalSchema, retratoOverlaySchema, retratoTelaoSchema } from "@gestao-campeira/contracts";
import type { AvisoMidia } from "@gestao-campeira/contracts";
import { canchas, competidores, inscricao_membros, inscricoes, patrocinadores_midia, rodeios, tenants } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { prepararBancos } from "./apoio-bancos.js";
import { CANCHA, INDIVIDUAL, iniciarOperacao, prepararFinais, RODEIO, SLUG, TENANT } from "./apoio-operacao.js";
import type { Banco, Operacao } from "./apoio-operacao.js";

const VP = "018f7f11-0000-7000-8000-000000000005", RASCUNHO = "018f7f11-0000-7000-8000-000000000003", ATRASO = 1500;
const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
let modelo: Awaited<ReturnType<typeof prepararBancos>>;
beforeAll(async () => { modelo = await prepararBancos("camp-midia", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 60_000);
afterAll(() => modelo.apagar());

const esperar = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const config = (extra: object = {}) => JSON.stringify({ intervaloRotacaoSegundos: 10, broadcastDelayMs: ATRASO, mostrarPatrocinadoresOverlay: true, ...extra });
/** Tudo o que existe no JSON, em qualquer profundidade. */
function percorrer(valor: unknown, chaves = new Set<string>(), textos = new Set<string>()) {
  if (Array.isArray(valor)) for (const item of valor) percorrer(item, chaves, textos);
  else if (typeof valor === "object" && valor !== null) for (const [chave, item] of Object.entries(valor)) { chaves.add(chave); percorrer(item, chaves, textos); }
  else if (valor !== null) textos.add(String(valor));
  return { chaves, textos };
}
const PROIBIDAS = ["cpf", "telefone_whatsapp", "data_nascimento", "email", "responsavel_legal_cpf", "responsavel_legal_nome", "telefone", "valor_cota_centavos", "senha_hash", "pin_hash", "mascarar_nome_publico", "status_pagamento"];

async function conferirPrivacidade(db: Banco["db"], corpos: readonly string[], mascarados: readonly string[]): Promise<void> {
  const pessoas = await db.select().from(competidores);
  const segredos = new Set(pessoas.flatMap((item) => [item.cpf, item.telefone_whatsapp, item.data_nascimento, item.responsavel_legal_cpf, item.responsavel_legal_nome, item.responsavel_legal_telefone]).filter((item) => item !== null));
  expect(segredos.size).toBeGreaterThan(50);
  for (const corpo of corpos) {
    const { chaves, textos } = percorrer(JSON.parse(corpo));
    for (const chave of PROIBIDAS) expect(chaves.has(chave), `${chave} em ${corpo.slice(0, 80)}`).toBe(false);
    for (const texto of textos) expect(segredos.has(texto), "dado pessoal em tela pública").toBe(false);
    for (const nome of mascarados) expect(corpo).not.toContain(nome);
  }
}

/** Telas ligadas ao canal aberto de uma API, com os avisos que receberam. */
async function ligarTela(base: string, sockets: Socket[], cancha = CANCHA) {
  const socket = io(`${base}/midia`, { transports: ["websocket"], forceNew: true }), avisos: AvisoMidia[] = [];
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("connect_error", reject); });
  socket.on("midia:atualizar", (valor: unknown) => avisos.push(avisoMidiaSchema.parse(valor)));
  expect(await socket.timeout(2000).emitWithAck("acompanhar", { rodeio_id: RODEIO, cancha_id: cancha })).toEqual({ ok: true });
  return { socket, avisos };
}
const lerDe = (api: Operacao["hub"]) => {
  const pedir = (url: string, headers: Record<string, string> = {}) => api.inject({ method: "GET", url: `/api/v1/${url}`, headers });
  return {
    pedir,
    async telao(cancha = CANCHA) { const r = await pedir(`telao/${RODEIO}/${cancha}`); expect(r.statusCode, r.body).toBe(200); return { corpo: r.body, dados: retratoTelaoSchema.parse(r.json()) }; },
    async overlay(cancha = CANCHA) { const r = await pedir(`overlay/${RODEIO}/${cancha}`); expect(r.statusCode, r.body).toBe(200); return { corpo: r.body, dados: retratoOverlaySchema.parse(r.json()) }; },
    async placar(consulta = "") { const r = await pedir(`publico/rodeios/${SLUG}/placar${consulta}`); expect(r.statusCode, r.body).toBe(200); return { corpo: r.body, dados: placarPortalSchema.parse(r.json()) }; },
  };
};

it("cenários 12 e 18: telão, transmissão e portal só publicam depois do intervalo, avisam correção e não levam dado pessoal", async () => {
  let equipes: string[] = [], nomeMenor = "";
  const sockets: Socket[] = [];
  const op = await iniciarOperacao(modelo, async (db, cloud) => {
    equipes = await prepararFinais(db, 4);
    await db.update(rodeios).set({ config_midia_json: config() }).where(eq(rodeios.id, RODEIO));
    const [membro] = await db.select({ id: competidores.id, nome: competidores.nome }).from(inscricao_membros).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id)).where(eq(inscricao_membros.inscricao_id, equipes[0] ?? ""));
    if (!membro) throw new Error("Integrante ausente.");
    nomeMenor = "Firmino Quintanilha Bittencourt";
    await db.update(competidores).set({ nome: nomeMenor, apelido_cancha: null, mascarar_nome_publico: 1 }).where(eq(competidores.id, membro.id));
    await db.update(inscricoes).set({ nome_equipe: `Equipe do ${nomeMenor}` }).where(eq(inscricoes.id, equipes[0] ?? ""));
    // Antes do início, o portal já responde, sem volta nenhuma.
    const antes = await lerDe(cloud).placar();
    expect(antes.dados).toMatchObject({ dados_ate: null, rodeio: { status: "INSCRICOES_ABERTAS" }, resultados: [], canchas: [{ volta: null, em_conferencia: false }, { volta: null }] });
  });
  const { hub, cloud } = op, local = lerDe(hub), nuvem = lerDe(cloud);
  try {
    const baseHub = await hub.listen({ host: "127.0.0.1", port: 0 });
    const tela = await ligarTela(baseHub, sockets), telaNuvem = await ligarTela(op.ligacao.cloudApiUrl, sockets), outraCancha = await ligarTela(baseHub, sockets, VP);
    // Cancha de outro rodeio, rascunho e pedido malformado não entram no canal nem nas rotas.
    for (const pedido of [{ rodeio_id: RASCUNHO, cancha_id: CANCHA }, { rodeio_id: RODEIO, cancha_id: v7() }, { rodeio_id: RODEIO }, null]) expect(await telaNuvem.socket.timeout(2000).emitWithAck("acompanhar", pedido)).toEqual({ ok: false });
    for (const caminho of [`telao/${RASCUNHO}/${CANCHA}`, `overlay/${RODEIO}/${v7()}`, "telao/abc/def", "publico/rodeios/rodeio-ensaio-pre-voo/placar", "publico/rodeios/nao-existe/placar"]) expect((await nuvem.pedir(caminho)).statusCode, caminho).toBe(404);
    expect((await local.pedir(`publico/rodeios/${SLUG}/placar`)).statusCode).toBe(404);

    const volta = await op.sortear(INDIVIDUAL);
    await op.chamarPrimeira();
    const fila = (await op.ordem(volta)).map(({ inscricao_id }) => inscricao_id), [primeira = "", segunda = ""] = fila;
    const inicio = (await local.telao()).dados;
    expect(inicio).toMatchObject({ volta: { situacao: "EM_ANDAMENTO", total_equipes: 4, equipes_concluidas: 0 }, brete: { equipe: { inscricao_id: primeira }, membro_atual: 1, positivas: 0 }, ultimas: [], classificacao: [], total_na_classificacao: 0 });
    expect(inicio.proximas.map(({ inscricao_id }) => inscricao_id)).toEqual(fila.slice(1));

    // Cenário 18: o jurado erra e desfaz dentro do intervalo. Nenhuma tela chega a ver.
    const erro = await op.julgar(volta, primeira, "NEGATIVA");
    const retido = await local.telao();
    expect(retido.dados).toMatchObject({ volta: { equipes_concluidas: 0 }, brete: { equipe: { inscricao_id: primeira }, armadas_feitas: 0 }, ultimas: [], classificacao: [] });
    expect(retido.dados.proximas.map(({ inscricao_id }) => inscricao_id)).toEqual(fila.slice(1));
    expect(retido.corpo).not.toContain("NEGATIVA");
    await op.sincronizar();
    expect((await nuvem.telao()).corpo).not.toContain("NEGATIVA");
    const desfazer = await op.post(`canchas/${CANCHA}/julgamentos/${erro}/desfazer`, "JUIZ", { client_mutation_id: v7(), device_id: "tablet" });
    expect(desfazer.statusCode, desfazer.body).toBe(200);
    await op.sincronizar();
    await esperar(ATRASO + 300);
    for (const { corpo, dados } of [await local.overlay(), await nuvem.overlay()]) { expect(corpo).not.toContain("NEGATIVA"); expect(dados.ultimas).toEqual([]); }
    expect([...tela.avisos, ...telaNuvem.avisos].filter(({ revisado }) => revisado)).toEqual([]);

    // O lançamento certo aparece depois do intervalo, com aviso no canal.
    const certo = await op.julgar(volta, primeira, "POSITIVA");
    expect((await local.overlay()).corpo).not.toContain("POSITIVA");
    // A nuvem conta o intervalo a partir da chegada, que acontece no meio do envio: antes dele é o único instante garantido.
    const enviadoEm = Date.now();
    await op.sincronizar();
    expect((await nuvem.placar()).corpo).not.toContain("POSITIVA");
    const antes = tela.avisos.length;
    await expect.poll(async () => (await local.overlay()).dados.ultimas.length, { timeout: ATRASO + 1000, interval: 50 }).toBe(1);
    await expect.poll(() => tela.avisos.length, { timeout: 500 }).toBeGreaterThan(antes);
    await expect.poll(async () => (await nuvem.telao()).dados.ultimas.length, { timeout: ATRASO + 1000, interval: 50 }).toBe(1);
    expect(Date.now() - enviadoEm).toBeGreaterThanOrEqual(ATRASO);
    const publicado = (await local.telao()).dados;
    expect(publicado).toMatchObject({ volta: { equipes_concluidas: 1 }, brete: { equipe: { inscricao_id: segunda } }, ultimas: [{ julgamento_id: certo, resultado: "POSITIVA", revisada: false, positivas_equipe: 1 }],
      classificacao: [{ equipe: { inscricao_id: primeira }, positivas: 1, armadas_feitas: 1, armadas_total: 1, resultado: null, forca: null }], total_na_classificacao: 1 });
    const naNuvem = (await nuvem.telao()).dados;
    expect({ ...naNuvem, gerado_em: "" }).toEqual({ ...publicado, gerado_em: "" });

    // Correção assinada depois da publicação: a tela recebe o selo e o valor novo na hora.
    const revisao = await op.post(`canchas/${CANCHA}/julgamentos/${certo}/revisar`, "JUIZ_CHEFE", { client_mutation_id: v7(), device_id: "comissao", pin: "333333", motivo: "Vídeo conferido pela comissão", resultado_binario: "NEGATIVA" });
    expect(revisao.statusCode, revisao.body).toBe(200);
    expect((await local.overlay()).dados.ultimas).toMatchObject([{ resultado: "NEGATIVA", revisada: true }]);
    await op.sincronizar();
    expect((await nuvem.overlay()).dados.ultimas).toMatchObject([{ resultado: "NEGATIVA", revisada: true }]);
    await expect.poll(() => [tela, telaNuvem].map(({ avisos }) => avisos.some(({ revisado }) => revisado)), { timeout: 1000 }).toEqual([true, true]);
    expect(outraCancha.avisos).toEqual([]);

    // Termina a volta e assina. As quatro equipes ficam visíveis e o menor continua mascarado em todas as telas.
    for (const id of fila.slice(1)) await op.julgar(volta, id, id === segunda ? "POSITIVA" : "NEGATIVA");
    await esperar(ATRASO + 100);
    expect((await local.telao()).dados.volta).toMatchObject({ situacao: "AGUARDANDO_HOMOLOGACAO", equipes_concluidas: 4, homologada_em: null });
    const assinatura = await op.homologar(volta);
    expect(assinatura.statusCode, assinatura.body).toBe(200);
    await op.sincronizar();
    const final = await local.telao(), finalNuvem = await nuvem.telao(), portal = await nuvem.placar(), publico = await nuvem.pedir(`publico/rodeios/${SLUG}`);
    expect(final.dados).toMatchObject({ volta: { situacao: "HOMOLOGADA" }, brete: null, proximas: [], total_na_classificacao: 4 });
    expect(final.dados.classificacao[0]).toMatchObject({ equipe: { inscricao_id: segunda }, resultado: "SEGUE", forca: "A" });
    expect(final.dados.classificacao.slice(1).map(({ resultado, forca }) => ({ resultado, forca }))).toEqual([1, 2, 3].map(() => ({ resultado: "SEGUE", forca: "B" })));
    expect({ ...finalNuvem.dados, gerado_em: "" }).toEqual({ ...final.dados, gerado_em: "" });
    const menor = final.dados.classificacao.find(({ equipe }) => equipe.inscricao_id === equipes[0]);
    expect(menor?.equipe).toMatchObject({ nome_equipe: null, integrantes: [{ nomeExibicao: "Firmino Q. B." }] });
    expect(portal.dados.dados_ate).not.toBeNull();
    expect(portal.dados.canchas.find(({ cancha }) => cancha.id === CANCHA)?.classificacao).toEqual(final.dados.classificacao);
    await conferirPrivacidade(op.nuvem.db, [final.corpo, (await local.overlay()).corpo, finalNuvem.corpo, (await nuvem.overlay()).corpo, portal.corpo, publico.body], [nomeMenor, "Quintanilha", "Bittencourt"]);
  } finally { for (const socket of sockets) socket.disconnect(); await op.encerrar(); }
}, 90_000);

it("mostra a campeã só depois da assinatura, identifica o acordo de racha e não publica valores", async () => {
  let equipes: string[] = [];
  const op = await iniciarOperacao(modelo, async (db) => { equipes = await prepararFinais(db, 3); await db.update(rodeios).set({ config_midia_json: config({ broadcastDelayMs: 0 }) }).where(eq(rodeios.id, RODEIO)); });
  const local = lerDe(op.hub), nuvem = lerDe(op.cloud);
  try {
    const [a = "", b = "", c = ""] = equipes;
    const classificatoria = await op.sortear(INDIVIDUAL);
    await op.correrVolta(classificatoria, { [a]: "POSITIVA", [b]: "POSITIVA", [c]: "NEGATIVA" });
    const homologada = await op.homologar(classificatoria);
    expect(homologada.statusCode, homologada.body).toBe(200);
    const finais = z.object({ finais: z.array(z.object({ volta_id: z.string(), forca: z.string() })) }).parse(homologada.json()).finais;
    const [forcaA = "", forcaB = ""] = ["A", "B"].map((forca) => finais.find((item) => item.forca === forca)?.volta_id);
    expect((await local.telao()).dados).toMatchObject({ campeas: [], volta: { fase: "CLASSIFICATORIA", situacao: "HOMOLOGADA" } });

    // Final da Força A laçada até o fim: ainda é parcial, sem campeã, até o PIN.
    await op.sortear(INDIVIDUAL, forcaA);
    await op.correrVolta(forcaA, { [a]: "POSITIVA" });
    await op.sincronizar();
    expect((await local.telao()).dados).toMatchObject({ campeas: [], volta: { fase: "FORCA_FINAL", forca: "A", situacao: "AGUARDANDO_HOMOLOGACAO" }, classificacao: [{ resultado: null }, { resultado: null }] });
    expect((await nuvem.placar()).dados.resultados).toEqual([]);
    const assinada = await op.homologar(forcaA);
    expect(assinada.statusCode, assinada.body).toBe(200);
    expect((await local.overlay()).dados).toMatchObject({ campeas: [{ inscricao_id: a }], volta: { situacao: "HOMOLOGADA", acordo_racha: false } });
    const unica = await op.homologar(forcaB, { decisao_comissao: "DECLARAR_CAMPEA" });
    expect(unica.statusCode, unica.body).toBe(200);
    // Força decidida sem laçar: a tela mostra a campeã mesmo sem fila.
    expect((await local.telao()).dados).toMatchObject({ campeas: [{ inscricao_id: c }], volta: { forca: "B", total_equipes: 0 }, classificacao: [] });
    await op.sincronizar();
    await esperar(3100);
    const { dados, corpo } = await nuvem.placar();
    expect(dados.resultados).toMatchObject([{ forca: "A", colocacao: 1, acordo_racha: false, equipe: { inscricao_id: a } }, { forca: "B", colocacao: 1, equipe: { inscricao_id: c } }]);
    await conferirPrivacidade(op.nuvem.db, [corpo], []);
  } finally { await op.encerrar(); }
}, 60_000);

it("publica as equipes do acordo de racha sem dizer quanto cada uma recebeu", async () => {
  let equipes: string[] = [];
  const op = await iniciarOperacao(modelo, async (db) => { equipes = await prepararFinais(db, 2); await db.update(rodeios).set({ config_midia_json: config({ broadcastDelayMs: 0 }) }).where(eq(rodeios.id, RODEIO)); });
  const local = lerDe(op.hub), nuvem = lerDe(op.cloud);
  try {
    const classificatoria = await op.sortear(INDIVIDUAL);
    await op.correrVolta(classificatoria, Object.fromEntries(equipes.map((id) => [id, "POSITIVA" as const])));
    const homologada = await op.homologar(classificatoria);
    const final = z.object({ finais: z.array(z.object({ volta_id: z.string(), forca: z.string() })) }).parse(homologada.json()).finais.find(({ forca }) => forca === "A")?.volta_id ?? "";
    const caminho = `canchas/${CANCHA}/voltas/${final}/acordo-racha`;
    const previa = await op.get(`${caminho}?valor_pote_centavos=87654`, "DIRETOR_CAMPEIRO");
    const racha = await op.post(caminho, "DIRETOR_CAMPEIRO", { client_mutation_id: v7(), device_id: "mesa-diretor", pin: "222222", motivo: "Finalistas pediram a divisão do prêmio", versao_previa: previa.json().versao, valor_pote_centavos: 87_654 });
    expect(racha.statusCode, racha.body).toBe(200);
    const tela = await local.telao();
    expect(tela.dados).toMatchObject({ volta: { acordo_racha: true, situacao: "HOMOLOGADA", forca: "A" } });
    expect(tela.dados.campeas.map(({ inscricao_id }) => inscricao_id).sort()).toEqual([...equipes].sort());
    await op.sincronizar();
    const portal = await nuvem.placar();
    expect(portal.dados.resultados.map(({ acordo_racha, equipe }) => ({ acordo_racha, id: equipe.inscricao_id })).sort((x, y) => x.id < y.id ? -1 : 1)).toEqual([...equipes].sort().map((id) => ({ acordo_racha: true, id })));
    for (const corpo of [tela.corpo, portal.corpo]) expect(corpo).not.toMatch(/43827|87654/);
  } finally { await op.encerrar(); }
}, 60_000);

it("responde 304 sem novidade, junta leituras simultâneas e serve só patrocinador ativo com imagem conferida", async () => {
  const op = await iniciarOperacao(modelo, async (db) => {
    await prepararFinais(db, 2);
    const marcas = await db.select().from(patrocinadores_midia).where(eq(patrocinadores_midia.rodeio_id, RODEIO)).orderBy(asc(patrocinadores_midia.id));
    const [master, ouro, prata, apoio] = marcas;
    if (!master || !ouro || !prata || !apoio) throw new Error("Patrocinadores ausentes.");
    await db.update(patrocinadores_midia).set({ logo_url: PIXEL }).where(eq(patrocinadores_midia.id, master.id));
    await db.update(patrocinadores_midia).set({ logo_url: "javascript:alert(1)", exibir_overlay: 0 }).where(eq(patrocinadores_midia.id, ouro.id));
    await db.update(patrocinadores_midia).set({ logo_url: `data:image/png;base64,${Buffer.from("<svg onload=alert(1)>").toString("base64")}`, exibir_mobile: 0 }).where(eq(patrocinadores_midia.id, prata.id));
    await db.update(patrocinadores_midia).set({ ativo: 0, logo_url: PIXEL }).where(eq(patrocinadores_midia.id, apoio.id));
  });
  try {
    const { pedir, telao, overlay } = lerDe(op.hub), nuvem = lerDe(op.cloud);
    const marcas = (await telao()).dados.patrocinadores;
    expect(marcas.map(({ cota }) => cota)).toEqual(["MASTER", "OURO", "PRATA"]);
    expect(marcas.map(({ logo }) => logo)).toEqual([expect.stringMatching(/^\/api\/v1\/midia\/patrocinadores\/[\w-]+\/logo\?v=[0-9a-f]{12}$/), null, null]);
    expect((await overlay()).dados.patrocinadores.map(({ cota }) => cota)).toEqual(["MASTER", "PRATA"]);
    expect((await nuvem.placar()).dados.patrocinadores.map(({ cota }) => cota)).toEqual(["MASTER", "OURO"]);
    const imagem = await op.hub.inject({ method: "GET", url: marcas[0]?.logo ?? "" });
    expect(imagem.statusCode).toBe(200);
    expect(imagem.headers).toMatchObject({ "content-type": "image/png", "x-content-type-options": "nosniff", "cache-control": "public, max-age=31536000, immutable" });
    expect(imagem.rawPayload.subarray(1, 4).toString()).toBe("PNG");
    const inativa = await op.local.db.select().from(patrocinadores_midia).where(and(eq(patrocinadores_midia.rodeio_id, RODEIO), eq(patrocinadores_midia.ativo, 0)));
    for (const caminho of [`midia/patrocinadores/${inativa[0]?.id ?? v7()}/logo`, `midia/patrocinadores/${marcas[2]?.id}/logo`, `midia/patrocinadores/${marcas[0]?.id}/banner`, `midia/patrocinadores/${v7()}/logo`, "midia/patrocinadores/x/logo"]) expect((await pedir(caminho)).statusCode, caminho).toBe(404);

    const primeira = await pedir(`telao/${RODEIO}/${CANCHA}`), etag = String(primeira.headers.etag);
    const repetida = await pedir(`telao/${RODEIO}/${CANCHA}`, { "if-none-match": etag });
    expect([repetida.statusCode, repetida.body]).toEqual([304, ""]);
    await op.sortear(INDIVIDUAL);
    // O sorteio invalida a leitura guardada na mesma hora, sem esperar a validade.
    const nova = await pedir(`telao/${RODEIO}/${CANCHA}`, { "if-none-match": etag });
    expect(nova.statusCode).toBe(200);
    expect(retratoTelaoSchema.parse(nova.json()).proximas).toHaveLength(2);
    const juntas = await Promise.all(Array.from({ length: 30 }, () => pedir(`overlay/${RODEIO}/${CANCHA}`)));
    expect(new Set(juntas.map(({ body }) => body)).size).toBe(1);

    // Cancha fechada ou entidade suspensa some das telas.
    await op.local.db.update(canchas).set({ ativa: 0 }).where(eq(canchas.id, VP));
    expect((await pedir(`telao/${RODEIO}/${VP}`)).statusCode).toBe(404);
    await op.nuvem.db.update(tenants).set({ ativo: 0 }).where(eq(tenants.id, TENANT));
    await esperar(3100);
    expect((await nuvem.pedir(`publico/rodeios/${SLUG}/placar`)).statusCode).toBe(404);
  } finally { await op.encerrar(); }
}, 60_000);
