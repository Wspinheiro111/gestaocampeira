import { and, asc, eq, inArray } from "drizzle-orm";
import { audit_logs, competidores, competidores_vinculos_hub, inscricao_membros, inscricoes, modalidades, ordem_chamada, transacoes_financeiras, voltas_baterias } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { prepararBancos } from "./apoio-bancos.js";
import { CANCHA, CATEGORIA_VACA, DUELO, DUPLA, iniciarOperacao, INDIVIDUAL, RODEIO, VACA } from "./apoio-operacao.js";
import type { Banco, Operacao } from "./apoio-operacao.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-balcao", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterEach(async () => { await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());
const iniciar = async (preparar?: (nuvem: Banco["db"]) => Promise<unknown>) => (operacao = await iniciarOperacao(modelo, preparar));

const MARIA = { cpf: "52998224725", nome: "Maria Aparecida Rolim" }, JOSE = { cpf: "11144477735", nome: "José Antônio Prestes" };
const turbo = `rodeios/${RODEIO}/inscricoes/turbo`, previa = `rodeios/${RODEIO}/inscricoes/previa-balcao`;
const pagamento = (sessao_caixa_id: string, metodo = "DINHEIRO") => ({ client_mutation_id: v7(), sessao_caixa_id, device_id: "balcao", metodo });
const anosAtras = (anos: number) => `${new Date().getUTCFullYear() - anos}-01-01`;
const textoDoComprovante = (base64: string) => Buffer.from(base64, "base64").toString("latin1");

/** Deixa pagas as primeiras inscrições da modalidade e simplifica a volta para uma armada por laçador. */
async function pagar(db: Banco["db"], modalidadeId: string, inicio: number, quantidade: number, campos: Partial<typeof modalidades.$inferInsert> = {}): Promise<string[]> {
  const [modalidade] = await db.select().from(modalidades).where(eq(modalidades.id, modalidadeId));
  if (!modalidade) throw new Error("Modalidade ausente.");
  const lista = await db.select({ id: inscricoes.id }).from(inscricoes).where(eq(inscricoes.modalidade_id, modalidadeId)).orderBy(asc(inscricoes.id));
  const ids = lista.slice(inicio, inicio + quantidade).map(({ id }) => id);
  await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(inArray(inscricoes.id, ids));
  const regras = z.record(z.string(), z.unknown()).parse(JSON.parse(modalidade.config_regras_json));
  const por_integrante = Array.from({ length: modalidade.tamanho_equipe }, () => 1);
  await db.update(modalidades).set({ config_regras_json: JSON.stringify({ ...regras, armadas_por_volta: modalidade.tamanho_equipe, armadas_por_integrante: por_integrante }), ...campos }).where(eq(modalidades.id, modalidadeId));
  return ids;
}

it("inscreve no balcão sem pré-fila, com cadastro simplificado, e a nuvem repete a mesma inscrição", async () => {
  const { cloud, hub, local, nuvem, post, abrirCaixa, sincronizar, pendentes, enviar, retrato, tokens } = await iniciar();
  const equipe = { modalidade_id: INDIVIDUAL, membros: [MARIA] };
  const consulta = await post(previa, "SECRETARIA", equipe);
  expect(consulta.statusCode, consulta.body).toBe(200);
  expect(consulta.headers["cache-control"]).toBe("no-store");
  expect(consulta.json()).toEqual({ tipo: "INSCRICAO", modalidade: "Tiro de Laço Individual", categoria: null, valor_centavos: 12000, encaixe: null, integrantes: [{ ...MARIA, situacao: "NOVO", conferir: [] }], creditos: [] });
  expect((await post(turbo, "SECRETARIA", { ...pagamento(v7()), ...equipe })).json()).toEqual({ erro: "Abra um turno de caixa para registrar o pagamento." });
  // Uma recusa não deixa cadastro, inscrição nem evento pela metade.
  expect(await local.db.select().from(competidores).where(eq(competidores.cpf, MARIA.cpf))).toHaveLength(0);
  expect(await pendentes()).toHaveLength(0);

  const caixa = await abrirCaixa();
  // A tela diz quanto cobrou. Preço alterado no meio do atendimento não vira cobrança diferente da combinada.
  const desatualizado = await post(turbo, "SECRETARIA", { ...pagamento(caixa, "PIX"), ...equipe, valor_previsto_centavos: 11000 });
  expect([desatualizado.statusCode, desatualizado.json()]).toEqual([409, { erro: "O valor da inscrição mudou no Hub. Confira o novo valor antes de receber." }]);
  expect(await local.db.select().from(transacoes_financeiras)).toHaveLength(0);
  const pedido = { ...pagamento(caixa, "PIX"), ...equipe, valor_previsto_centavos: 12000 };
  expect((await post(turbo, "JUIZ", pedido)).statusCode).toBe(403);
  expect((await hub.inject({ method: "POST", url: `/api/v1/${turbo}`, payload: pedido })).statusCode).toBe(401);
  // Durante o rodeio só o Hub recebe inscrição presencial.
  expect((await cloud.inject({ method: "POST", url: `/api/v1/${turbo}`, headers: { authorization: `Bearer ${tokens.SECRETARIA}` }, payload: pedido })).statusCode).toBe(404);
  const respostas = await Promise.all([post(turbo, "SECRETARIA", pedido), post(turbo, "SECRETARIA", pedido), post(turbo, "SECRETARIA", pedido)]);
  expect(respostas.map(({ statusCode }) => statusCode)).toEqual([201, 201, 201]);
  const [primeira] = respostas;
  if (!primeira) throw new Error("Resposta ausente.");
  for (const repetida of respostas) expect(repetida.json()).toEqual(primeira.json());
  expect(primeira.json()).toMatchObject({ codigo_formacao: "SEC-0001", posicao: null });
  expect(textoDoComprovante(primeira.json().comprovante_base64)).toContain("SEC-0001");
  expect((await post(turbo, "SECRETARIA", { ...pedido, metodo: "DINHEIRO" })).statusCode).toBe(409);

  const [inscricao] = await local.db.select().from(inscricoes).where(eq(inscricoes.id, primeira.json().inscricao_id));
  expect(inscricao).toMatchObject({ modo_turbo: 1, status_pagamento: "PAGO", valor_pago_centavos: 12000, is_recompra: 0, termo_aceite_em: null });
  const [pessoa] = await local.db.select().from(competidores).where(eq(competidores.cpf, MARIA.cpf));
  expect(pessoa).toMatchObject({ nome: MARIA.nome, cadastro_simplificado_turbo: 1, data_nascimento: null });
  expect(await local.db.select().from(transacoes_financeiras)).toMatchObject([{ tipo: "INSCRICAO", origem: "SECRETARIA", metodo: "PIX", valor_bruto_centavos: 12000, sessao_caixa_id: caixa }]);

  // Quem já está no cadastro é reconhecido pelo CPF, sem redigitar nada além do nome.
  const segunda = await post(turbo, "SECRETARIA", { ...pagamento(caixa), modalidade_id: DUELO, membros: [{ ...MARIA, nome: "maria rolim" }] });
  expect(segunda.statusCode, segunda.body).toBe(201);
  expect(segunda.json()).toMatchObject({ codigo_formacao: "SEC-0002" });
  expect(await local.db.select().from(competidores).where(eq(competidores.cpf, MARIA.cpf))).toEqual([pessoa]);

  // A nuvem refaz a conta: valor adulterado no caminho é recusado.
  const [abertura, evento] = await pendentes();
  if (!abertura || !evento) throw new Error("Eventos ausentes.");
  expect((await enviar([abertura])).statusCode).toBe(200);
  const { derivados, ...resto } = z.looseObject({ derivados: z.looseObject({ valor_centavos: z.number() }) }).parse(evento.payload);
  expect((await enviar([{ ...evento, payload: { ...resto, derivados: { ...derivados, valor_centavos: 1 } } }])).statusCode).toBe(409);
  expect(await sincronizar()).toEqual(["CAIXA_MOVIMENTO_REGISTRADO", "INSCRICAO_PRESENCIAL_CRIADA", "INSCRICAO_PRESENCIAL_CRIADA"]);
  expect(await retrato(nuvem)).toEqual(await retrato(local));
  expect(await nuvem.db.select().from(competidores).where(eq(competidores.cpf, MARIA.cpf))).toEqual([pessoa]);
}, 30_000);

it("sem o endereço do portal no Hub, recusa com certeza e aceita o mesmo pedido depois de configurado", async () => {
  const { abrirCaixa, local, pendentes, post, reabrirHub, tokens } = await iniciar();
  const pedido = { ...pagamento(await abrirCaixa()), modalidade_id: INDIVIDUAL, membros: [MARIA] }, antes = (await pendentes()).length;
  const semPortal = await reabrirHub({ portalUrl: undefined });
  try {
    const recusa = await semPortal.inject({ method: "POST", url: `/api/v1/${turbo}`, headers: { authorization: `Bearer ${tokens.SECRETARIA}` }, payload: pedido });
    // Um 503 faria a tela dizer que não sabe se gravou, com o dinheiro já na mão.
    expect([recusa.statusCode, recusa.json().erro]).toEqual([409, expect.stringContaining("Nada foi gravado")]);
  } finally { await semPortal.close(); }
  expect(await local.db.select().from(competidores).where(eq(competidores.cpf, MARIA.cpf))).toHaveLength(0);
  expect(await local.db.select().from(transacoes_financeiras)).toHaveLength(0);
  expect(await pendentes()).toHaveLength(antes);
  const aceita = await post(turbo, "SECRETARIA", pedido);
  expect(aceita.statusCode, aceita.body).toBe(201);
}, 60_000);

it("exige responsável legal do menor e nascimento quando a categoria pede idade", async () => {
  const { local, nuvem, post, abrirCaixa, sincronizar, retrato } = await iniciar();
  const caixa = await abrirCaixa();
  const responsavel = { responsavel_legal_nome: "Ana Rolim", responsavel_legal_cpf: JOSE.cpf, consentimento_lgpd_em: new Date().toISOString(), consentimento_lgpd_versao: "2026-1", mascarar_nome_publico: 1 };
  const crianca = { ...MARIA, data_nascimento: anosAtras(11) };
  const inscrever = (membro: object, modalidade: object = { modalidade_id: VACA, categoria_id: CATEGORIA_VACA }) => post(turbo, "SECRETARIA", { ...pagamento(caixa), ...modalidade, membros: [membro] });
  expect((await inscrever(MARIA)).statusCode).toBe(422);
  expect((await inscrever(crianca)).statusCode).toBe(422);
  expect((await post(previa, "SECRETARIA", { modalidade_id: VACA, categoria_id: CATEGORIA_VACA, membros: [crianca] })).statusCode).toBe(422);
  expect((await inscrever({ ...crianca, data_nascimento: anosAtras(15), consentimento: responsavel })).statusCode).toBe(422);
  expect((await inscrever(crianca, { modalidade_id: INDIVIDUAL })).statusCode).toBe(422);
  expect((await inscrever({ ...crianca, consentimento: responsavel }, { modalidade_id: VACA })).statusCode).toBe(422);
  expect(await local.db.select().from(competidores).where(eq(competidores.cpf, MARIA.cpf))).toHaveLength(0);

  const aceita = await inscrever({ ...crianca, consentimento: responsavel });
  expect(aceita.statusCode, aceita.body).toBe(201);
  expect(await local.db.select().from(competidores).where(eq(competidores.cpf, MARIA.cpf))).toMatchObject([{ responsavel_legal_cpf: JOSE.cpf, mascarar_nome_publico: 1, cadastro_simplificado_turbo: 0 }]);
  await sincronizar();
  expect(await retrato(nuvem)).toEqual(await retrato(local));
}, 30_000);

it("encaixa na volta em andamento respeitando o descanso, sem mexer nas posições travadas", async () => {
  const { local, nuvem, post, abrirCaixa, sortear, chamarPrimeira, ordem, integrantes, julgar, sincronizar, retrato } = await iniciar((db) => pagar(db, DUPLA, 6, 8, { intervalo_minimo_descanso: 2 }));
  const caixa = await abrirCaixa(), voltaId = await sortear(DUPLA);
  await chamarPrimeira();
  const [primeira, , , , quinta] = await ordem(voltaId);
  if (!primeira || !quinta) throw new Error("Fila incompleta.");
  // Concluída a primeira, a segunda equipe já entra na brete.
  await julgar(voltaId, primeira.inscricao_id, "POSITIVA");
  // Quem acabou de laçar volta com outro parceiro, e o parceiro já está mais adiante na fila.
  const [acabouDeLacar] = await integrantes(primeira.inscricao_id), [emEspera] = await integrantes(quinta.inscricao_id);
  const pessoas = await local.db.select().from(competidores).where(inArray(competidores.id, [acabouDeLacar?.competidor_id ?? "", emEspera?.competidor_id ?? ""]));
  const equipe = { modalidade_id: DUPLA, membros: pessoas.map(({ cpf, nome }) => ({ cpf, nome })) };
  const travada = await ordem(voltaId);
  const consulta = await post(previa, "SECRETARIA", equipe);
  expect(consulta.statusCode, consulta.body).toBe(200);
  const inscrita = await post(turbo, "SECRETARIA", { ...pagamento(caixa), ...equipe });
  expect(inscrita.statusCode, inscrita.body).toBe(201);
  const { inscricao_id, posicao } = z.object({ inscricao_id: z.string(), posicao: z.number() }).parse(inscrita.json());
  expect(consulta.json().encaixe).toEqual({ numero_volta: 1, posicao, equipes_na_frente: posicao - 2, descanso_reduzido: false });

  const depois = await ordem(voltaId);
  expect(depois.map((item) => item.posicao)).toEqual(Array.from({ length: 9 }, (_, i) => i + 1));
  expect(depois.filter((item) => item.inscricao_id !== inscricao_id).map((item) => item.inscricao_id)).toEqual(travada.map((item) => item.inscricao_id));
  // Quem laçou, quem está na brete e os três próximos ficam exatamente onde estavam.
  expect(depois.slice(0, 5)).toEqual(travada.slice(0, 5));
  expect(depois.find((item) => item.inscricao_id === inscricao_id)).toMatchObject({ posicao, status: "AGUARDANDO", inserido_porteira_aberta: 1 });
  const daEquipe = new Set(pessoas.map(({ id }) => id));
  for (const item of depois.slice(Math.max(0, posicao - 3), posicao + 2).filter((linha) => linha.inscricao_id !== inscricao_id)) {
    expect((await integrantes(item.inscricao_id)).some(({ competidor_id }) => daEquipe.has(competidor_id))).toBe(false);
  }
  expect(await sincronizar()).toContain("INSCRICAO_PRESENCIAL_CRIADA");
  expect(await retrato(nuvem)).toEqual(await retrato(local));

  // Porteira fechada pela direção encerra as inscrições na hora.
  const fechada = await post(`modalidades/${DUPLA}/porteira`, "DIRETOR_CAMPEIRO", { client_mutation_id: v7(), device_id: "diretor", acao: "FECHAR", motivo: "Lotação da cancha" });
  expect(fechada.statusCode, fechada.body).toBe(200);
  expect((await post(turbo, "SECRETARIA", { ...pagamento(caixa), modalidade_id: DUPLA, membros: [MARIA, JOSE] })).json()).toEqual({ erro: "A porteira desta modalidade está fechada." });
}, 30_000);

it("só reduz o descanso com aceite da secretaria, e registra a decisão", async () => {
  const { local, nuvem, post, abrirCaixa, sortear, ordem, integrantes, sincronizar, retrato } = await iniciar((db) => pagar(db, INDIVIDUAL, 0, 2, { intervalo_minimo_descanso: 0 }));
  const caixa = await abrirCaixa(), voltaId = await sortear(INDIVIDUAL);
  const fila = await ordem(voltaId);
  const [integrante] = await integrantes(fila[1]?.inscricao_id ?? "");
  const [pessoa] = await local.db.select().from(competidores).where(eq(competidores.id, integrante?.competidor_id ?? ""));
  if (!pessoa) throw new Error("Competidor ausente.");
  for (const { db } of [local, nuvem]) await db.update(modalidades).set({ intervalo_minimo_descanso: 4 }).where(eq(modalidades.id, INDIVIDUAL));
  const equipe = { modalidade_id: INDIVIDUAL, membros: [{ cpf: pessoa.cpf, nome: pessoa.nome }] };
  expect((await post(previa, "SECRETARIA", equipe)).json()).toMatchObject({ encaixe: { posicao: 3, equipes_na_frente: 2, descanso_reduzido: true } });
  expect((await post(turbo, "SECRETARIA", { ...pagamento(caixa), ...equipe })).json()).toEqual({ erro: "Não há posição que respeite o descanso configurado." });
  const aceita = await post(turbo, "SECRETARIA", { ...pagamento(caixa), ...equipe, aceitar_descanso_reduzido: true });
  expect(aceita.statusCode, aceita.body).toBe(201);
  expect(aceita.json()).toMatchObject({ posicao: 3 });
  const auditoria = () => local.db.select().from(audit_logs).where(eq(audit_logs.acao, "ENCAIXE_DESCANSO_REDUZIDO"));
  expect(await auditoria()).toMatchObject([{ entidade_alvo: "inscricoes", registro_id: aceita.json().inscricao_id, valor_novo_json: JSON.stringify({ volta_id: voltaId, posicao: 3, descanso_minimo: 4 }) }]);
  // Havendo posição com descanso, o aceite enviado à toa não reduz nada nem gera registro.
  const folgada = await post(turbo, "SECRETARIA", { ...pagamento(caixa), modalidade_id: INDIVIDUAL, membros: [MARIA], aceitar_descanso_reduzido: true });
  expect(folgada.statusCode, folgada.body).toBe(201);
  expect(await auditoria()).toHaveLength(1);
  await sincronizar();
  expect(await retrato(nuvem)).toEqual(await retrato(local));
}, 30_000);

it("não usa equipe pulada para completar o descanso de quem é encaixado", async () => {
  const { local, nuvem, post, abrirCaixa, sortear, chamarPrimeira, ordem, integrantes, julgar, sincronizar, retrato } = await iniciar((db) => pagar(db, INDIVIDUAL, 0, 4, { intervalo_minimo_descanso: 0 }));
  const caixa = await abrirCaixa(), voltaId = await sortear(INDIVIDUAL);
  await chamarPrimeira();
  const [primeira, segunda] = await ordem(voltaId);
  if (!primeira || !segunda) throw new Error("Fila incompleta.");
  await julgar(voltaId, primeira.inscricao_id, "POSITIVA");
  const pulo = await post(`canchas/${CANCHA}/pular`, "NARRADOR", { client_mutation_id: v7(), device_id: "narrador", volta_id: voltaId, inscricao_id: segunda.inscricao_id, motivo: "Não apareceu na brete" });
  expect(pulo.statusCode, pulo.body).toBe(200);
  const [integrante] = await integrantes(primeira.inscricao_id);
  const [pessoa] = await local.db.select().from(competidores).where(eq(competidores.id, integrante?.competidor_id ?? ""));
  if (!pessoa) throw new Error("Competidor ausente.");
  await sincronizar();
  for (const { db } of [local, nuvem]) await db.update(modalidades).set({ intervalo_minimo_descanso: 3 }).where(eq(modalidades.id, INDIVIDUAL));
  // Até o fim da fila há três posições no meio, mas só duas equipes vão correr.
  const equipe = { modalidade_id: INDIVIDUAL, membros: [{ cpf: pessoa.cpf, nome: pessoa.nome }] };
  expect((await post(previa, "SECRETARIA", equipe)).json()).toMatchObject({ encaixe: { posicao: 5, equipes_na_frente: 2, descanso_reduzido: true } });
  expect((await post(turbo, "SECRETARIA", { ...pagamento(caixa), ...equipe })).json()).toEqual({ erro: "Não há posição que respeite o descanso configurado." });
  // Com mais uma equipe na fila o intervalo se completa, e a nuvem chega ao mesmo lugar.
  expect((await post(turbo, "SECRETARIA", { ...pagamento(caixa), modalidade_id: INDIVIDUAL, membros: [MARIA] })).statusCode).toBe(201);
  const aceita = await post(turbo, "SECRETARIA", { ...pagamento(caixa), ...equipe });
  expect([aceita.statusCode, aceita.json().posicao]).toEqual([201, 6]);
  await sincronizar();
  expect(await retrato(nuvem)).toEqual(await retrato(local));
}, 30_000);

it("elimina na hora, vende uma recompra dentro da volta de corte e recusa a segunda", async () => {
  const { local, nuvem, post, abrirCaixa, sortear, chamarPrimeira, ordem, integrantes, julgar, sincronizar, retrato } = await iniciar((db) => pagar(db, DUELO, 0, 3, { intervalo_minimo_descanso: 0 }));
  const caixa = await abrirCaixa(), voltaId = await sortear(DUELO);
  const recomprar = (id: string, extra: object = {}) => post(`rodeios/${RODEIO}/inscricoes/${id}/recompra`, "SECRETARIA", { ...pagamento(caixa), ...extra });
  const eliminado = async (id: string) => (await local.db.select().from(inscricoes).where(eq(inscricoes.id, id)))[0]?.eliminado;
  const [a, b] = (await ordem(voltaId)).map((item) => item.inscricao_id);
  if (!a || !b) throw new Error("Fila incompleta.");
  await chamarPrimeira();
  expect((await recomprar(a)).json()).toEqual({ erro: "A equipe ainda está na prova. A recompra só vale depois da eliminação." });

  // Armada desfeita dentro do prazo devolve a equipe à prova e fecha a recompra.
  const engano = await julgar(voltaId, a, "NEGATIVA");
  expect(await eliminado(a)).toBe(1);
  expect((await post(`canchas/${CANCHA}/julgamentos/${engano}/desfazer`, "JUIZ", { client_mutation_id: v7(), device_id: "tablet" })).statusCode).toBe(200);
  expect(await eliminado(a)).toBe(0);
  expect((await recomprar(a)).statusCode).toBe(409);
  await julgar(voltaId, a, "NEGATIVA");
  expect(await eliminado(a)).toBe(1);

  expect((await post(previa, "SECRETARIA", { inscricao_id: a })).json()).toMatchObject({ tipo: "RECOMPRA", valor_centavos: 15000, encaixe: { posicao: 4, descanso_reduzido: false }, integrantes: [{ situacao: "IGUAL", conferir: [] }] });
  expect((await recomprar(v7())).statusCode).toBe(404);
  expect((await post(`rodeios/${RODEIO}/inscricoes/${a}/recompra`, "NARRADOR", pagamento(caixa))).statusCode).toBe(403);
  const pedido = pagamento(caixa);
  const recompra = await recomprar(a, pedido);
  expect(recompra.statusCode, recompra.body).toBe(201);
  expect((await recomprar(a, pedido)).json()).toEqual(recompra.json());
  expect((await recomprar(b, pedido)).statusCode).toBe(409);
  expect(textoDoComprovante(recompra.json().comprovante_base64)).toContain("COMPROVANTE DE RECOMPRA");
  const id: string = recompra.json().inscricao_id;
  const [origem] = await local.db.select().from(inscricoes).where(eq(inscricoes.id, a));
  expect(await local.db.select().from(inscricoes).where(eq(inscricoes.id, id))).toMatchObject([{ is_recompra: 1, inscricao_origem_id: a, status_pagamento: "PAGO", valor_pago_centavos: 15000, modo_turbo: 0, nome_equipe: origem?.nome_equipe, eliminado: 0 }]);
  expect(await local.db.select().from(transacoes_financeiras).where(eq(transacoes_financeiras.inscricao_id, id))).toMatchObject([{ tipo: "RECOMPRA", valor_bruto_centavos: 15000 }]);
  expect((await integrantes(id)).map(({ competidor_id }) => competidor_id)).toEqual((await integrantes(a)).map(({ competidor_id }) => competidor_id));

  // A segunda chance também cai: o limite da modalidade vale para a equipe inteira, pela inscrição original ou pela recompra.
  expect((await recomprar(id)).json()).toEqual({ erro: "A equipe ainda está na prova. A recompra só vale depois da eliminação." });
  for (const { inscricao_id } of (await ordem(voltaId)).slice(1)) await julgar(voltaId, inscricao_id, inscricao_id === id ? "NEGATIVA" : "POSITIVA");
  for (const alvo of [a, id]) expect((await recomprar(alvo)).json()).toEqual({ erro: "A equipe já usou todas as recompras permitidas." });
  expect(await sincronizar()).toContain("RECOMPRA_CRIADA");
  expect(await retrato(nuvem)).toEqual(await retrato(local));
}, 30_000);

it("não vende recompra nem inscrição nova depois que a volta termina, nem recompra em modalidade por pontos", async () => {
  const { local, nuvem, post, abrirCaixa, sortear, chamarPrimeira, ordem, julgar, sincronizar, retrato } = await iniciar(async (db) => { await pagar(db, DUELO, 0, 3, { intervalo_minimo_descanso: 0 }); await pagar(db, INDIVIDUAL, 0, 1); });
  const caixa = await abrirCaixa(), voltaId = await sortear(DUELO);
  const [a] = (await ordem(voltaId)).map((item) => item.inscricao_id);
  if (!a) throw new Error("Fila incompleta.");
  await chamarPrimeira();
  const erro = await julgar(voltaId, a, "NEGATIVA");
  const recomprar = (id: string) => post(`rodeios/${RODEIO}/inscricoes/${id}/recompra`, "SECRETARIA", pagamento(caixa));
  // A revisão da comissão muda a eliminação na hora, nos dois sentidos.
  const revisar = (id: string, resultado_binario: string) => post(`canchas/${CANCHA}/julgamentos/${id}/revisar`, "JUIZ_CHEFE", { client_mutation_id: v7(), device_id: "comissao", pin: "333333", motivo: "Vídeo conferido pela comissão", resultado_binario });
  const eliminado = async () => (await local.db.select().from(inscricoes).where(eq(inscricoes.id, a)))[0]?.eliminado;
  const absolvida = await revisar(erro, "POSITIVA");
  expect(absolvida.statusCode, absolvida.body).toBe(200);
  expect(await eliminado()).toBe(0);
  expect((await recomprar(a)).statusCode).toBe(409);
  expect((await revisar(absolvida.json().julgamento_id, "NEGATIVA")).statusCode).toBe(200);
  expect(await eliminado()).toBe(1);
  await sincronizar();
  expect(await retrato(nuvem)).toEqual(await retrato(local));
  const [pontos] = await local.db.select().from(inscricoes).where(and(eq(inscricoes.modalidade_id, INDIVIDUAL), eq(inscricoes.status_pagamento, "PAGO")));
  expect((await recomprar(pontos?.id ?? "")).json()).toEqual({ erro: "Esta modalidade não permite recompra." });
  await local.db.update(voltas_baterias).set({ status: "ENCERRADA", encerrada_em: new Date().toISOString() }).where(eq(voltas_baterias.id, voltaId));
  expect((await recomprar(a)).json()).toEqual({ erro: "A recompra só vale durante a volta em que a equipe foi eliminada." });
  const nova = await post(turbo, "SECRETARIA", { ...pagamento(caixa), modalidade_id: DUELO, membros: [MARIA] });
  expect(nova.json()).toEqual({ erro: "A primeira volta já terminou. A modalidade não recebe novas inscrições." });
}, 30_000);

it("pede conferência quando o CPF contradiz o cadastro e registra só o nome dos campos", async () => {
  const { local, nuvem, post, abrirCaixa, sincronizar, retrato } = await iniciar();
  const caixa = await abrirCaixa();
  const [pessoa] = await local.db.select().from(competidores).where(eq(competidores.nome, "Tiago Cardoso"));
  if (!pessoa) throw new Error("Competidor ausente.");
  const informado = { cpf: pessoa.cpf, nome: "Thiago Cardozo", data_nascimento: anosAtras(33) };
  const inscrever = (modalidade_id: string, conferencias?: object[]) => post(turbo, "SECRETARIA", { ...pagamento(caixa), modalidade_id, membros: [informado], conferencias });
  const pendencia = await inscrever(INDIVIDUAL);
  expect(pendencia.statusCode).toBe(409);
  expect(pendencia.json()).toEqual({ erro: "Confira o cadastro dos integrantes antes de receber o pagamento.", conferir: [{ cpf: pessoa.cpf, nome: pessoa.nome, campos: ["nome", "data_nascimento"] }] });
  expect((await post(previa, "SECRETARIA", { modalidade_id: INDIVIDUAL, membros: [informado] })).json()).toMatchObject({ integrantes: [{ nome: pessoa.nome, situacao: "CONFERIR", conferir: ["nome", "data_nascimento"] }] });
  // Decidida a divergência, a prévia já confere a idade que vai valer: a recusa aparece antes de a equipe pagar.
  const comDecisao = async (data_nascimento: string, decisao: string) => (await post(previa, "SECRETARIA", { modalidade_id: INDIVIDUAL, membros: [{ ...informado, data_nascimento }], conferencias: [{ cpf: pessoa.cpf, decisao }] })).json();
  expect(await comDecisao(informado.data_nascimento, "USAR_INFORMADO")).toMatchObject({ integrantes: [{ nome: informado.nome, situacao: "COMPLETADO", conferir: [] }] });
  expect(await comDecisao(anosAtras(12), "USAR_INFORMADO")).toEqual({ erro: "Confira a equipe, a idade e o consentimento do responsável." });
  expect(await comDecisao(anosAtras(12), "MANTER_CADASTRO")).toMatchObject({ integrantes: [{ nome: pessoa.nome, situacao: "IGUAL" }] });

  const mantida = await inscrever(INDIVIDUAL, [{ cpf: pessoa.cpf, decisao: "MANTER_CADASTRO" }]);
  expect(mantida.statusCode, mantida.body).toBe(201);
  expect(await local.db.select().from(competidores).where(eq(competidores.id, pessoa.id))).toEqual([pessoa]);
  const corrigida = await inscrever(DUELO, [{ cpf: pessoa.cpf, decisao: "USAR_INFORMADO" }]);
  expect(corrigida.statusCode, corrigida.body).toBe(201);
  const [atualizada] = await local.db.select().from(competidores).where(eq(competidores.id, pessoa.id));
  expect(atualizada).toMatchObject({ nome: informado.nome, data_nascimento: informado.data_nascimento, cpf: pessoa.cpf });
  const auditorias = await local.db.select().from(audit_logs).where(eq(audit_logs.acao, "CONFERIR_CADASTRO")).orderBy(asc(audit_logs.id));
  expect(auditorias.map(({ registro_id, valor_novo_json }) => [registro_id, valor_novo_json])).toEqual([
    [pessoa.id, JSON.stringify({ decisao: "MANTER_CADASTRO", campos: ["nome", "data_nascimento"] })], [pessoa.id, JSON.stringify({ decisao: "USAR_INFORMADO", campos: ["nome", "data_nascimento"] })]]);
  await sincronizar();
  expect(await retrato(nuvem)).toEqual(await retrato(local));
  expect(await nuvem.db.select().from(competidores).where(eq(competidores.id, pessoa.id))).toEqual([atualizada]);
}, 30_000);

it("une na nuvem a pessoa cadastrada dos dois lados e segue sincronizando a volta inteira", async () => {
  const { local, nuvem, hub, tokens, post, abrirCaixa, sortear, chamarPrimeira, ordem, julgar, sincronizar } = await iniciar((db) => pagar(db, INDIVIDUAL, 0, 1, { intervalo_minimo_descanso: 0 }));
  // Depois que o Hub copiou os dados, a mesma pessoa entra na nuvem por outro caminho, menor de idade e sem responsável.
  const agora = new Date().toISOString(), idNuvem = v7();
  await nuvem.db.insert(competidores).values({ id: idNuvem, cpf: MARIA.cpf, nome: MARIA.nome, data_nascimento: anosAtras(16), telefone_whatsapp: "55999990000", created_at: agora, updated_at: agora });
  const caixa = await abrirCaixa();
  const inscrita = await post(turbo, "SECRETARIA", { ...pagamento(caixa), modalidade_id: INDIVIDUAL, membros: [{ ...MARIA, genero: "F" }] });
  expect(inscrita.statusCode, inscrita.body).toBe(201);
  const [noHub] = await local.db.select().from(competidores).where(eq(competidores.cpf, MARIA.cpf));
  expect(noHub?.id).not.toBe(idNuvem);

  const voltaId = await sortear(INDIVIDUAL);
  await chamarPrimeira();
  for (const { inscricao_id } of await ordem(voltaId)) await julgar(voltaId, inscricao_id, "POSITIVA");
  const conferencia = await hub.inject({ method: "GET", url: `/api/v1/canchas/${CANCHA}/voltas/${voltaId}/previa-homologacao`, headers: { authorization: `Bearer ${tokens.JUIZ_CHEFE}` } });
  const homologada = await post(`canchas/${CANCHA}/voltas/${voltaId}/homologar`, "JUIZ_CHEFE", { client_mutation_id: v7(), device_id: "comissao", pin: "333333", motivo: "Conferência da comissão", versao_previa: conferencia.json().versao });
  expect(homologada.statusCode, homologada.body).toBe(200);
  // Uma segunda inscrição da mesma pessoa usa o vínculo já criado, sem repetir o aviso.
  expect((await post(turbo, "SECRETARIA", { ...pagamento(caixa), modalidade_id: DUELO, membros: [MARIA] })).statusCode).toBe(201);
  expect(await sincronizar()).toContain("VOLTA_HOMOLOGADA_PIN");

  expect(await nuvem.db.select().from(competidores_vinculos_hub)).toMatchObject([{ competidor_hub_id: noHub?.id, competidor_id: idNuvem }]);
  // Nada que a nuvem sabia se perde, e o que faltava é completado.
  expect(await nuvem.db.select().from(competidores).where(eq(competidores.cpf, MARIA.cpf))).toMatchObject([{ id: idNuvem, data_nascimento: anosAtras(16), genero: "F", telefone_whatsapp: "55999990000", responsavel_legal_nome: null }]);
  expect(await nuvem.db.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscrita.json().inscricao_id))).toMatchObject([{ competidor_id: idNuvem }]);
  expect((await nuvem.db.select().from(ordem_chamada).where(eq(ordem_chamada.inscricao_id, inscrita.json().inscricao_id)))[0]?.competidor_atual_id).toBe(idNuvem);
  // A inscrição já aconteceu e não some; a pendência do menor fica registrada para a comissão resolver.
  expect(await nuvem.db.select().from(audit_logs).where(eq(audit_logs.acao, "CADASTRO_DIVERGENTE"))).toMatchObject([{ registro_id: idNuvem, valor_novo_json: JSON.stringify({ campos: [], menor_sem_consentimento: true }) }]);
  expect(await nuvem.db.select().from(voltas_baterias).where(eq(voltas_baterias.id, voltaId))).toEqual(await local.db.select().from(voltas_baterias).where(eq(voltas_baterias.id, voltaId)));
}, 30_000);

it("completa o cadastro pelo CPF ou nome, com quem já participou de outros rodeios da entidade", async () => {
  const antiga = { id: v7(), cpf: MARIA.cpf, nome: "Conceição Ávila", data_nascimento: anosAtras(40) }, alheia = { id: v7(), cpf: JOSE.cpf, nome: "Conceição Fora" };
  const { hub, post } = await iniciar(async (db) => {
    const agora = new Date().toISOString(), modalidade = v7(), inscricao = v7();
    await db.insert(competidores).values([{ ...antiga, created_at: agora, updated_at: agora }, { ...alheia, created_at: agora, updated_at: agora }]);
    const [base] = await db.select().from(modalidades).where(eq(modalidades.id, INDIVIDUAL));
    if (!base) throw new Error("Modalidade ausente.");
    const escopo = { tenant_id: base.tenant_id, rodeio_id: "018f7f11-0000-7000-8000-000000000003" };
    await db.insert(modalidades).values({ ...base, ...escopo, id: modalidade, cancha_padrao_id: null });
    await db.insert(inscricoes).values({ ...escopo, id: inscricao, client_mutation_id: v7(), modalidade_id: modalidade, codigo_formacao: "ON-0001", valor_devido_centavos: 0, created_at: agora, updated_at: agora });
    await db.insert(inscricao_membros).values({ id: v7(), inscricao_id: inscricao, competidor_id: antiga.id, ordem_na_equipe: 1 });
  });
  const buscar = (busca: string) => post(`rodeios/${RODEIO}/competidores/busca`, "SECRETARIA", { busca });
  const abrir = (corpo: object) => post(`rodeios/${RODEIO}/competidores/cadastro`, "SECRETARIA", corpo);
  // A lista só separa homônimos: quem não foi escolhido não tem CPF completo nem nascimento mostrados.
  const achado = { nome: antiga.nome, cpf_parcial: antiga.cpf.slice(3, 9), do_quadro_social: false };
  const porNome = await buscar("conceicao av");
  expect(porNome.statusCode, porNome.body).toBe(200);
  expect(porNome.headers["cache-control"]).toBe("no-store");
  expect(porNome.json()).toEqual({ encontrados: [achado] });
  // Cadastro de outra entidade não viaja para este Hub.
  expect((await buscar("Conceição")).json()).toEqual({ encontrados: [achado] });
  expect((await buscar("silveira")).json().encontrados.length).toBeGreaterThan(1);
  for (const recusada of ["ab", "529", "1 2 3", antiga.cpf]) expect((await buscar(recusada)).statusCode).toBe(422);

  // O cadastro inteiro vem de uma pessoa por vez: a escolhida na lista ou a do CPF completo.
  const cadastro = { competidor: { cpf: antiga.cpf, nome: antiga.nome, data_nascimento: antiga.data_nascimento, genero: null, entidade_padrao_id: null, responsavel_registrado: false, do_quadro_social: false } };
  const escolhida = await abrir({ nome: achado.nome, cpf_parcial: achado.cpf_parcial });
  expect(escolhida.statusCode, escolhida.body).toBe(200);
  expect(escolhida.headers["cache-control"]).toBe("no-store");
  expect(escolhida.json()).toEqual(cadastro);
  expect((await abrir({ cpf: "52998224725" })).json()).toEqual(cadastro);
  for (const ninguem of [{ cpf: alheia.cpf }, { nome: alheia.nome, cpf_parcial: alheia.cpf.slice(3, 9) }, { nome: achado.nome, cpf_parcial: "000000" }]) expect((await abrir(ninguem)).json()).toEqual({ competidor: null });
  for (const incompleto of [{}, { nome: achado.nome }, { cpf_parcial: achado.cpf_parcial }, { cpf: "52998224724" }]) expect((await abrir(incompleto)).statusCode).toBe(422);
  for (const [rota, corpo] of [["busca", { busca: "silveira" }], ["cadastro", { cpf: antiga.cpf }]] as const) {
    expect((await post(`rodeios/${RODEIO}/competidores/${rota}`, "NARRADOR", corpo)).statusCode).toBe(403);
    expect((await hub.inject({ method: "POST", url: `/api/v1/rodeios/${RODEIO}/competidores/${rota}`, payload: corpo })).statusCode).toBe(401);
  }
}, 30_000);
