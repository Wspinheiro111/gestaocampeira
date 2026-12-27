import { and, asc, eq } from "drizzle-orm";
import { v7 } from "uuid";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { io } from "socket.io-client";
import { armadasVoltaSchema, auditoriaRodeioSchema, estadoNarradorSchema, painelRodeioSchema, retratoTelaoSchema } from "@gestao-campeira/contracts";
import { audit_logs, inscricoes, julgamentos, local_event_store } from "@gestao-campeira/db";
import { prepararBancos } from "./apoio-bancos.js";
import { CANCHA, INDIVIDUAL, iniciarOperacao, prepararFinais, RODEIO } from "./apoio-operacao.js";
import type { Operacao } from "./apoio-operacao.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
beforeAll(async () => { modelo = await prepararBancos("wo", { "cloud.db": "demonstracao", "hub.db": "vazio" }); });
afterAll(async () => { await modelo.apagar(); });

const MOTIVO = "Equipe chamada três vezes e não se apresentou";
const pular = (op: Operacao, volta_id: string, inscricao_id: string) => op.post(`canchas/${CANCHA}/pular`, "NARRADOR", { client_mutation_id: v7(), device_id: "cockpit", volta_id, inscricao_id, motivo: "Não se apresentou na brete" });
/** Assinaturas como a comissão faz. O endereço varia para o limite de tentativas de PIN não interferir no cenário. */
let assinaturas = 0;
function assinar(op: Operacao, acao: string, papel: "JUIZ_CHEFE" | "DIRETOR_CAMPEIRO" | "JUIZ" | "NARRADOR" | "PATRAO", dados: object) {
  assinaturas++;
  return op.hub.inject({ method: "POST", url: `/api/v1/canchas/${CANCHA}/${acao}`, remoteAddress: `10.2.${Math.floor(assinaturas / 200)}.${assinaturas % 200 + 1}`, headers: { authorization: `Bearer ${op.tokens[papel]}` },
    payload: { client_mutation_id: v7(), device_id: "comissao", pin: papel === "DIRETOR_CAMPEIRO" ? "222222" : "333333", ...dados } });
}
const declarar = (op: Operacao, volta_id: string, inscricao_id: string, papel: Parameters<typeof assinar>[2] = "JUIZ_CHEFE", extra: object = {}) => assinar(op, "declarar-wo", papel, { volta_id, inscricao_id, motivo: MOTIVO, ...extra });
const previa = async (op: Operacao, volta: string) => (await op.get(`canchas/${CANCHA}/voltas/${volta}/previa-homologacao`, "DIRETOR_CAMPEIRO")).json();
const armadas = async (op: Operacao, volta: string) => armadasVoltaSchema.parse((await op.get(`canchas/${CANCHA}/voltas/${volta}/armadas`, "JUIZ_CHEFE")).json());
const daEquipe = (op: Operacao, volta: string, inscricao: string, banco = op.local) => banco.db.select().from(julgamentos).where(and(eq(julgamentos.volta_id, volta), eq(julgamentos.inscricao_id, inscricao))).orderBy(asc(julgamentos.id));
const telao = async (op: Operacao, api = op.hub) => retratoTelaoSchema.parse((await api.inject({ method: "GET", url: `/api/v1/telao/${RODEIO}/${CANCHA}` })).json());

it("só fecha a volta com equipe pulada depois que a comissão assina o W.O. com PIN e motivo", async () => {
  const op = await iniciarOperacao(modelo, (db) => prepararFinais(db, 3));
  const base = await op.hub.listen({ host: "127.0.0.1", port: 0 });
  const socket = io(base, { auth: { token: op.tokens.NARRADOR }, transports: ["websocket"] });
  const placar: unknown[] = [];
  try {
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("connect_error", reject); });
    expect(await socket.timeout(2000).emitWithAck("cancha:entrar", CANCHA)).toEqual({ ok: true });
    socket.on("midia:placar_atualizado", (dados: unknown) => placar.push(dados));

    const volta = await op.sortear(INDIVIDUAL), [a, b, c] = (await op.ordem(volta)).map(({ inscricao_id }) => inscricao_id);
    if (!a || !b || !c) throw new Error("Fila incompleta.");
    await op.chamarPrimeira();
    // Equipe que não foi pulada não perde por W.O., nem com assinatura.
    expect((await declarar(op, volta, a)).statusCode).toBe(409);
    expect((await pular(op, volta, a)).statusCode).toBe(200);
    const deB = await op.julgar(volta, b, "POSITIVA");
    // Decidir a ausente não fecha a janela de cinco segundos do jurado para a equipe que laçou.
    const declaracao = { client_mutation_id: v7(), volta_id: volta, inscricao_id: a, motivo: MOTIVO };

    for (const [papel, codigo] of [["NARRADOR", 403], ["JUIZ", 403], ["PATRAO", 403]] as const) expect((await declarar(op, volta, a, papel)).statusCode).toBe(codigo);
    const recusas: [object, number][] = [[{ motivo: "curto" }, 422], [{ pin: undefined }, 422], [{ pin: "999999" }, 403], [{ pin: "222222" }, 403], [{ volta_id: v7() }, 409], [{ inscricao_id: v7() }, 409]];
    for (const [extra, codigo] of recusas) expect((await declarar(op, volta, a, "JUIZ_CHEFE", extra)).statusCode, JSON.stringify(extra)).toBe(codigo);
    expect((await op.hub.inject({ method: "POST", url: `/api/v1/canchas/${CANCHA}/declarar-wo`, remoteAddress: "10.3.0.1", payload: { ...declaracao, device_id: "comissao", pin: "333333" } })).statusCode).toBe(401);
    expect(await daEquipe(op, volta, a)).toEqual([]);

    const [assinado, simultaneo] = await Promise.all([assinar(op, "declarar-wo", "JUIZ_CHEFE", declaracao), declarar(op, volta, a, "DIRETOR_CAMPEIRO")]);
    expect([assinado.statusCode, simultaneo.statusCode].sort()).toEqual([200, 409]);
    const valida = assinado.statusCode === 200 ? assinado : simultaneo;
    expect(valida.json()).toMatchObject({ volta_id: volta, inscricao_id: a, armadas: 1 });
    if (assinado.statusCode === 200) {
      expect((await assinar(op, "declarar-wo", "JUIZ_CHEFE", declaracao)).json()).toEqual(assinado.json());
      expect((await assinar(op, "declarar-wo", "JUIZ_CHEFE", { ...declaracao, motivo: `${MOTIVO}.` })).statusCode).toBe(409);
    }
    const [wo, ...sobra] = await daEquipe(op, volta, a);
    expect(sobra).toEqual([]);
    expect(wo).toMatchObject({ resultado_binario: "WO", numero_tentativa: 1, is_superseded: 0, conflict_review_required: 0 });
    expect((await op.ordem(volta)).map(({ status }) => status)).toEqual(["CONCLUIDO", "CONCLUIDO", "NA_BRETE"]);
    expect((await op.ordem(volta))[0]).toMatchObject({ chamado_em: null, concluido_em: valida.json().declarado_em });
    const [presenca] = await op.local.db.select().from(inscricoes).where(eq(inscricoes.id, a));
    expect(presenca?.check_in_cancha_em).toBeNull();

    // Na tela pública o W.O. sai na hora, sem esperar o intervalo de conferência, e não vira "última armada".
    await vi.waitFor(() => expect(placar).toContainEqual({ seq: expect.any(Number), julgamento_id: wo?.id, volta_id: volta, inscricao_id: a, resultado_binario: "WO" }), 1000);
    const publico = await telao(op);
    expect(publico.classificacao.find(({ equipe }) => equipe.inscricao_id === a)).toMatchObject({ positivas: 0, armadas_feitas: 1, wo: true });
    expect(publico.ultimas.some(({ resultado }) => resultado === "WO")).toBe(false);
    const retomada = await op.get(`canchas/${CANCHA}/placar`, "NARRADOR");
    expect(retomada.json(), retomada.body).toMatchObject({ legados_sem_prazo: 0, publicados: expect.arrayContaining([expect.objectContaining({ julgamento_id: wo?.id, resultado_binario: "WO" })]) });
    const cockpit = estadoNarradorSchema.parse((await op.get(`canchas/${CANCHA}/estado-narrador`, "NARRADOR")).json());
    expect(cockpit.ultimo_lancamento).toMatchObject({ julgamento_id: deB, inscricao_id: b });
    expect(cockpit.fila[0]).toMatchObject({ status: "CONCLUIDO", pulo: null, armadas: [{ resultado_binario: "WO" }] });

    // O dedo errado do jurado em B ainda pode ser desfeito; o W.O. só muda por revisão assinada.
    expect((await op.post(`canchas/${CANCHA}/julgamentos/${deB}/desfazer`, "JUIZ", { client_mutation_id: v7(), device_id: "tablet" })).statusCode).toBe(200);
    await op.julgar(volta, b, "POSITIVA");
    expect((await op.post(`canchas/${CANCHA}/julgamentos/${wo?.id}/desfazer`, "JUIZ", { client_mutation_id: v7(), device_id: "comissao" })).statusCode).toBe(409);
    expect((await op.post(`canchas/${CANCHA}/rechamar`, "NARRADOR", { client_mutation_id: v7(), device_id: "cockpit", volta_id: volta, inscricao_id: a, motivo: "Equipe apareceu" })).statusCode).toBe(409);

    // A última equipe também é pulada: enquanto não houver decisão, a volta não fica pronta.
    expect((await pular(op, volta, c)).statusCode).toBe(200);
    expect(await previa(op, volta)).toMatchObject({ pronta_para_conferencia: false });
    expect(await armadas(op, volta)).toMatchObject({ equipes: [{ inscricao_id: a, pulo: null, wo: { motivo: MOTIVO, em: valida.json().declarado_em, responsavel: expect.any(String) } }, { pulo: null, wo: null }, { inscricao_id: c, wo: null, pulo: { motivo: "Não se apresentou na brete" } }] });
    const segunda = await declarar(op, volta, c, "DIRETOR_CAMPEIRO");
    expect(segunda.statusCode, segunda.body).toBe(200);
    expect(await previa(op, volta)).toMatchObject({ pronta_para_conferencia: true, resultados: expect.arrayContaining([expect.objectContaining({ inscricao_id: a, forca_sugerida: "B", positivas: 0 }), expect.objectContaining({ inscricao_id: b, forca_sugerida: "A", positivas: 1 })]) });
    const painel = painelRodeioSchema.parse((await op.get(`rodeios/${RODEIO}/painel`, "JUIZ_CHEFE")).json());
    expect(painel.provas.find(({ modalidade_id }) => modalidade_id === INDIVIDUAL)?.voltas[0]).toMatchObject({ equipes: 3, concluidas: 3, puladas: 0 });
    expect(auditoriaRodeioSchema.parse((await op.get(`rodeios/${RODEIO}/auditoria?grupo=PROVA`, "PATRAO")).json()).registros.filter(({ acao }) => acao === "DECLARAR_WO")).toMatchObject([{ titulo: "W.O. assinado pela comissão", com_pin: true, motivo: MOTIVO }, { com_pin: true }]);

    // O espelho refaz a decisão: evento de outro papel, com armada a menos ou com outra casa não entra.
    for (const evento of await op.pendentes()) {
      if (evento.event_type === "INSCRICAO_WO_PIN") {
        const [armada] = Array.isArray(evento.payload.armadas) ? evento.payload.armadas : [];
        for (const armadasTrocadas of [[], [{ ...armada, numero_tentativa: 2 }], [armada, { ...armada, id: v7(), client_mutation_id: v7(), numero_tentativa: 2 }]]) {
          expect([409, 422]).toContain((await op.enviar([{ ...evento, payload: { ...evento.payload, armadas: armadasTrocadas } }])).statusCode);
        }
        const [narrador] = await op.local.db.select({ id: local_event_store.actor_user_id }).from(local_event_store).where(eq(local_event_store.event_type, "INSCRICAO_PULADA_FILA"));
        expect((await op.enviar([{ ...evento, actor_user_id: narrador?.id }])).statusCode).toBe(409);
      }
      const resposta = await op.enviar([evento]);
      expect(resposta.statusCode, `${evento.event_type}: ${resposta.body}`).toBe(200);
    }
    expect(await op.sincronizar()).toContain("INSCRICAO_WO_PIN");
    expect(await op.retrato(op.nuvem)).toEqual(await op.retrato(op.local));
    expect(await daEquipe(op, volta, a, op.nuvem)).toEqual(await daEquipe(op, volta, a));
    const naNuvem = await telao(op, op.cloud);
    expect(naNuvem.classificacao.find(({ equipe }) => equipe.inscricao_id === a)).toMatchObject({ positivas: 0, wo: true });

    expect((await op.homologar(volta)).statusCode).toBe(200);
    expect((await op.sincronizar()).at(-1)).toBe("VOLTA_HOMOLOGADA_PIN");
  } finally { socket.close(); await op.encerrar(); }
}, 120_000);

it("corrige W.O. assinado por engano revisando a armada e deixa o juiz chefe chamar a equipe de novo", async () => {
  const op = await iniciarOperacao(modelo, (db) => prepararFinais(db, 3, { armadas_por_volta: 2, forcas: [{ nome: "A", min_armadas: 1, max_armadas: 2 }, { nome: "B", min_armadas: 0, max_armadas: 0 }] }));
  try {
    const volta = await op.sortear(INDIVIDUAL), [a, b] = (await op.ordem(volta)).map(({ inscricao_id }) => inscricao_id);
    if (!a || !b) throw new Error("Fila incompleta.");
    await op.chamarPrimeira();
    // A equipe laçou, o jurado desfez e ela saiu da brete: a armada desfeita continua no histórico e aponta para o W.O.
    const desfeita = await op.julgar(volta, a, "POSITIVA");
    expect((await op.post(`canchas/${CANCHA}/julgamentos/${desfeita}/desfazer`, "JUIZ", { client_mutation_id: v7(), device_id: "tablet" })).statusCode).toBe(200);
    expect((await pular(op, volta, a)).statusCode).toBe(200);
    expect((await pular(op, volta, b)).statusCode).toBe(200);

    // Sem precisar do narrador, o juiz chefe dá outra chance à equipe B.
    const denovo = await op.post(`canchas/${CANCHA}/rechamar`, "JUIZ_CHEFE", { client_mutation_id: v7(), device_id: "comissao", volta_id: volta, inscricao_id: b, motivo: "Cavalo trocado com aviso à comissão" });
    expect(denovo.statusCode, denovo.body).toBe(200);
    expect((await op.post(`canchas/${CANCHA}/pular`, "JUIZ_CHEFE", { client_mutation_id: v7(), device_id: "comissao", volta_id: volta, inscricao_id: b, motivo: "Não se apresentou" })).statusCode).toBe(403);

    expect((await declarar(op, volta, a)).json()).toMatchObject({ armadas: 2 });
    const historico = await daEquipe(op, volta, a), ativas = historico.filter(({ is_superseded }) => is_superseded === 0);
    expect(ativas.map(({ resultado_binario, numero_tentativa }) => [resultado_binario, numero_tentativa])).toEqual([["WO", 1], ["WO", 2]]);
    expect(historico.find(({ id }) => id === desfeita)).toMatchObject({ resultado_binario: "POSITIVA", is_superseded: 1, superseded_by: ativas[0]?.id });

    // Repetição devolveria a equipe à brete. A comissão registra o resultado de cada armada.
    const revisar = (resultado_binario: string) => assinar(op, `julgamentos/${ativas[0]?.id}/revisar`, "JUIZ_CHEFE", { resultado_binario, motivo: "Vídeo mostra a armada da equipe" });
    const repetir = await revisar("REPETICAO");
    expect(repetir.statusCode).toBe(409);
    expect(repetir.json().erro).toContain("saiu por W.O.");
    const corrigida = await revisar("POSITIVA");
    expect(corrigida.statusCode, corrigida.body).toBe(200);
    const linha = (await telao(op)).classificacao.find(({ equipe }) => equipe.inscricao_id === a);
    expect(linha).toMatchObject({ positivas: 1, armadas_feitas: 2, wo: false });
    expect((await armadas(op, volta)).equipes[0]).toMatchObject({ wo: { motivo: MOTIVO }, integrantes: [{ armadas: [{ resultado: "POSITIVA", revisada: true }, { resultado: "WO", revisada: false }] }] });

    await op.sincronizar();
    expect(await op.retrato(op.nuvem)).toEqual(await op.retrato(op.local));
    expect(await daEquipe(op, volta, a, op.nuvem)).toEqual(await daEquipe(op, volta, a));
    const acoes = (banco = op.local) => banco.db.select({ id: audit_logs.id, acao: audit_logs.acao }).from(audit_logs).where(eq(audit_logs.entidade_alvo, "ordem_chamada")).orderBy(asc(audit_logs.id));
    expect((await acoes()).map(({ acao }) => acao)).toEqual(["PULAR_INSCRICAO", "PULAR_INSCRICAO", "RECHAMAR_INSCRICAO", "DECLARAR_WO"]);
    expect(await acoes(op.nuvem)).toEqual(await acoes());
  } finally { await op.encerrar(); }
}, 90_000);

it("elimina a equipe ausente na eliminação direta, como em qualquer volta zerada", async () => {
  const op = await iniciarOperacao(modelo, (db) => prepararFinais(db, 3, { modo_avaliacao: "ELIMINACAO_DIRETA", forcas: [], eliminacao_direta: { min_armadas_por_volta_para_seguir: 1, volta_corte_recompra: 1 } }));
  try {
    const volta = await op.sortear(INDIVIDUAL), [a, b, c] = (await op.ordem(volta)).map(({ inscricao_id }) => inscricao_id);
    if (!a || !b || !c) throw new Error("Fila incompleta.");
    await op.chamarPrimeira();
    expect((await pular(op, volta, a)).statusCode).toBe(200);
    await op.julgar(volta, b, "POSITIVA"); await op.julgar(volta, c, "POSITIVA");
    expect((await declarar(op, volta, a)).statusCode).toBe(200);
    const eliminadas = async (banco = op.local) => (await banco.db.select({ id: inscricoes.id }).from(inscricoes).where(eq(inscricoes.eliminado, 1))).map(({ id }) => id);
    expect(await eliminadas()).toEqual([a]);
    await op.sincronizar();
    expect(await eliminadas(op.nuvem)).toEqual([a]);
  } finally { await op.encerrar(); }
}, 90_000);
