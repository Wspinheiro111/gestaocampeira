import { asc, eq, inArray } from "drizzle-orm";
import { hash } from "bcryptjs";
import { v7 } from "uuid";
import { previaBalcaoSchema, previaEncerramentoSchema } from "@gestao-campeira/contracts";
import { audit_logs, canchas, competidores, competidores_vinculos_hub, creditos_competidores, inscricao_membros, inscricoes, local_event_store, modalidades, openDatabase, rodeios, transacoes_financeiras, usuarios } from "@gestao-campeira/db";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";
import { prepararBancos } from "./apoio-bancos.js";
import { conversor, criarTesoureiro, pagarAntes, QUANDO, TESOUREIRO } from "./apoio-creditos.js";
import type { Pagas } from "./apoio-creditos.js";
import { CANCHA, DUELO, DUPLA, INDIVIDUAL, iniciarOperacao, prepararFinais, QUARTETO, RODEIO, TENANT } from "./apoio-operacao.js";
import type { Banco, Operacao } from "./apoio-operacao.js";
import { assinarTroca, copiarBanco, ligarComputador } from "./apoio-troca.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-segundo", { "cloud.db": "demonstracao", "hub.db": "vazio", "outro.db": "vazio" }); }, 40_000);
afterEach(async () => { await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());

const SEGUNDO = "018f7f11-0000-7000-8000-000000000003", CANCHA_NOVA = v7(), INDIVIDUAL_2 = v7(), DUPLA_2 = v7(), PRENDA_2 = v7(), DUELO_2 = v7();
const MARIA = { cpf: "52998224725", nome: "Maria Aparecida Rolim" };
const turbo = `rodeios/${SEGUNDO}/inscricoes/turbo`;
const impresso = (resposta: { json(): { comprovante_base64: string } }) => Buffer.from(resposta.json().comprovante_base64, "base64").toString("latin1");
const mandato = () => ({ client_mutation_id: v7(), device_id: "balcao" });

/** O rodeio seguinte da mesma entidade, cadastrado na nuvem com as próprias provas. */
async function montarSegundo(db: Banco["db"]): Promise<void> {
  await db.insert(canchas).values({ id: CANCHA_NOVA, tenant_id: TENANT, rodeio_id: SEGUNDO, nome: "Cancha Nova", codigo: "C1", created_at: QUANDO });
  for (const [id, origem, campos] of [[INDIVIDUAL_2, INDIVIDUAL, {}], [DUPLA_2, DUPLA, {}], [PRENDA_2, INDIVIDUAL, { nome: "Laço Prenda", valor_balcao_centavos: 4000 }], [DUELO_2, DUELO, { intervalo_minimo_descanso: 0 }]] as const) {
    const [copia] = await db.select().from(modalidades).where(eq(modalidades.id, origem));
    if (!copia) throw new Error("Modalidade ausente.");
    await db.insert(modalidades).values({ ...copia, id, rodeio_id: SEGUNDO, cancha_padrao_id: CANCHA_NOVA, ...campos });
  }
}
async function iniciarSegundo({ nuvem, iniciarNaNuvem }: Operacao): Promise<void> {
  await nuvem.db.update(rodeios).set({ status: "INSCRICOES_ABERTAS" }).where(eq(rodeios.id, SEGUNDO));
  await iniciarNaNuvem(SEGUNDO, { override: { pin: "111111", motivo: "Impressora reserva instalada" } });
}
const pessoasDe = async ({ integrantes, local }: Operacao, inscricaoId: string) => {
  const lista = [];
  for (const { competidor_id } of await integrantes(inscricaoId)) lista.push(...await local.db.select().from(competidores).where(eq(competidores.id, competidor_id)));
  return lista.map(({ id, cpf, nome }) => ({ id, dados: { cpf, nome } }));
};
/** Crédito que sobrou de um rodeio cancelado por chuva que nenhum destes Hubs viu. */
async function sobrarCredito(db: Banco["db"]): Promise<string> {
  const [molde] = await db.select().from(rodeios).where(eq(rodeios.id, SEGUNDO)), [pessoa] = await db.select({ id: inscricao_membros.competidor_id }).from(inscricao_membros).limit(1);
  if (!molde || !pessoa) throw new Error("Dados ausentes.");
  const id = v7(), rodeio_origem_id = v7();
  await db.insert(rodeios).values({ ...molde, id: rodeio_origem_id, slug: "rodeio-da-chuva", nome: "Rodeio da Chuva", status: "CANCELADO_CHUVA" });
  await db.insert(creditos_competidores).values({ id, tenant_id: TENANT, competidor_id: pessoa.id, rodeio_origem_id, valor_centavos: 9000, motivo: "Temporal", inscricao_origem_id: v7(), created_at: QUANDO });
  return id;
}
const creditos = (db: Banco["db"]) => db.select().from(creditos_competidores).orderBy(asc(creditos_competidores.id));
/** Encerra o rodeio pelo Hub, com a prévia lida na hora. */
async function encerrarOperacao({ get, post }: Operacao) {
  const consulta = await get(`rodeios/${RODEIO}/encerrar-operacao`, "PATRAO");
  expect(consulta.statusCode, consulta.body).toBe(200);
  return post(`rodeios/${RODEIO}/encerrar-operacao`, "PATRAO", { ...mandato(), motivo: "Rodeio terminou no domingo", versao_previa: consulta.json().versao });
}

it("gasta no rodeio seguinte, no mesmo Hub, o crédito do rodeio cancelado por chuva", async () => {
  let quartetos: Pagas[] = [];
  const op = operacao = await iniciarOperacao(modelo, async (nuvem) => {
    await criarTesoureiro(nuvem);
    await montarSegundo(nuvem);
    await pagarAntes(nuvem, DUPLA, [24000, 24001]);
    quartetos = await pagarAntes(nuvem, QUARTETO, [40003]);
  });
  const { hub, cloud, local, nuvem, no, carregarNoHub, pendentes, enviar, sincronizar, retrato } = op;
  const tesouraria = conversor(hub, hub.jwt.sign({ sub: TESOUREIRO, tenant_id: TENANT, rodeio_id: RODEIO }));
  expect((await tesouraria.converter(await tesouraria.corpo())).json()).toMatchObject({ creditos: 8, valor_centavos: 88004 });
  expect((await creditos(local.db)).every(({ reservado_rodeio_id }) => reservado_rodeio_id === null)).toBe(true);

  // Enquanto a conversão não sobe, a nuvem ainda não conhece os créditos: o Hub espera.
  await iniciarSegundo(op);
  expect((await carregarNoHub(SEGUNDO)).json()).toEqual({ erro: "Este Hub ainda tem registros que a nuvem não recebeu. Espere o envio terminar e tente de novo." });
  await sincronizar();
  // Um PIN trocado entre um rodeio e outro chega junto, mesmo com a conta já gravada neste Hub.
  const pinNovo = await hash("919191", 4);
  await nuvem.db.update(usuarios).set({ pin_cancha_hash: pinNovo }).where(eq(usuarios.id, TESOUREIRO));
  const carga = await carregarNoHub(SEGUNDO);
  expect(carga.json(), carga.body).toEqual({ rodeio_id: SEGUNDO, tenant_id: TENANT });
  expect(await local.db.select().from(usuarios).where(eq(usuarios.id, TESOUREIRO))).toMatchObject([{ pin_cancha_hash: pinNovo }]);
  expect((await creditos(local.db)).map(({ reservado_rodeio_id }) => reservado_rodeio_id)).toEqual(Array.from({ length: 8 }, () => SEGUNDO));
  expect(await retrato(nuvem, SEGUNDO)).toEqual(await retrato(local, SEGUNDO));

  const { get, post } = no(SEGUNDO);
  const [ana, bia, caio, davi] = await pessoasDe(op, quartetos[0]?.inscricao_id ?? "");
  if (!ana || !bia || !caio || !davi) throw new Error("Integrantes ausentes.");
  const todos = await creditos(local.db);
  const creditoDe = (pessoa: { id: string }, valor: number) => {
    const credito = todos.find(({ competidor_id, valor_centavos }) => competidor_id === pessoa.id && valor_centavos === valor);
    if (!credito) throw new Error(`Crédito de ${valor} ausente.`);
    return credito.id;
  };
  const abertura = await post("financeiro/caixa/abrir", "SECRETARIA", { ...mandato(), rodeio_id: SEGUNDO, saldo_inicial_centavos: 0 });
  expect(abertura.statusCode, abertura.body).toBe(201);
  const sessao_caixa_id: string = abertura.json().sessao_id;
  const pedido = (modalidade_id: string, equipe: readonly { dados: object }[], pagamento: object) => ({ ...mandato(), sessao_caixa_id, modalidade_id, membros: equipe.map(({ dados }) => dados), ...pagamento });
  const inscrever = (...partes: Parameters<typeof pedido>) => post(turbo, "SECRETARIA", pedido(...partes));
  const lancamentos = (inscricaoId: string) => local.db.select({ tipo: transacoes_financeiras.tipo, metodo: transacoes_financeiras.metodo, valor: transacoes_financeiras.valor_bruto_centavos, liquido: transacoes_financeiras.valor_liquido_ctg_centavos, caixa: transacoes_financeiras.sessao_caixa_id })
    .from(transacoes_financeiras).where(eq(transacoes_financeiras.inscricao_id, inscricaoId)).orderBy(asc(transacoes_financeiras.metodo));
  const lancado = (tipo: string, metodo: string, valor: number) => ({ tipo, metodo, valor, liquido: valor, caixa: sessao_caixa_id });

  const previaDe = async (equipe: readonly { dados: object }[]) => previaBalcaoSchema.parse((await post(`rodeios/${SEGUNDO}/inscricoes/previa-balcao`, "SECRETARIA", { modalidade_id: INDIVIDUAL_2, membros: equipe.map(({ dados }) => dados) })).json());
  const consulta = await previaDe([ana]);
  expect(consulta).toMatchObject({ tipo: "INSCRICAO", valor_centavos: 12000 });
  expect(consulta.creditos.map(({ titular, valor_centavos }) => [titular, valor_centavos]).sort()).toEqual([[ana.dados.nome, 10003], [ana.dados.nome, 12000], [ana.dados.nome, 12001]]);
  expect((await previaDe([{ dados: MARIA }])).creditos).toEqual([]);

  // Nenhuma recusa deixa crédito gasto pela metade.
  const antes = await retrato(local, SEGUNDO);
  const indisponivel = "Um dos créditos não está disponível para esta equipe.";
  for (const [equipe, pagamento, erro] of [
    [ana, { creditos: [creditoDe(bia, 10000)] }, indisponivel], [ana, { creditos: [v7()] }, indisponivel],
    [ana, { creditos: [creditoDe(ana, 12000), creditoDe(ana, 12001)] }, "Um dos créditos não é necessário para pagar esta inscrição."],
    [ana, { creditos: [creditoDe(ana, 12000)], metodo: "PIX" }, "Os créditos já cobrem o valor. Retire a outra forma de pagamento."],
    [caio, { creditos: [creditoDe(caio, 10000)] }, "Os créditos não cobrem todo o valor. Informe como a equipe paga a diferença."],
  ] as const) { const recusa = await inscrever(INDIVIDUAL_2, [equipe], pagamento); expect(recusa.statusCode).toBe(409); expect(recusa.json()).toEqual({ erro }); }
  for (const pagamento of [{}, { creditos: [] }, { creditos: [creditoDe(ana, 12000), creditoDe(ana, 12000)] }, { metodo: "CREDITO" }]) expect((await inscrever(INDIVIDUAL_2, [ana], pagamento)).statusCode, JSON.stringify(pagamento)).toBe(422);
  expect(await retrato(local, SEGUNDO)).toEqual(antes);

  // Crédito que cobre tudo: nenhum dinheiro entra e o reenvio não gasta de novo.
  const inteiro = pedido(INDIVIDUAL_2, [ana], { creditos: [creditoDe(ana, 12000)] });
  const paga = await post(turbo, "SECRETARIA", inteiro);
  expect(paga.statusCode, paga.body).toBe(201);
  expect(impresso(paga)).toContain("Pagamento: CR");
  expect((await post(turbo, "SECRETARIA", inteiro)).json()).toEqual(paga.json());
  expect((await post(turbo, "SECRETARIA", { ...inteiro, creditos: [creditoDe(ana, 12001)] })).json()).toEqual({ erro: "Identificador da solicitação já utilizado." });
  expect((await inscrever(INDIVIDUAL_2, [ana], { creditos: [creditoDe(ana, 12000)] })).json()).toEqual({ erro: indisponivel });
  expect(await lancamentos(paga.json().inscricao_id)).toEqual([lancado("INSCRICAO", "CREDITO", 12000)]);
  expect((await creditos(local.db)).find(({ id }) => id === creditoDe(ana, 12000))).toMatchObject({ utilizado: 1, utilizado_inscricao_id: paga.json().inscricao_id, valor_centavos: 12000 });
  expect(await local.db.select().from(inscricoes).where(eq(inscricoes.id, paga.json().inscricao_id))).toMatchObject([{ status_pagamento: "PAGO", valor_devido_centavos: 12000, valor_pago_centavos: 12000 }]);

  // Crédito menor que o valor: a diferença entra em outra forma, em lançamento próprio.
  const parcial = await inscrever(INDIVIDUAL_2, [bia], { creditos: [creditoDe(bia, 10000)], metodo: "DINHEIRO" });
  expect(parcial.statusCode, parcial.body).toBe(201);
  expect(await lancamentos(parcial.json().inscricao_id)).toEqual([lancado("INSCRICAO", "CREDITO", 10000), lancado("INSCRICAO", "DINHEIRO", 2000)]);
  // Cada integrante da dupla usa o seu.
  const dupla = await inscrever(DUPLA_2, [ana, bia], { creditos: [creditoDe(ana, 12001), creditoDe(bia, 12000)], metodo: "PIX" });
  expect(dupla.statusCode, dupla.body).toBe(201);
  expect(impresso(dupla)).toContain("PIX: R$ 19,99");
  expect(await lancamentos(dupla.json().inscricao_id)).toEqual([lancado("INSCRICAO", "CREDITO", 24001), lancado("INSCRICAO", "PIX", 1999)]);

  // Crédito maior que o valor: a sobra continua do mesmo titular e pode ser usada em seguida.
  const comSobra = await inscrever(PRENDA_2, [davi], { creditos: [creditoDe(davi, 10000)] });
  expect(comSobra.statusCode, comSobra.body).toBe(201);
  expect(impresso(comSobra)).toContain("R$ 60,00");
  expect((await creditos(local.db)).find(({ id }) => id === creditoDe(davi, 10000))).toMatchObject({ utilizado: 1, valor_centavos: 10000 });
  const [sobra, ...demais] = (await previaDe([davi])).creditos;
  expect(demais).toEqual([]);
  expect(sobra).toMatchObject({ titular: davi.dados.nome, valor_centavos: 6000 });
  expect((await creditos(local.db)).find(({ id }) => id === sobra?.id)).toMatchObject({ rodeio_origem_id: RODEIO, reservado_rodeio_id: SEGUNDO, credito_origem_id: creditoDe(davi, 10000), inscricao_origem_id: null });
  expect((await inscrever(INDIVIDUAL_2, [davi], { creditos: [sobra?.id], metodo: "CARTAO_DEBITO" })).statusCode).toBe(201);
  expect((await tesouraria.listar()).filter(({ competidor }: { competidor: string }) => competidor === davi.dados.nome).map(({ situacao, valor_centavos, saldo_de_outro_credito }: { situacao: string; valor_centavos: number; saldo_de_outro_credito: boolean }) => [situacao, valor_centavos, saldo_de_outro_credito]))
    .toEqual([["UTILIZADO", 10000, false], ["UTILIZADO", 6000, true]]);

  // Crédito aparece separado no turno e não aumenta o dinheiro esperado na gaveta.
  expect((await get(`financeiro/caixa/${sessao_caixa_id}`, "SECRETARIA")).json()).toMatchObject({ totais_centavos: { DINHEIRO: 2000, PIX: 1999, CARTAO_CREDITO: 0, CARTAO_DEBITO: 6000, CREDITO: 56001 }, esperado_centavos: 2000 });
  // Nem o saldo do fechamento: o dinheiro do crédito entrou no rodeio da chuva.
  expect((await get(`relatorios/rodeios/${SEGUNDO}/fechamento-financeiro`, "PATRAO")).json()).toMatchObject({ situacao: "PARCIAL", balcao: { total_centavos: 9999 }, creditos: { usados_centavos: 56001, gerados_centavos: 0 }, saldo: { realizado_centavos: 9999 } });

  // Dois guichês tentam gastar o mesmo crédito ao mesmo tempo: só um consegue.
  const ultimo = todos.filter(({ competidor_id, valor_centavos }) => competidor_id === bia.id && valor_centavos === 12000).at(-1);
  const disputa = await Promise.all([INDIVIDUAL_2, PRENDA_2].map((prova) => inscrever(prova, [bia], { creditos: [ultimo?.id] })));
  expect(disputa.map(({ statusCode }) => statusCode).sort()).toEqual([201, 409]);
  expect(disputa.find(({ statusCode }) => statusCode === 409)?.json()).toEqual({ erro: indisponivel });

  // A recompra durante a volta também aceita crédito.
  for (const pessoa of [ana, caio]) expect((await inscrever(DUELO_2, [pessoa], { metodo: "DINHEIRO" })).statusCode).toBe(201);
  const sorteio = await post(`modalidades/${DUELO_2}/voltas/gerar-ordem`, "DIRETOR_CAMPEIRO", { ...mandato(), cancha_id: CANCHA_NOVA });
  expect(sorteio.statusCode, sorteio.body).toBe(201);
  const volta_id: string = sorteio.json().volta_id;
  const [primeira] = await op.ordem(volta_id);
  const [lacador] = await op.integrantes(primeira?.inscricao_id ?? "");
  const eliminado = [ana, caio].find(({ id }) => id === lacador?.competidor_id);
  if (!primeira || !eliminado) throw new Error("Fila incompleta.");
  expect((await post(`canchas/${CANCHA_NOVA}/chamar-proximo`, "NARRADOR", mandato())).statusCode).toBe(200);
  expect((await post(`canchas/${CANCHA_NOVA}/julgamentos`, "JUIZ", { ...mandato(), volta_id, inscricao_id: primeira.inscricao_id, competidor_id: eliminado.id, numero_tentativa: 1, resultado_binario: "NEGATIVA", occurred_at: new Date().toISOString() })).statusCode).toBe(201);
  const valor = eliminado === ana ? 10003 : 10000;
  const recompra = await post(`rodeios/${SEGUNDO}/inscricoes/${primeira.inscricao_id}/recompra`, "SECRETARIA", { ...mandato(), sessao_caixa_id, creditos: [creditoDe(eliminado, valor)], metodo: "PIX" });
  expect(recompra.statusCode, recompra.body).toBe(201);
  expect(await lancamentos(recompra.json().inscricao_id)).toEqual([lancado("RECOMPRA", "CREDITO", valor), lancado("RECOMPRA", "PIX", 15000 - valor)]);

  // A nuvem refaz a conta de cada crédito e recusa o que não bate; o verdadeiro deixa os dois bancos iguais.
  let adulterados = 0;
  for (const evento of await pendentes()) {
    const carga = z.looseObject({ comando: z.looseObject({ inscricao_id: z.string(), credito: z.looseObject({ ids: z.array(z.string()) }).nullable() }), derivados: z.looseObject({}) }).safeParse(evento.payload);
    if (carga.success && carga.data.comando.inscricao_id === dupla.json().inscricao_id) {
      const { comando, derivados } = carga.data;
      const diverge = "A inscrição diverge da fila ou dos valores espelhados.";
      for (const [mudanca, erro] of [
        [{ derivados: { ...derivados, credito: { usado_centavos: 24000, saldo_centavos: 0 } } }, diverge], [{ derivados: { ...derivados, credito: null } }, diverge],
        [{ comando: { ...comando, credito: null } }, diverge], [{ comando: { ...comando, credito: { ...comando.credito, ids: comando.credito?.ids.slice(0, 1) } } }, diverge],
        [{ comando: { ...comando, credito: { ...comando.credito, ids: [creditoDe(caio, 10000)] } } }, indisponivel], [{ comando: { ...comando, metodo: null } }, "Os créditos não cobrem todo o valor. Informe como a equipe paga a diferença."],
      ] as const) { expect((await enviar([{ ...evento, payload: { ...evento.payload, ...mudanca } }])).json(), JSON.stringify(mudanca)).toEqual({ erro }); adulterados += 1; }
    }
    expect((await enviar([evento])).statusCode).toBe(200);
  }
  expect(adulterados).toBe(6);
  await sincronizar();
  expect(await retrato(nuvem, SEGUNDO)).toEqual(await retrato(local, SEGUNDO));
  expect(await conversor(cloud, cloud.jwt.sign({ sub: TESOUREIRO, tenant_id: TENANT, rodeio_id: RODEIO })).listar()).toEqual(await tesouraria.listar());

  // Inscrição gravada por uma versão anterior do Hub, sem os campos de crédito, continua subindo.
  expect((await inscrever(PRENDA_2, [{ dados: MARIA }], { metodo: "DINHEIRO" })).statusCode).toBe(201);
  const [antigo] = await pendentes();
  const { comando: { credito: _semCredito, ...comando }, derivados: { credito: _semDerivado, ...derivados }, ...resto } = z.looseObject({ comando: z.looseObject({ credito: z.null() }), derivados: z.looseObject({ credito: z.null() }) }).parse(antigo?.payload);
  const recebido = await enviar([{ ...antigo, payload: { ...resto, comando, derivados } }]);
  expect(recebido.statusCode, recebido.body).toBe(200);
  expect(await retrato(nuvem, SEGUNDO)).toEqual(await retrato(local, SEGUNDO));
}, 120_000);

it("encerra o rodeio com motivo, devolve os créditos reservados e só deixa o caixa funcionando", async () => {
  let finais: string[] = [], livre = "";
  const op = operacao = await iniciarOperacao(modelo, async (nuvem) => {
    finais = await prepararFinais(nuvem, 2, { modo_avaliacao: "ELIMINACAO_DIRETA", forcas: [], eliminacao_direta: { min_armadas_por_volta_para_seguir: 1, volta_corte_recompra: 1 } });
    await pagarAntes(nuvem, DUPLA, [24000]);
    // Crédito que sobrou de um rodeio que este Hub nunca viu.
    livre = await sobrarCredito(nuvem);
  });
  const { hub, cloud, local, nuvem, get, post, tokens, abrirCaixa, sortear, correrVolta, homologar, pendentes, enviar, sincronizar, retrato, carregarNoHub } = op;
  const caminho = `rodeios/${RODEIO}/encerrar-operacao`;
  expect(await creditos(local.db)).toMatchObject([{ id: livre, reservado_rodeio_id: RODEIO, utilizado: 0 }]);
  expect(await local.db.select({ status: rodeios.status }).from(rodeios).orderBy(asc(rodeios.status))).toEqual([{ status: "CANCELADO_CHUVA" }, { status: "EM_ANDAMENTO" }]);

  const previa = async () => { const resposta = await get(caminho, "DIRETOR_CAMPEIRO"); expect(resposta.statusCode, resposta.body).toBe(200); return previaEncerramentoSchema.parse(resposta.json()); };
  const pedido = (versao_previa: string) => ({ ...mandato(), motivo: "Rodeio terminou no domingo", versao_previa });
  const inicial = await previa();
  expect(inicial).toMatchObject({ rodeio_id: RODEIO, impedimentos: [], alertas: ["Laço Dupla: 1 inscrição paga e nenhuma disputa decidida. A prova não continua depois de encerrar.", "Tiro de Laço Individual: 2 inscrições pagas e nenhuma disputa decidida. A prova não continua depois de encerrar."] });
  for (const papel of ["SECRETARIA", "JUIZ_CHEFE", "NARRADOR", "JUIZ"] as const) { expect((await get(caminho, papel)).statusCode).toBe(403); expect((await post(caminho, papel, pedido(inicial.versao))).statusCode).toBe(403); }
  expect((await post(caminho, "PATRAO", { ...pedido(inicial.versao), motivo: "acabou" })).statusCode).toBe(422);
  // Só o Hub encerra: a nuvem não sabe se há volta correndo na cancha.
  expect((await cloud.inject({ method: "GET", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${tokens.PATRAO}` } })).statusCode).toBe(404);

  const [campea] = finais, sessao_caixa_id = await abrirCaixa();
  const volta = await sortear(INDIVIDUAL);
  const correndo = await previa();
  expect(correndo.impedimentos).toEqual(["1 volta ainda não foi homologada. Termine e assine antes de encerrar."]);
  expect(correndo.alertas).toContain("1 turno de caixa aberto. O fechamento continua disponível.");
  expect((await post(caminho, "PATRAO", pedido(correndo.versao))).json()).toEqual({ erro: correndo.impedimentos[0] });
  expect((await post(caminho, "PATRAO", pedido(inicial.versao))).json()).toEqual({ erro: "A situação do rodeio mudou; confira a prévia novamente antes de encerrar." });
  await correrVolta(volta, { [campea ?? ""]: "POSITIVA" });
  expect((await previa()).impedimentos).toHaveLength(1);
  expect((await homologar(volta, { decisao_comissao: "DECLARAR_CAMPEA" })).statusCode).toBe(200);
  expect((await previa()).alertas).toContain("Tiro de Laço Individual: campeã sem prêmio assinado. Depois de encerrar não dá mais para assinar.");
  const premio = await hub.inject({ method: "POST", url: `/api/v1/canchas/${CANCHA}/voltas/${volta}/premiacao`, headers: { authorization: `Bearer ${tokens.DIRETOR_CAMPEIRO}` },
    payload: { client_mutation_id: v7(), device_id: "diretor", pin: "222222", motivo: "Resultado conferido pela comissão", colocacoes: [{ inscricao_id: campea, colocacao: 1, valor_centavos: 50000 }] } });
  expect(premio.statusCode, premio.body).toBe(200);
  const final = await previa();
  expect(final).toMatchObject({ impedimentos: [], alertas: ["Laço Dupla: 1 inscrição paga e nenhuma disputa decidida. A prova não continua depois de encerrar.", "1 prêmio assinado ainda não foi pago. O caixa continua abrindo para pagar.", "1 turno de caixa aberto. O fechamento continua disponível."] });

  // Patrão e diretor confirmam ao mesmo tempo: fica um encerramento só.
  const pedidos = [["PATRAO", pedido(final.versao)], ["DIRETOR_CAMPEIRO", pedido(final.versao)]] as const;
  const respostas = await Promise.all(pedidos.map(([papel, corpo]) => post(caminho, papel, corpo)));
  expect(respostas.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
  const aceita = respostas.findIndex(({ statusCode }) => statusCode === 200), [papel, corpo] = pedidos[aceita] ?? pedidos[0];
  expect(respostas[aceita]?.json()).toMatchObject({ rodeio_id: RODEIO, status: "ENCERRADO" });
  expect((await post(caminho, papel, corpo)).json()).toEqual(respostas[aceita]?.json());
  expect((await post(caminho, papel, { ...corpo, motivo: "Outro motivo qualquer" })).json()).toEqual({ erro: "Identificador da solicitação já utilizado." });
  const fora = { erro: "Só um rodeio em andamento neste Hub pode ser encerrado." };
  expect((await post(caminho, "PATRAO", pedido(final.versao))).json()).toEqual(fora);
  expect((await get(caminho, "PATRAO")).json()).toEqual(fora);
  expect(await local.db.select().from(audit_logs).where(eq(audit_logs.acao, "ENCERRAR_OPERACAO"))).toMatchObject([{ motivo: "Rodeio terminou no domingo", registro_id: RODEIO, pin_verificado: 0, valor_novo_json: JSON.stringify({ status: "ENCERRADO", alertas: final.alertas }) }]);
  expect(await creditos(local.db)).toMatchObject([{ id: livre, reservado_rodeio_id: null, utilizado: 0 }]);

  // A prova parou; o prêmio que faltava ainda é pago e o turno fecha.
  expect((await post(`modalidades/${DUPLA}/voltas/gerar-ordem`, "DIRETOR_CAMPEIRO", { ...mandato(), cancha_id: CANCHA })).statusCode).toBe(409);
  expect((await post(`rodeios/${RODEIO}/inscricoes/turbo`, "SECRETARIA", { ...mandato(), sessao_caixa_id, metodo: "PIX", modalidade_id: DUPLA, membros: [MARIA, { cpf: "11144477735", nome: "José Antônio Prestes" }] })).json()).toEqual({ erro: "O rodeio precisa estar em andamento." });
  const [premiacao] = (await get(`rodeios/${RODEIO}/premiacoes`, "SECRETARIA")).json().premiacoes;
  expect((await post(`rodeios/${RODEIO}/premiacoes/${premiacao.id}/pagar`, "SECRETARIA", { ...mandato(), metodo: "DINHEIRO", sessao_caixa_id })).statusCode).toBe(200);
  expect((await post(`financeiro/caixa/${sessao_caixa_id}/fechar`, "SECRETARIA", { ...mandato(), saldo_declarado_centavos: 0 })).statusCode).toBe(200);
  expect(await abrirCaixa()).not.toBe(sessao_caixa_id);

  // A nuvem só aceita o encerramento que o papel certo assinou e na hora em que aconteceu.
  let conferidos = 0;
  for (const evento of await pendentes()) {
    if (evento.event_type === "OPERACAO_ENCERRADA") {
      const [juiz] = await nuvem.db.select({ id: usuarios.id }).from(usuarios).where(eq(usuarios.role, "JUIZ_CHEFE"));
      for (const [mudanca, status] of [[{ payload: { ...evento.payload, encerrado_em: QUANDO } }, 409], [{ actor_user_id: juiz?.id }, 409], [{ payload: { ...evento.payload, motivo: "curto" } }, 422], [{ payload: { ...evento.payload, pin: "111111" } }, 422]] as const) {
        expect((await enviar([{ ...evento, ...mudanca }])).statusCode, JSON.stringify(mudanca)).toBe(status); conferidos += 1;
      }
    }
    expect((await enviar([evento])).statusCode, evento.event_type).toBe(200);
  }
  expect(conferidos).toBe(4);
  await sincronizar();
  expect(await retrato(nuvem)).toEqual(await retrato(local));

  // O crédito devolvido fica à disposição do próximo rodeio que este Hub carregar.
  await montarSegundo(nuvem.db);
  await iniciarSegundo(op);
  expect((await carregarNoHub(SEGUNDO)).statusCode).toBe(200);
  expect(await creditos(local.db)).toMatchObject([{ id: livre, reservado_rodeio_id: SEGUNDO }]);
  expect(await creditos(nuvem.db)).toEqual(await creditos(local.db));
}, 120_000);

it("carrega outro rodeio num Hub já usado sem trocar a identidade de quem ele cadastrou", async () => {
  const op = operacao = await iniciarOperacao(modelo, async (nuvem) => { await montarSegundo(nuvem); });
  const { local, nuvem, no, post, abrirCaixa, sincronizar, carregarNoHub, ligacao, url } = op;
  // Maria se cadastra no balcão sem internet; na nuvem ela já existia com outro identificador e está inscrita no rodeio seguinte.
  const sessao_caixa_id = await abrirCaixa();
  expect((await post(`rodeios/${RODEIO}/inscricoes/turbo`, "SECRETARIA", { ...mandato(), sessao_caixa_id, metodo: "PIX", modalidade_id: INDIVIDUAL, membros: [MARIA] })).statusCode).toBe(201);
  const daNuvem = v7(), inscrita = v7(), [noHub] = await local.db.select().from(competidores).where(eq(competidores.cpf, MARIA.cpf));
  if (!noHub) throw new Error("Cadastro ausente.");
  await nuvem.db.insert(competidores).values({ ...noHub, id: daNuvem, telefone_whatsapp: "55999990000", created_at: QUANDO });
  const [molde] = await nuvem.db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, INDIVIDUAL)).limit(1);
  if (!molde) throw new Error("Inscrição ausente.");
  await nuvem.db.insert(inscricoes).values({ ...molde, id: inscrita, client_mutation_id: v7(), rodeio_id: SEGUNDO, modalidade_id: INDIVIDUAL_2, status_pagamento: "PAGO", valor_pago_centavos: 10000 });
  await nuvem.db.insert(inscricao_membros).values({ id: v7(), inscricao_id: inscrita, competidor_id: daNuvem, ordem_na_equipe: 1 });
  await nuvem.db.insert(creditos_competidores).values({ id: v7(), tenant_id: TENANT, competidor_id: daNuvem, rodeio_origem_id: RODEIO, valor_centavos: 5000, motivo: "Temporal", created_at: QUANDO });
  await sincronizar();
  expect(await nuvem.db.select().from(competidores_vinculos_hub)).toMatchObject([{ competidor_hub_id: noHub.id, competidor_id: daNuvem }]);

  await iniciarSegundo(op);
  // Banco vazio com a identidade deste Hub: aceitar agora só faria a nuvem recusar tudo no meio do rodeio.
  const trocado = await criarApi({ jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", databaseUrl: url("outro.db"), servico: "HUB", ...ligacao });
  try {
    const recusa = await carregarNoHub(SEGUNDO, trocado);
    expect(recusa.statusCode).toBe(409);
    expect(recusa.json().erro).toBe("O banco deste Hub vai até o registro 0 e a nuvem recebeu dele até o 2. Tente de novo; se continuar, restaure o banco original ou configure uma identidade nova (HUB_DEVICE_ID).");
  } finally { await trocado.close(); }

  // Com outra prova correndo aqui, cadastro diferente não é trocado por baixo dela.
  const antes = await op.retrato(local);
  const ocupado = await carregarNoHub(SEGUNDO);
  expect(ocupado.statusCode).toBe(409);
  expect(ocupado.json().erro).toBe('Os cadastros da nuvem mudaram e este Hub ainda opera "38º Rodeio Crioulo Internacional de Santo Ângelo". Encerre a operação dele antes de carregar outro rodeio.');
  expect(await op.retrato(local)).toEqual(antes);
  expect((await encerrarOperacao(op)).statusCode).toBe(200);
  expect((await carregarNoHub(SEGUNDO)).json().erro).toContain("ainda tem registros que a nuvem não recebeu");
  await sincronizar();
  const carga = await carregarNoHub(SEGUNDO);
  expect(carga.statusCode, carga.body).toBe(200);

  // No Hub ela continua com o identificador de sempre, agora com o telefone que a nuvem sabia.
  expect(await local.db.select().from(competidores).where(eq(competidores.cpf, MARIA.cpf))).toEqual([{ ...noHub, telefone_whatsapp: "55999990000" }]);
  expect(await local.db.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscrita))).toMatchObject([{ competidor_id: noHub.id }]);
  const [credito] = await creditos(local.db);
  expect(credito).toMatchObject({ competidor_id: noHub.id, reservado_rodeio_id: SEGUNDO });

  // E o crédito dela é gasto com o identificador do Hub; a nuvem traduz e chega à mesma pessoa.
  const segundo = no(SEGUNDO);
  const turno = (await segundo.post("financeiro/caixa/abrir", "SECRETARIA", { ...mandato(), rodeio_id: SEGUNDO, saldo_inicial_centavos: 0 })).json().sessao_id;
  const gasta = await segundo.post(turbo, "SECRETARIA", { ...mandato(), sessao_caixa_id: turno, modalidade_id: PRENDA_2, membros: [MARIA], creditos: [credito?.id] });
  expect(gasta.statusCode, gasta.body).toBe(201);
  await sincronizar();
  expect((await creditos(nuvem.db)).map(({ competidor_id, valor_centavos, utilizado }) => [competidor_id, valor_centavos, utilizado]).sort()).toEqual([[daNuvem, 1000, 0], [daNuvem, 5000, 1]]);
  expect(await nuvem.db.select({ id: inscricao_membros.competidor_id }).from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, gasta.json().inscricao_id))).toEqual([{ id: daNuvem }]);

  // Se o computador se perde agora, o novo refaz só o rodeio que está correndo, e fala de Maria com o identificador que o antigo usava.
  const NOVO = v7(), ultima_seq = await assinarTroca(op, NOVO, SEGUNDO), novo = await ligarComputador(op, "outro.db", NOVO);
  try {
    const pronto = await novo.recuperar(v7(), SEGUNDO);
    expect(pronto.statusCode, pronto.body).toBe(200);
    expect(pronto.json()).toEqual({ rodeio_id: SEGUNDO, tenant_id: TENANT, eventos: 2, ultima_seq });
    // A ficha de Maria vem agora da nuvem, com a data em que a nuvem a conheceu. O resto é idêntico.
    const copiar = async (banco: Banco) => { const copia = await copiarBanco(banco); return { ...copia, competidores: (copia.competidores ?? []).map((linha) => linha.replace(/\["created_at","[^"]+"\],/, "")) }; };
    const [doAntigo, doNovo]: Record<string, string[]>[] = [await copiar(local), await copiar(novo.banco)];
    if (!doAntigo || !doNovo) throw new Error("Cópias ausentes.");
    for (const [tabela, linhas] of Object.entries(doNovo)) {
      if (tabela === "hub_substituicoes") continue;
      const aMais = linhas.filter((linha) => !doAntigo[tabela]?.includes(linha) && !linha.includes('"TROCAR_HUB"')), aMenos = (doAntigo[tabela] ?? []).filter((linha) => linha.includes(SEGUNDO) && !linhas.includes(linha));
      expect({ tabela, aMais, aMenos }).toEqual({ tabela, aMais: [], aMenos: [] });
    }
    expect(doNovo.inscricao_membros?.filter((linha) => linha.includes(noHub.id))).toHaveLength(2);
    // Ela gasta a sobra do crédito no computador novo, e a nuvem continua sabendo quem é.
    const [sobra] = (await creditos(novo.banco.db)).filter(({ utilizado }) => utilizado === 0);
    const deNovo = await novo.api.inject({ method: "POST", url: `/api/v1/${turbo}`, headers: { authorization: `Bearer ${op.no(SEGUNDO).token("SECRETARIA")}` }, payload: { ...mandato(), sessao_caixa_id: turno, modalidade_id: INDIVIDUAL_2, membros: [MARIA], creditos: [sobra?.id], metodo: "PIX" } });
    expect(deNovo.statusCode, deNovo.body).toBe(201);
    expect(deNovo.json().codigo_formacao).toBe("SEC-1001");
    await novo.sincronizar();
    expect(await novo.banco.db.select({ seq: local_event_store.seq }).from(local_event_store).orderBy(asc(local_event_store.seq))).toEqual([ultima_seq - 1, ultima_seq, ultima_seq + 1].map((seq) => ({ seq })));
    expect(await nuvem.db.select({ id: inscricao_membros.competidor_id }).from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, deNovo.json().inscricao_id))).toEqual([{ id: daNuvem }]);
    expect((await creditos(nuvem.db)).map(({ competidor_id, valor_centavos, utilizado }) => [competidor_id, valor_centavos, utilizado]).sort()).toEqual([[daNuvem, 1000, 1], [daNuvem, 5000, 1]]);
  } finally { await novo.encerrar(); }
}, 120_000);

it("não deixa dois Hubs da entidade gastarem o mesmo crédito sem internet", async () => {
  let guardado = "";
  const op = operacao = await iniciarOperacao(modelo, async (nuvem) => { await montarSegundo(nuvem); guardado = await sobrarCredito(nuvem); });
  const { local, nuvem, sincronizar, carregarNoHub, ligacao, url } = op;
  expect(await creditos(local.db)).toMatchObject([{ id: guardado, reservado_rodeio_id: RODEIO }]);
  await iniciarSegundo(op);
  const opcoes = { jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", databaseUrl: url("outro.db"), servico: "HUB" as const, ...ligacao, hubDeviceId: v7() };
  const outro = await criarApi(opcoes), banco = await openDatabase({ url: url("outro.db") });
  try {
    expect((await carregarNoHub(SEGUNDO, outro)).statusCode).toBe(200);
    expect(await creditos(banco.db)).toEqual([]);
    expect(await banco.db.select().from(local_event_store)).toEqual([]);
    // Encerrado o primeiro rodeio, o crédito volta para a entidade, mas não aparece num Hub que já foi carregado.
    expect((await encerrarOperacao(op)).statusCode).toBe(200);
    await sincronizar();
    expect(await creditos(nuvem.db)).toMatchObject([{ id: guardado, reservado_rodeio_id: null }]);
    expect(await creditos(banco.db)).toEqual([]);
    expect(await nuvem.db.select({ id: rodeios.id, status: rodeios.status }).from(rodeios).where(inArray(rodeios.id, [RODEIO, SEGUNDO])).orderBy(asc(rodeios.id))).toEqual([{ id: RODEIO, status: "ENCERRADO" }, { id: SEGUNDO, status: "EM_ANDAMENTO" }]);
  } finally { banco.client.close(); await outro.close(); }
}, 120_000);

it("não oferece num rodeio em andamento o crédito que nasceu depois de o Hub assumi-lo", async () => {
  let duplas: Pagas[] = [];
  const op = operacao = await iniciarOperacao(modelo, async (nuvem) => { await criarTesoureiro(nuvem); await montarSegundo(nuvem); duplas = await pagarAntes(nuvem, DUPLA, [24000]); });
  const { hub, local, nuvem, no, carregarNoHub, sincronizar } = op;
  // Os dois rodeios correm juntos neste Hub: sem cadastro alterado na nuvem, a segunda carga é aceita.
  await iniciarSegundo(op);
  expect((await carregarNoHub(SEGUNDO)).statusCode).toBe(200);
  const { corpo, converter } = conversor(hub, hub.jwt.sign({ sub: TESOUREIRO, tenant_id: TENANT, rodeio_id: RODEIO }));
  expect((await converter(await corpo())).statusCode).toBe(200);
  const [pessoa] = await pessoasDe(op, duplas[0]?.inscricao_id ?? ""), { post } = no(SEGUNDO);
  const [credito] = (await creditos(local.db)).filter(({ competidor_id }) => competidor_id === pessoa?.id);
  if (!pessoa || !credito) throw new Error("Crédito ausente.");
  // Outro Hub da entidade pode estar assumindo um rodeio agora mesmo e levar este crédito.
  expect((await post(`rodeios/${SEGUNDO}/inscricoes/previa-balcao`, "SECRETARIA", { modalidade_id: PRENDA_2, membros: [pessoa.dados] })).json()).toMatchObject({ creditos: [] });
  const sessao_caixa_id = (await post("financeiro/caixa/abrir", "SECRETARIA", { ...mandato(), rodeio_id: SEGUNDO, saldo_inicial_centavos: 0 })).json().sessao_id;
  expect((await post(turbo, "SECRETARIA", { ...mandato(), sessao_caixa_id, modalidade_id: PRENDA_2, membros: [pessoa.dados], creditos: [credito.id] })).json()).toEqual({ erro: "Um dos créditos não está disponível para esta equipe." });
  await sincronizar();
  expect((await creditos(nuvem.db)).map(({ utilizado, reservado_rodeio_id }) => [utilizado, reservado_rodeio_id])).toEqual([[0, null], [0, null]]);
}, 120_000);
