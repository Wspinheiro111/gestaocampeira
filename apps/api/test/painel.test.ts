import { eq } from "drizzle-orm";
import { v7 } from "uuid";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ACOES_AUDITORIA, armadasVoltaSchema, auditoriaRodeioSchema, painelRodeioSchema } from "@gestao-campeira/contracts";
import { audit_logs, competidores, julgamentos, usuarios } from "@gestao-campeira/db";
import { compararRegistros } from "../src/rodeios/auditoria.js";
import { prepararBancos } from "./apoio-bancos.js";
import { CANCHA, INDIVIDUAL, iniciarOperacao, prepararFinais, RODEIO, TENANT } from "./apoio-operacao.js";
import type { Operacao } from "./apoio-operacao.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
beforeAll(async () => { modelo = await prepararBancos("painel", { "cloud.db": "demonstracao", "hub.db": "vazio" }); });
afterAll(async () => { await modelo.apagar(); });

const caminhoPainel = `rodeios/${RODEIO}/painel`;
async function lerPainel(operacao: Operacao) {
  const resposta = await operacao.get(caminhoPainel, "DIRETOR_CAMPEIRO");
  expect(resposta.statusCode, resposta.body).toBe(200);
  const painel = painelRodeioSchema.parse(resposta.json());
  const prova = painel.provas.find(({ modalidade_id }) => modalidade_id === INDIVIDUAL);
  if (!prova) throw new Error("Prova ausente no painel.");
  return { painel, prova };
}

it("acompanha a prova do sorteio à premiação e mostra a mesma coisa na nuvem depois da sincronização", async () => {
  let equipes: string[] = [];
  const operacao = await iniciarOperacao(modelo, async (db) => { equipes = await prepararFinais(db, 3); });
  const [primeira, segunda, terceira] = equipes;
  if (!primeira || !segunda || !terceira) throw new Error("Faltam equipes.");
  try {
    const antes = await lerPainel(operacao);
    expect(antes.painel).toMatchObject({ fonte: "HUB", rodeio: { status: "EM_ANDAMENTO" }, sincronizacao: { modo: "OFFLINE" } });
    expect(antes.prova).toMatchObject({ inscricoes: 3, permite_racha: true, porteira_aberta: true, pagamentos_a_decidir: 0, voltas: [] });

    const voltaId = await operacao.sortear(INDIVIDUAL);
    await operacao.correrVolta(voltaId, { [primeira]: "POSITIVA", [segunda]: "POSITIVA" }, 2);
    const correndo = await lerPainel(operacao);
    expect(correndo.painel.canchas.find(({ id }) => id === CANCHA)?.volta_ativa_id).toBe(voltaId);
    expect(correndo.prova.voltas).toMatchObject([{ id: voltaId, status: "EM_ANDAMENTO", equipes: 3, concluidas: 2, desfecho: null, homologada_por: null }]);

    // Um tablet que ficou sem rede manda resultado diferente para a mesma armada: a comissão precisa enxergar qual é.
    const [divergente] = await operacao.ordem(voltaId);
    if (!divergente) throw new Error("Ordem ausente.");
    const [integrante] = await operacao.integrantes(divergente.inscricao_id);
    const [registrada] = await operacao.local.db.select().from(julgamentos).where(eq(julgamentos.inscricao_id, divergente.inscricao_id));
    if (!integrante || !registrada) throw new Error("Armada ausente.");
    const oposto = registrada.resultado_binario === "POSITIVA" ? "NEGATIVA" : "POSITIVA";
    const conflito = await operacao.post(`canchas/${CANCHA}/julgamentos`, "JUIZ", { client_mutation_id: v7(), volta_id: voltaId, inscricao_id: divergente.inscricao_id, competidor_id: integrante.competidor_id, numero_tentativa: 1, resultado_binario: oposto, device_id: "outro-tablet", occurred_at: new Date().toISOString() });
    expect(conflito.json(), conflito.body).toMatchObject({ conflito: true, julgamento_ativo_id: registrada.id });
    expect((await lerPainel(operacao)).prova.voltas[0]?.conflitos).toBe(1);
    const caminhoArmadas = `canchas/${CANCHA}/voltas/${voltaId}/armadas`;
    const lerArmadas = async () => armadasVoltaSchema.parse((await operacao.get(caminhoArmadas, "JUIZ_CHEFE")).json());
    const comConflito = await lerArmadas();
    const armada = comConflito.equipes[0]?.integrantes[0]?.armadas[0];
    expect(comConflito.revisavel).toBe(true);
    expect(armada).toMatchObject({ julgamento_id: registrada.id, numero: 1, revisada: false, resultado: registrada.resultado_binario, conflitos: [{ resultado: oposto }] });
    expect((await operacao.get(caminhoArmadas, "NARRADOR")).statusCode).toBe(403);
    const revisao = await operacao.post(`canchas/${CANCHA}/julgamentos/${armada?.conflitos[0]?.julgamento_id}/revisar`, "JUIZ_CHEFE",
      { client_mutation_id: v7(), device_id: "painel", pin: "333333", resultado_binario: registrada.resultado_binario, motivo: "Conferido com o juiz de cancha" });
    expect(revisao.statusCode, revisao.body).toBe(200);
    expect((await lerArmadas()).equipes[0]?.integrantes[0]?.armadas).toMatchObject([{ resultado: registrada.resultado_binario, revisada: true, conflitos: [] }]);

    const ultima = (await operacao.ordem(voltaId)).at(-1);
    if (!ultima) throw new Error("Ordem ausente.");
    await operacao.julgar(voltaId, ultima.inscricao_id, ultima.inscricao_id === terceira ? "NEGATIVA" : "POSITIVA");
    const assinada = await operacao.homologar(voltaId);
    expect(assinada.statusCode, assinada.body).toBe(200);
    const finais = await lerPainel(operacao);
    expect(finais.prova.voltas[0]).toMatchObject({ status: "HOMOLOGADA", desfecho: null, homologada_por: expect.any(String) });
    // Antes do sorteio da final, conta quem a comissão classificou para aquela força.
    expect(finais.prova.voltas.slice(1).map(({ forca, status, equipes: quantas }) => [forca, status, quantas])).toEqual([["A", "PENDENTE", 2], ["B", "PENDENTE", 1]]);

    const forcaB = finais.prova.voltas.find(({ forca }) => forca === "B");
    if (!forcaB) throw new Error("Final ausente.");
    const campea = await operacao.homologar(forcaB.id, { decisao_comissao: "DECLARAR_CAMPEA" });
    expect(campea.statusCode, campea.body).toBe(200);
    expect((await lerPainel(operacao)).prova.voltas.at(-1)).toMatchObject({ forca: "B", desfecho: "CAMPEA", campea: { inscricao_id: terceira }, premio_assinado: false });
    const premio = await operacao.post(`canchas/${CANCHA}/voltas/${forcaB.id}/premiacao`, "DIRETOR_CAMPEIRO", { client_mutation_id: v7(), device_id: "painel", pin: "222222", motivo: "Premiação conferida pela comissão", colocacoes: [{ inscricao_id: terceira, colocacao: 1, valor_centavos: 10000 }] });
    expect(premio.statusCode, premio.body).toBe(200);
    expect((await lerPainel(operacao)).prova.voltas.at(-1)?.premio_assinado).toBe(true);

    await operacao.sincronizar();
    const login = await operacao.cloud.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: "patrao@sentinela.com.br", senha: "campeira123" } });
    const naNuvem = painelRodeioSchema.parse((await operacao.cloud.inject({ method: "GET", url: `/api/v1/${caminhoPainel}`, headers: { authorization: `Bearer ${login.json().token}` } })).json());
    const noHub = (await lerPainel(operacao)).painel;
    expect(naNuvem).toMatchObject({ fonte: "NUVEM", sincronizacao: null });
    expect({ canchas: naNuvem.canchas, provas: naNuvem.provas }).toEqual({ canchas: noHub.canchas, provas: noHub.provas });
    for (const papel of ["SECRETARIA", "NARRADOR", "JUIZ"] as const) expect((await operacao.get(caminhoPainel, papel)).statusCode).toBe(403);
    expect((await operacao.get(`rodeios/${v7()}/painel`, "PATRAO")).statusCode).toBe(404);
  } finally { await operacao.encerrar(); }
}, 90_000);

it("mostra a auditoria em páginas, com o alvo e o que mudou, sem dado pessoal", async () => {
  const operacao = await iniciarOperacao(modelo, async (db) => { await prepararFinais(db, 2); });
  try {
    const voltaId = await operacao.sortear(INDIVIDUAL);
    await operacao.correrVolta(voltaId, {});
    expect((await operacao.homologar(voltaId)).statusCode).toBe(200);
    const [patrao] = await operacao.local.db.select().from(usuarios).where(eq(usuarios.role, "PATRAO"));
    const [competidor] = await operacao.local.db.select().from(competidores);
    if (!patrao || !competidor) throw new Error("Fixture incompleta.");
    const base = { tenant_id: TENANT, rodeio_id: RODEIO, usuario_id: patrao.id, motivo: "Registro para o teste de leitura" };
    await operacao.local.db.insert(audit_logs).values(Array.from({ length: 5 }, (_, indice) => ({ ...base, id: v7(), entidade_alvo: "competidores", registro_id: competidor.id, acao: "CONFERIR_CADASTRO", created_at: "2026-01-01T12:00:00.000Z",
      valor_anterior_json: JSON.stringify({ cpf: competidor.cpf, telefone_whatsapp: "55999990000", cidade: "Ijuí" }), valor_novo_json: JSON.stringify({ cpf: competidor.cpf, telefone_whatsapp: `5599999000${indice + 1}`, cidade: "Santo Ângelo" }) })));

    const caminho = `rodeios/${RODEIO}/auditoria`, lidos = [], corpos = [];
    let antes: string | null = null;
    do {
      const resposta = await operacao.get(`${caminho}?limite=3${antes ? `&antes=${antes}` : ""}`, "PATRAO");
      expect(resposta.statusCode, resposta.body).toBe(200);
      const pagina = auditoriaRodeioSchema.parse(resposta.json());
      lidos.push(...pagina.registros); corpos.push(resposta.body); antes = pagina.proximo;
    } while (antes);
    const gravados = await operacao.local.db.select({ id: audit_logs.id }).from(audit_logs).where(eq(audit_logs.rodeio_id, RODEIO));
    expect(lidos.map(({ id }) => id).sort()).toEqual(gravados.map(({ id }) => id).sort());
    expect(lidos.map(({ em }) => em)).toEqual(lidos.map(({ em }) => em).sort().reverse());
    expect(lidos.find(({ acao }) => acao === "HOMOLOGAR_VOLTA")).toMatchObject({ titulo: "Volta homologada", grupo: "PROVA", com_pin: true, papel: "DIRETOR_CAMPEIRO", alvo: expect.stringContaining("1ª volta") });
    expect(lidos.find(({ acao }) => acao === "INICIAR_OPERACAO")).toMatchObject({ titulo: "Rodeio iniciado", com_pin: false });
    expect(lidos.find(({ acao }) => acao === "CONFERIR_CADASTRO")).toMatchObject({ alvo: "Competidor", mudancas: [
      { campo: "telefone_whatsapp", de: "dado pessoal protegido", para: "dado pessoal protegido" }, { campo: "cidade", de: "Ijuí", para: "Santo Ângelo" }] });
    expect(corpos.join("")).not.toContain("5599999");
    if (competidor.cpf) expect(corpos.join("")).not.toContain(competidor.cpf);

    const soProva = auditoriaRodeioSchema.parse((await operacao.get(`${caminho}?grupo=PROVA`, "DIRETOR_CAMPEIRO")).json());
    expect(new Set(soProva.registros.map(({ grupo }) => grupo))).toEqual(new Set(["PROVA"]));
    expect((await operacao.get(caminho, "JUIZ_CHEFE")).statusCode).toBe(403);
    expect((await operacao.get(`${caminho}?limite=500`, "PATRAO")).statusCode).toBe(422);
    expect((await operacao.get(`${caminho}?antes=${v7()}`, "PATRAO")).statusCode).toBe(404);
  } finally { await operacao.encerrar(); }
}, 90_000);

it("compara registros sem repetir o que ficou igual nem mostrar identificadores", () => {
  const id = v7();
  expect(compararRegistros(JSON.stringify({ nome: "C1", ativa: 1, cancha_id: id, regras: { voltas: 2, forcas: [{ nome: "A" }] } }), JSON.stringify({ nome: "C1", ativa: 0, cancha_id: v7(), regras: { voltas: 3, forcas: [{ nome: "A" }] } }))).toEqual({
    mudancas: [{ campo: "ativa", de: "1", para: "0" }, { campo: "regras.voltas", de: "2", para: "3" }], mudancas_omitidas: 0 });
  expect(compararRegistros(null, JSON.stringify({ nome: "x".repeat(400) })).mudancas[0]?.para).toHaveLength(161);
  expect(compararRegistros("{", null)).toEqual({ mudancas: [], mudancas_omitidas: 0 });
  expect(Object.values(ACOES_AUDITORIA).every(([, titulo]) => titulo.length > 0)).toBe(true);
});
