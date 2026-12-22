import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq, inArray } from "drizzle-orm";
import { breteAtualizadaSchema, estadoNarradorSchema } from "@gestao-campeira/contracts";
import { audit_logs, competidores, inscricao_membros, inscricoes, julgamentos, local_event_store, modalidades, openDatabase, ordem_chamada, tenants, usuarios } from "@gestao-campeira/db";
import { io } from "socket.io-client";
import { v7 } from "uuid";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";

const rodeioId = "018f7f11-0000-7000-8000-000000000002", canchaId = "018f7f11-0000-7000-8000-000000000004";
const syncToken = "credencial-de-sincronizacao-exclusiva-para-teste", hubDeviceId = v7(), outroTenant = v7(), outroNarrador = v7();
const motivo = "Não se apresentou na brete";
type Api = Awaited<ReturnType<typeof criarApi>>;
type BancoTeste = Awaited<ReturnType<typeof openDatabase>>;
let pasta: string, cloud: Api, hub: Api, base: string, nuvem: BancoTeste, local: BancoTeste, tenantId: string;
let tokens: Record<"DIRETOR_CAMPEIRO" | "JUIZ" | "NARRADOR" | "SECRETARIA", string>;

beforeEach(async () => {
  pasta = await mkdtemp(join(tmpdir(), "camp-fila-"));
  const cloudUrl = pathToFileURL(join(pasta, "cloud.db")).href, hubUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const cwd = fileURLToPath(new URL("../../../packages/db/", import.meta.url));
  const rodar = (tarefa: string, url: string) => execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], { cwd, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url } });
  rodar("migrate", cloudUrl); rodar("seed", cloudUrl); rodar("migrate", hubUrl);
  nuvem = await openDatabase({ url: cloudUrl });
  const agora = new Date().toISOString();
  await nuvem.db.insert(tenants).values({ id: outroTenant, nome_entidade: "Outra entidade", slug: `outra-${outroTenant}`, cidade: "Teste", uf: "RS", created_at: agora, updated_at: agora });
  await nuvem.db.insert(usuarios).values({ id: outroNarrador, tenant_id: outroTenant, nome: "Outro narrador", role: "NARRADOR", created_at: agora });
  for (const [nome, quantidade, por_integrante] of [["Laço Dupla", 4, [1, 1]], ["Tiro de Laço Individual", 4, [1]]] as const) {
    const [modalidade] = await nuvem.db.select().from(modalidades).where(eq(modalidades.nome, nome));
    if (!modalidade) throw new Error(`Modalidade ausente: ${nome}`);
    tenantId = modalidade.tenant_id;
    const pagas = await nuvem.db.select({ id: inscricoes.id }).from(inscricoes).where(eq(inscricoes.modalidade_id, modalidade.id)).orderBy(asc(inscricoes.id)).limit(quantidade);
    await nuvem.db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(inArray(inscricoes.id, pagas.map(({ id }) => id)));
    const regras = z.record(z.string(), z.unknown()).parse(JSON.parse(modalidade.config_regras_json));
    await nuvem.db.update(modalidades).set({ intervalo_minimo_descanso: 0, config_regras_json: JSON.stringify({ ...regras, armadas_por_volta: por_integrante.length, armadas_por_integrante: por_integrante }) }).where(eq(modalidades.id, modalidade.id));
  }
  const opcoes = { jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000" };
  cloud = await criarApi({ ...opcoes, databaseUrl: cloudUrl, hubSyncCredentials: [{ tenantId, token: syncToken }] });
  const urlCloud = await cloud.listen({ host: "127.0.0.1", port: 0 });
  const login = await cloud.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: "patrao@sentinela.com.br", senha: "campeira123" } });
  const inicio = await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${rodeioId}/iniciar-operacao`, headers: { authorization: `Bearer ${login.json().token}` }, payload: { client_mutation_id: v7() } });
  expect(inicio.statusCode, inicio.body).toBe(200);
  hub = await criarApi({ ...opcoes, databaseUrl: hubUrl, servico: "HUB", cloudApiUrl: urlCloud, hubSyncToken: syncToken, hubDeviceId, portalUrl: "https://rodeio.example" });
  base = await hub.listen({ host: "127.0.0.1", port: 0 });
  const bootstrap = await hub.inject({ method: "POST", url: `/api/v1/sync/bootstrap/${rodeioId}`, headers: { authorization: `Bearer ${syncToken}` }, payload: { client_mutation_id: v7() } });
  expect(bootstrap.statusCode, bootstrap.body).toBe(200);
  local = await openDatabase({ url: hubUrl });
  await local.db.insert(tenants).values({ id: outroTenant, nome_entidade: "Outra entidade", slug: `outra-${outroTenant}`, cidade: "Teste", uf: "RS", created_at: agora, updated_at: agora });
  await local.db.insert(usuarios).values({ id: outroNarrador, tenant_id: outroTenant, nome: "Outro narrador", role: "NARRADOR", created_at: agora });
  const contas = await local.db.select().from(usuarios).where(eq(usuarios.tenant_id, tenantId));
  const assinar = (papel: string) => {
    const conta = contas.find((item) => item.role === papel);
    if (!conta) throw new Error(`Conta ausente: ${papel}`);
    return hub.jwt.sign({ sub: conta.id, tenant_id: tenantId, rodeio_id: rodeioId });
  };
  tokens = { DIRETOR_CAMPEIRO: assinar("DIRETOR_CAMPEIRO"), JUIZ: assinar("JUIZ"), NARRADOR: assinar("NARRADOR"), SECRETARIA: assinar("SECRETARIA") };
}, 40_000);

afterEach(async () => {
  local?.client.close(); nuvem?.client.close();
  await hub?.close(); await cloud?.close();
  await rm(pasta, { recursive: true, force: true });
});

const post = (url: string, token: string, payload: object) => hub.inject({ method: "POST", url: `/api/v1/${url}`, headers: { authorization: `Bearer ${token}` }, payload });
const naFila = (acao: "chamar-proximo" | "pular" | "rechamar", dados: object = {}, token = tokens.NARRADOR) => post(`canchas/${canchaId}/${acao}`, token, { client_mutation_id: v7(), device_id: "cockpit", ...dados });
const cockpit = async () => {
  const resposta = await hub.inject({ method: "GET", url: `/api/v1/canchas/${canchaId}/estado-narrador`, headers: { authorization: `Bearer ${tokens.NARRADOR}` } });
  expect(resposta.statusCode, resposta.body).toBe(200);
  return estadoNarradorSchema.parse(resposta.json());
};
const ordemAtual = (voltaId: string, banco = local) => banco.db.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, voltaId)).orderBy(asc(ordem_chamada.posicao));

async function sortear(nome: string) {
  const [modalidade] = await local.db.select().from(modalidades).where(eq(modalidades.nome, nome));
  const sorteio = await post(`modalidades/${modalidade?.id}/voltas/gerar-ordem`, tokens.DIRETOR_CAMPEIRO, { client_mutation_id: v7(), cancha_id: canchaId, device_id: "diretor" });
  expect(sorteio.statusCode, sorteio.body).toBe(201);
  const voltaId: string = sorteio.json().volta_id;
  return { voltaId, equipes: (await ordemAtual(voltaId)).map((item) => item.inscricao_id) };
}
async function laçar(voltaId: string, inscricaoId: string): Promise<string> {
  const membros = await local.db.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricaoId)).orderBy(asc(inscricao_membros.ordem_na_equipe));
  let ultimo = "";
  for (const membro of membros) {
    const resposta = await post(`canchas/${canchaId}/julgamentos`, tokens.JUIZ, { client_mutation_id: v7(), volta_id: voltaId, inscricao_id: inscricaoId, competidor_id: membro.competidor_id, numero_tentativa: 1, resultado_binario: "POSITIVA", device_id: "tablet", occurred_at: new Date().toISOString() });
    expect(resposta.statusCode, resposta.body).toBe(201);
    ultimo = resposta.json().julgamento_id;
  }
  return ultimo;
}
const desfazer = (julgamentoId: string) => post(`canchas/${canchaId}/julgamentos/${julgamentoId}/desfazer`, tokens.JUIZ, { client_mutation_id: v7(), device_id: "tablet" });
async function conferirEspelho(voltaId: string) {
  const eventos = (await local.db.select().from(local_event_store).orderBy(asc(local_event_store.seq))).map((item) => ({ seq: item.seq, client_mutation_id: item.client_mutation_id, device_id: item.device_id, tenant_id: item.tenant_id, rodeio_id: item.rodeio_id,
    ...(item.cancha_id ? { cancha_id: item.cancha_id } : {}), actor_user_id: item.actor_user_id, event_type: item.event_type, occurred_at: item.occurred_at, payload: z.record(z.string(), z.unknown()).parse(JSON.parse(item.payload_json)) }));
  const enviar = (payload: object[]) => cloud.inject({ method: "POST", url: "/api/v1/sync/events", headers: { authorization: `Bearer ${syncToken}`, "x-hub-device-id": hubDeviceId }, payload });
  for (const evento of eventos) {
    // O espelho refaz a decisão: um evento adulterado não passa, mesmo com a sequência correta.
    if (evento.event_type === "INSCRICAO_PULADA_FILA") expect((await enviar([{ ...evento, payload: { ...evento.payload, estava_na_brete: !evento.payload.estava_na_brete } }])).statusCode).toBe(409);
    if (evento.event_type === "INSCRICAO_RECHAMADA_FILA") expect((await enviar([{ ...evento, payload: { ...evento.payload, situacao: evento.payload.situacao === "NA_BRETE" ? "AGUARDANDO" : "NA_BRETE" } }])).statusCode).toBe(409);
    const resposta = await enviar([evento]);
    expect(resposta.statusCode, `${evento.event_type}: ${resposta.body}`).toBe(200);
    expect((await enviar([evento])).statusCode).toBe(200);
  }
  expect(await ordemAtual(voltaId, nuvem)).toEqual(await ordemAtual(voltaId));
  const checkins = (banco: BancoTeste) => banco.db.select({ id: inscricoes.id, em: inscricoes.check_in_cancha_em }).from(inscricoes).orderBy(asc(inscricoes.id));
  expect(await checkins(nuvem)).toEqual(await checkins(local));
  const auditorias = (banco: BancoTeste) => banco.db.select().from(audit_logs).where(inArray(audit_logs.acao, ["PULAR_INSCRICAO", "RECHAMAR_INSCRICAO"])).orderBy(asc(audit_logs.id));
  expect(await auditorias(nuvem)).toEqual(await auditorias(local));
  return eventos.map((evento) => evento.event_type);
}

it("pula e rechama equipes com auditoria, sem gerar WO, e mantém Hub e nuvem iguais", async () => {
  const { voltaId, equipes: [a, b, c, d] } = await sortear("Laço Dupla");
  if (!a || !b || !c || !d) throw new Error("Fila incompleta.");
  const alvo = (inscricao_id: string) => ({ volta_id: voltaId, inscricao_id, motivo });
  const socket = io(base, { auth: { token: tokens.NARRADOR }, transports: ["websocket"] });
  const avisos: unknown[] = [];
  try {
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("connect_error", reject); });
    expect(await socket.timeout(2000).emitWithAck("cancha:entrar", canchaId)).toEqual({ ok: true });
    socket.on("cancha:brete_atualizada", (aviso: unknown) => avisos.push(aviso));

    // Tela desatualizada não chama a equipe errada.
    expect((await naFila("chamar-proximo", { esperada: { volta_id: voltaId, inscricao_id: b } })).statusCode).toBe(409);
    const chamada = await naFila("chamar-proximo", { esperada: { volta_id: voltaId, inscricao_id: a } });
    expect(chamada.statusCode, chamada.body).toBe(200);
    expect((await cockpit()).fila[0]).toMatchObject({ inscricao_id: a, status: "NA_BRETE", descanso: null, pulo: null });

    const semToken = await hub.inject({ method: "POST", url: `/api/v1/canchas/${canchaId}/pular`, payload: { client_mutation_id: v7(), device_id: "cockpit", ...alvo(a) } });
    expect(semToken.statusCode).toBe(401);
    expect((await naFila("pular", alvo(a), tokens.SECRETARIA)).statusCode).toBe(403);
    expect((await naFila("pular", alvo(a), hub.jwt.sign({ sub: outroNarrador, tenant_id: outroTenant }))).statusCode).toBe(404);
    expect((await naFila("pular", { volta_id: voltaId, inscricao_id: a })).statusCode).toBe(422);
    expect((await naFila("pular", { ...alvo(a), motivo: "  " })).statusCode).toBe(422);
    expect((await naFila("pular", { ...alvo(a), volta_id: v7() })).statusCode).toBe(409);
    expect((await naFila("rechamar", alvo(a))).statusCode).toBe(409);

    // Dois narradores apertam juntos: só um pulo vale e a equipe seguinte não é pulada por engano.
    const pedido = { client_mutation_id: v7(), ...alvo(a) };
    const [primeiro, segundo] = await Promise.all([naFila("pular", pedido), naFila("pular", alvo(a), tokens.JUIZ)]);
    expect([primeiro.statusCode, segundo.statusCode].sort()).toEqual([200, 409]);
    const pulo = primeiro.statusCode === 200 ? primeiro : segundo;
    expect(pulo.json()).toMatchObject({ inscricao_id: a, estava_na_brete: true, motivo, proxima: { inscricao_id: b } });
    if (primeiro.statusCode === 200) expect((await naFila("pular", pedido)).json()).toEqual(primeiro.json());
    expect((await naFila("pular", { ...pedido, inscricao_id: b, client_mutation_id: (await local.db.select().from(local_event_store).orderBy(asc(local_event_store.seq))).at(-1)?.client_mutation_id })).statusCode).toBe(409);
    expect((await ordemAtual(voltaId)).map((item) => item.status)).toEqual(["PULADO", "NA_BRETE", "AGUARDANDO", "AGUARDANDO"]);

    // Pular não é resultado: nenhuma armada, nenhum WO e nenhuma presença atestada.
    expect(await local.db.select().from(julgamentos).where(eq(julgamentos.volta_id, voltaId))).toHaveLength(0);
    const presencas = await local.db.select().from(inscricoes).where(inArray(inscricoes.id, [a, b]));
    expect(presencas.find((item) => item.id === a)?.check_in_cancha_em).toBeNull();
    expect(presencas.find((item) => item.id === b)?.check_in_cancha_em).toBe(pulo.json().pulado_em);
    const [auditoria] = await local.db.select().from(audit_logs).where(eq(audit_logs.id, pulo.json().audit_id));
    expect(auditoria).toMatchObject({ acao: "PULAR_INSCRICAO", registro_id: pulo.json().ordem_id, motivo, pin_verificado: 0 });
    expect(JSON.parse(auditoria?.valor_anterior_json ?? "{}")).toMatchObject({ status: "NA_BRETE", check_in_cancha_em: chamada.json().chamado_em });

    // Uma equipe ainda na mangueira pode ser pulada sem mexer na brete.
    expect((await naFila("pular", alvo(c))).json()).toMatchObject({ estava_na_brete: false, proxima: null });
    let retrato = await cockpit();
    expect(retrato.fila.map((item) => item.status)).toEqual(["PULADO", "NA_BRETE", "PULADO", "AGUARDANDO"]);
    expect(retrato.fila[0]).toMatchObject({ pulo: { motivo, pulado_em: pulo.json().pulado_em }, ponteiro: null });
    const [membroDeC] = await local.db.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, c)).orderBy(asc(inscricao_membros.ordem_na_equipe));
    expect((await post(`canchas/${canchaId}/julgamentos`, tokens.JUIZ, { client_mutation_id: v7(), volta_id: voltaId, inscricao_id: c, competidor_id: membroDeC?.competidor_id, numero_tentativa: 1, resultado_binario: "WO", device_id: "tablet", occurred_at: new Date().toISOString() })).statusCode).toBe(409);

    // O pulo anterior de outra equipe não impede o desfazer do jurado na janela de cinco segundos.
    expect((await desfazer(await laçar(voltaId, b))).statusCode).toBe(200);
    expect((await ordemAtual(voltaId)).map((item) => item.status)).toEqual(["PULADO", "NA_BRETE", "PULADO", "AGUARDANDO"]);
    expect((await naFila("pular", alvo(b))).json()).toMatchObject({ erro: "A equipe já tem armada lançada nesta volta. O jurado precisa concluir a equipe." });
    retrato = await cockpit();
    expect(retrato.ultimo_lancamento).toMatchObject({ inscricao_id: b, situacao: "DESFEITO", resultado_binario: "POSITIVA", positivas_equipe: 1 });
    expect(retrato.insight).toBe("Laçador 2 de 2 na brete. Se laçar agora, fecha a volta com 100%.");

    // Rechamada volta para a posição do sorteio e entra logo depois de quem está na brete.
    expect((await naFila("rechamar", { ...alvo(a), motivo: "Equipe se apresentou" })).json()).toMatchObject({ situacao: "AGUARDANDO" });
    const [, segundoDeB] = await local.db.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, b)).orderBy(asc(inscricao_membros.ordem_na_equipe));
    const fecharB = await post(`canchas/${canchaId}/julgamentos`, tokens.JUIZ, { client_mutation_id: v7(), volta_id: voltaId, inscricao_id: b, competidor_id: segundoDeB?.competidor_id, numero_tentativa: 1, resultado_binario: "NEGATIVA", device_id: "tablet", occurred_at: new Date().toISOString() });
    expect(fecharB.json()).toMatchObject({ proxima_inscricao_id: a });
    // A equipe rechamada também pode ter a última armada desfeita, embora equipes posteriores já tenham concluído.
    expect((await desfazer(await laçar(voltaId, a))).statusCode).toBe(200);
    const [, segundoDeA] = await local.db.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, a)).orderBy(asc(inscricao_membros.ordem_na_equipe));
    expect((await post(`canchas/${canchaId}/julgamentos`, tokens.JUIZ, { client_mutation_id: v7(), volta_id: voltaId, inscricao_id: a, competidor_id: segundoDeA?.competidor_id, numero_tentativa: 1, resultado_binario: "POSITIVA", device_id: "tablet", occurred_at: new Date().toISOString() })).json()).toMatchObject({ proxima_inscricao_id: d });
    await laçar(voltaId, d);

    // Com uma equipe pulada, a volta não fica pronta para homologar.
    const previa = () => hub.inject({ method: "GET", url: `/api/v1/canchas/${canchaId}/voltas/${voltaId}/previa-homologacao`, headers: { authorization: `Bearer ${tokens.DIRETOR_CAMPEIRO}` } });
    expect((await previa()).json()).toMatchObject({ pronta_para_conferencia: false });
    const contingencia = await hub.inject({ method: "GET", url: `/api/v1/canchas/${canchaId}/contingencia/export?formato=csv`, headers: { authorization: `Bearer ${tokens.NARRADOR}` } });
    expect(contingencia.statusCode).toBe(200);
    expect(contingencia.body).toContain("Pulado");
    expect((await naFila("chamar-proximo")).json()).toMatchObject({ erro: "Não há inscrição disponível para chamar." });
    // Sem ninguém aguardando, a rechamada leva a equipe direto à brete e carimba a presença.
    const direta = await naFila("rechamar", { ...alvo(c), motivo: "Equipe se apresentou" });
    expect(direta.json()).toMatchObject({ situacao: "NA_BRETE" });
    expect(await local.db.select().from(inscricoes).where(eq(inscricoes.id, c))).toMatchObject([{ check_in_cancha_em: direta.json().rechamada_em }]);
    await laçar(voltaId, c);
    expect((await previa()).json()).toMatchObject({ pronta_para_conferencia: true });
    // Toda mudança da brete chega à sala: chamada, pulo, rechamada, armada do jurado e desfazer.
    await vi.waitFor(() => expect(avisos).toHaveLength(17), 2000);
  } finally { socket.close(); }

  const bretes = avisos.map((aviso) => { const { inscricao } = breteAtualizadaSchema.parse(aviso); return inscricao && [inscricao.id, inscricao.membro_atual]; });
  expect(bretes).toEqual([[a, 1], [b, 1], [b, 1], [b, 2], [d, 1], [b, 2], [b, 2], [a, 1], [a, 2], [d, 1], [a, 2], [d, 1], [d, 2], null, [c, 1], [c, 2], null]);
  expect(JSON.stringify(avisos)).not.toMatch(/cpf|telefone|nascimento|responsavel|resultado/i);
  const eventos = await conferirEspelho(voltaId);
  expect(eventos.filter((tipo) => tipo === "INSCRICAO_PULADA_FILA")).toHaveLength(2);
  expect(eventos.filter((tipo) => tipo === "INSCRICAO_RECHAMADA_FILA")).toHaveLength(2);
}, 40_000);

it("encaixa a pré-fila com integrante na vez e avisa quando o pulo reduz o descanso", async () => {
  const [modalidade] = await local.db.select().from(modalidades).where(eq(modalidades.nome, "Tiro de Laço Individual"));
  if (!modalidade) throw new Error("Modalidade ausente.");
  const { voltaId, equipes } = await sortear("Tiro de Laço Individual");
  const [a, b, c, d] = equipes;
  if (!a || !b || !c || !d) throw new Error("Fila incompleta.");
  expect((await naFila("chamar-proximo")).statusCode).toBe(200);
  const caixa = await post("financeiro/caixa/abrir", tokens.SECRETARIA, { client_mutation_id: v7(), rodeio_id: rodeioId, device_id: "balcao", saldo_inicial_centavos: 0 });
  const encaixe = await post(`rodeios/${rodeioId}/inscricoes/turbo`, tokens.SECRETARIA, { client_mutation_id: v7(), codigo_curto: "M4P9", sessao_caixa_id: caixa.json().sessao_id, device_id: "balcao", metodo: "PIX" });
  expect(encaixe.statusCode, encaixe.body).toBe(201);
  const e: string = encaixe.json().inscricao_id;
  expect(encaixe.json()).toMatchObject({ posicao: 5 });

  // O mesmo cavalo em A e C só é problema se B, que garantia o intervalo, for pulada.
  await local.db.update(modalidades).set({ intervalo_minimo_descanso: 1 }).where(eq(modalidades.id, modalidade.id));
  await local.db.update(inscricao_membros).set({ chave_cavalo_compartilhado: "baio" }).where(inArray(inscricao_membros.inscricao_id, [a, c]));
  const descansoDe = async (id: string) => (await cockpit()).fila.find((item) => item.inscricao_id === id)?.descanso;
  expect(await descansoDe(c)).toEqual({ equipes_de_intervalo: 1, insuficiente: false });
  expect((await naFila("pular", { volta_id: voltaId, inscricao_id: b, motivo })).statusCode).toBe(200);
  expect(await descansoDe(c)).toEqual({ equipes_de_intervalo: 0, insuficiente: true });

  const retrato = await cockpit();
  expect(retrato).toMatchObject({ cancha_nome: expect.any(String), descanso_minimo: 1, volta: { modalidade_nome: "Tiro de Laço Individual" } });
  const [cadastro] = await local.db.select().from(competidores).innerJoin(inscricao_membros, eq(inscricao_membros.competidor_id, competidores.id)).where(eq(inscricao_membros.inscricao_id, a));
  expect(retrato.fila[0]?.membros[0]?.entidade?.nome).toEqual(expect.any(String));
  expect(JSON.stringify(retrato)).not.toContain(cadastro?.competidores.cpf);
  expect(JSON.stringify(retrato)).not.toMatch(/cpf|telefone|nascimento|responsavel|baio/i);

  await laçar(voltaId, a); await laçar(voltaId, c);
  await laçar(voltaId, d);
  expect((await cockpit()).fila.find((item) => item.inscricao_id === e)).toMatchObject({ status: "NA_BRETE", ponteiro: { ordem_membro: 1 } });
  await laçar(voltaId, e);
}, 40_000);
