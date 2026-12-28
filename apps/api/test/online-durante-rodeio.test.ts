import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { cobrancaPublicaSchema, pendenciaOnlineSchema, recompraPublicaRespostaSchema, TERMO_INSCRICAO } from "@gestao-campeira/contracts";
import { audit_logs, competidores, entradas_hub, entradas_hub_cursores, inscricoes, local_event_store, modalidades, pre_inscricoes_fila, transacoes_financeiras } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { receberEntradas } from "../src/sync/entradas.js";
import { prepararBancos } from "./apoio-bancos.js";
import { avisarPagamento, CANCHA, comprar, DUELO, INDIVIDUAL, iniciarOperacao, RODEIO, SLUG } from "./apoio-operacao.js";
import type { Banco, Compra, Operacao } from "./apoio-operacao.js";
import { comNuvemAtualizada } from "./apoio-troca.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-online", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterEach(async () => { await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());
type Preparar = NonNullable<Parameters<typeof iniciarOperacao>[1]>;
const iniciar = async (preparar?: Preparar) => (operacao = await iniciarOperacao(modelo, preparar));

const MARIA = { cpf: "52998224725", nome: "Maria Aparecida Rolim", data_nascimento: "1990-05-10", genero: "F" }, JOSE = { cpf: "11144477735", nome: "José Antônio Prestes", data_nascimento: "1985-02-01", genero: "M" };
const termo_aceite_versao = TERMO_INSCRICAO.versao;
const rotaPendentes = `rodeios/${RODEIO}/inscricoes/online-pendentes`;
const rotaDecisao = (inscricaoId: string) => `rodeios/${RODEIO}/inscricoes/${inscricaoId}/decisao-online`;
type Cloud = Operacao["cloud"];
const situacaoPublica = async (cloud: Cloud, { inscricao_id }: Compra) => cobrancaPublicaSchema.parse((await cloud.inject({ method: "GET", url: `/api/v1/publico/rodeios/${SLUG}/cobrancas/${inscricao_id}` })).json()).situacao;
const listar = async ({ get }: Operacao) => {
  const resposta = await get(rotaPendentes, "SECRETARIA");
  expect(resposta.statusCode, resposta.body).toBe(200);
  expect(resposta.headers["cache-control"]).toBe("no-store");
  return z.strictObject({ pendentes: z.array(pendenciaOnlineSchema) }).parse(resposta.json()).pendentes;
};
const preFila = (cloud: Cloud, corpo: object, client_mutation_id = v7()) => cloud.inject({ method: "POST", url: `/api/v1/publico/rodeios/${SLUG}/pre-fila`, payload: { client_mutation_id, termo_aceite_versao, ...corpo } });
const motivo = "Decisão tomada pela comissão no dia da prova";
const decidir = (compra: Compra, corpo: object) => ({ client_mutation_id: v7(), device_id: "balcao", transacao_id: compra.transacao_id, ...corpo });

/** Inscrições já pagas antes do rodeio, com uma armada por laçador para a volta andar rápido. */
async function pagarAntes(db: Banco["db"], modalidadeId: string, quantidade: number, campos: Partial<typeof modalidades.$inferInsert> = {}): Promise<string[]> {
  const ids = (await db.select({ id: inscricoes.id }).from(inscricoes).where(eq(inscricoes.modalidade_id, modalidadeId)).orderBy(asc(inscricoes.id)).limit(quantidade)).map(({ id }) => id);
  expect(ids).toHaveLength(quantidade);
  await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(inArray(inscricoes.id, ids));
  const [modalidade] = await db.select().from(modalidades).where(eq(modalidades.id, modalidadeId));
  if (!modalidade) throw new Error("Modalidade ausente.");
  const regras = z.record(z.string(), z.unknown()).parse(JSON.parse(modalidade.config_regras_json));
  await db.update(modalidades).set({ config_regras_json: JSON.stringify({ ...regras, armadas_por_volta: 1, armadas_por_integrante: [1] }), intervalo_minimo_descanso: 0, ...campos }).where(eq(modalidades.id, modalidadeId));
  return ids;
}
const conferirEspelho = async ({ local, nuvem, retrato }: Operacao) => { expect(await retrato(nuvem)).toEqual(await retrato(local)); };

it("leva ao balcão o código de pré-fila criado depois do início do rodeio", async () => {
  const op = await iniciar();
  const { cloud, local, nuvem, post, receber, sincronizar, abrirCaixa } = op;
  const caixa = await abrirCaixa();
  // O que já existia veio na cópia inicial; ler de novo não muda nada.
  await receber();
  const pedido = v7();
  const criada = await preFila(cloud, { modalidade_id: INDIVIDUAL, membros: [MARIA] }, pedido);
  expect(criada.statusCode, criada.body).toBe(201);
  expect((await preFila(cloud, { modalidade_id: INDIVIDUAL, membros: [MARIA] }, pedido)).json()).toEqual(criada.json());
  const { codigo_curto } = criada.json();
  const resgate = { client_mutation_id: v7(), codigo_curto, sessao_caixa_id: caixa, device_id: "balcao", metodo: "PIX" };
  expect((await post(`rodeios/${RODEIO}/inscricoes/turbo`, "SECRETARIA", resgate)).statusCode).toBe(404);

  expect(await receber()).toBe(1);
  expect(await receber()).toBe(0);
  const inscricao = await post(`rodeios/${RODEIO}/inscricoes/turbo`, "SECRETARIA", resgate);
  expect(inscricao.statusCode, inscricao.body).toBe(201);
  expect(inscricao.json().codigo_formacao).toBe("SEC-0001");

  // A nuvem ainda não sabe do resgate. Anunciar o código de novo não devolve ao balcão uma pré-fila já usada, e o cursor não volta.
  const [anunciada] = await nuvem.db.select().from(entradas_hub).where(eq(entradas_hub.tipo, "PRE_FILA")).orderBy(desc(entradas_hub.seq)).limit(1);
  if (!anunciada) throw new Error("Entrada ausente.");
  const { seq, ...repetida } = anunciada;
  await nuvem.db.insert(entradas_hub).values(repetida);
  expect(await receber()).toBe(1);
  const [cursor] = await local.db.select().from(entradas_hub_cursores);
  expect(cursor?.seq).toBe(seq + 1);
  await expect(local.db.update(entradas_hub_cursores).set({ seq })).rejects.toThrow();
  const [resgatada] = await local.db.select().from(pre_inscricoes_fila).where(eq(pre_inscricoes_fila.codigo_curto, codigo_curto));
  expect(resgatada?.status).toBe("RESGATADA");
  expect(await sincronizar()).toContain("PRE_FILA_RESGATADA");
  await conferirEspelho(op);
}, 40_000);

it("recusa pré-fila de modalidade que não recebe mais inscrição", async () => {
  const { cloud, post, sincronizar, sortear } = await iniciar((db) => pagarAntes(db, INDIVIDUAL, 3, { permite_inscricao_porteira_aberta: 0 }));
  await sortear(INDIVIDUAL);
  await sincronizar();
  const tardia = await preFila(cloud, { modalidade_id: INDIVIDUAL, membros: [MARIA] });
  expect(tardia.statusCode, tardia.body).toBe(409);
  expect(tardia.json()).toEqual({ erro: "A modalidade não permite inscrição com a prova em andamento." });
  const porteira = await post(`modalidades/${DUELO}/porteira`, "DIRETOR_CAMPEIRO", { client_mutation_id: v7(), device_id: "diretor", acao: "FECHAR", motivo });
  expect(porteira.statusCode, porteira.body).toBe(200);
  await sincronizar();
  const fechada = await preFila(cloud, { modalidade_id: DUELO, membros: [MARIA] });
  expect(fechada.statusCode).toBe(409);
  expect(fechada.json()).toEqual({ erro: "A porteira desta modalidade está fechada." });
}, 40_000);

it("só inclui na prova o pagamento tardio que a secretaria aceitar, e o sorteio espera a decisão", async () => {
  let maria: Compra | undefined, jose: Compra | undefined;
  const op = await iniciar(async (db, cloud) => {
    await pagarAntes(db, INDIVIDUAL, 3);
    maria = await comprar(cloud, db, MARIA);
    jose = await comprar(cloud, db, JOSE);
  });
  if (!maria || !jose) throw new Error("Compras ausentes.");
  const { cloud, get, post, receber, sincronizar, sortear, ordem, pendentes } = op;
  expect(await listar(op)).toEqual([]);
  expect(await avisarPagamento(cloud, maria.transacao_id, maria.valor, "PAGO")).toBe("AGUARDANDO_HUB");
  expect(await avisarPagamento(cloud, jose.transacao_id, jose.valor, "PAGO")).toBe("AGUARDANDO_HUB");
  expect(await situacaoPublica(cloud, maria)).toBe("PAGA_AGUARDANDO_SECRETARIA");
  expect(await receber()).toBeGreaterThan(0);

  const lista = await listar(op);
  expect(lista.map(({ codigo_formacao }) => codigo_formacao)).toEqual([maria.codigo, jose.codigo]);
  expect(lista[0]).toMatchObject({ situacao: "PAGAMENTO_TARDIO", integrantes: [MARIA.nome], acoes: ["INCLUIR", "DEVOLVER"], impedimento: null, encaixe: null, valor_inscricao_centavos: 10_000, valor_pago_centavos: maria.valor, outras_inscricoes: [] });
  expect((await get(rotaPendentes, "JUIZ")).statusCode).toBe(403);
  expect(JSON.stringify(lista)).not.toContain(MARIA.cpf);

  const bloqueio = await post(`modalidades/${INDIVIDUAL}/voltas/gerar-ordem`, "DIRETOR_CAMPEIRO", { client_mutation_id: v7(), cancha_id: CANCHA, device_id: "diretor" });
  expect(bloqueio.statusCode).toBe(409);
  expect(bloqueio.json().erro).toBe(`Decida antes os pagamentos online pendentes desta modalidade: ${maria.codigo}, ${jose.codigo}.`);

  const inclusao = decidir(maria, { acao: "INCLUIR" });
  expect((await post(rotaDecisao(maria.inscricao_id), "DIRETOR_CAMPEIRO", inclusao)).statusCode).toBe(403);
  expect((await post(rotaDecisao(maria.inscricao_id), "SECRETARIA", { ...inclusao, transacao_id: jose.transacao_id })).statusCode).toBe(409);
  const respostas = await Promise.all([1, 2, 3].map(() => post(rotaDecisao(maria?.inscricao_id ?? ""), "SECRETARIA", inclusao)));
  expect(respostas.map(({ statusCode }) => statusCode)).toEqual([201, 201, 201]);
  expect(respostas[0]?.json()).toEqual({ inscricao_id: maria.inscricao_id, codigo_formacao: maria.codigo, status_pagamento: "PAGO", posicao: null });
  expect(respostas[2]?.json()).toEqual(respostas[0]?.json());
  expect((await post(rotaDecisao(maria.inscricao_id), "SECRETARIA", decidir(maria, { acao: "INCLUIR" }))).statusCode).toBe(409);
  expect((await post(rotaDecisao(jose.inscricao_id), "SECRETARIA", decidir(jose, { acao: "DEVOLVER", motivo: "curto" }))).statusCode).toBe(422);
  const devolucao = await post(rotaDecisao(jose.inscricao_id), "SECRETARIA", decidir(jose, { acao: "DEVOLVER", motivo }));
  expect(devolucao.statusCode, devolucao.body).toBe(201);
  expect(await listar(op)).toEqual([]);

  const volta = await sortear(INDIVIDUAL);
  const fila = (await ordem(volta)).map(({ inscricao_id }) => inscricao_id);
  expect(fila).toHaveLength(4);
  expect(fila).toContain(maria.inscricao_id);
  expect(fila).not.toContain(jose.inscricao_id);
  expect((await pendentes()).map(({ event_type }) => event_type)).toEqual(["INSCRICAO_ONLINE_DECIDIDA", "INSCRICAO_ONLINE_DECIDIDA", "ORDEM_VOLTA_GERADA"]);
  await sincronizar();
  await conferirEspelho(op);
  expect([await situacaoPublica(cloud, maria), await situacaoPublica(cloud, jose)]).toEqual(["PAGA", "PAGA_A_DEVOLVER"]);

  // O dinheiro devolvido no provedor chega ao Hub como estorno e não reabre decisão nenhuma.
  expect(await avisarPagamento(cloud, jose.transacao_id, jose.valor, "ESTORNADO")).toBe("AGUARDANDO_HUB");
  expect(await receber()).toBe(1);
  expect(await listar(op)).toEqual([]);
  expect(await situacaoPublica(cloud, jose)).toBe("ESTORNADA");
  await conferirEspelho(op);
}, 40_000);

it("encaixa o pagamento tardio na volta que está correndo, sem furar o descanso em silêncio", async () => {
  let compra: Compra | undefined;
  const op = await iniciar(async (db, cloud) => {
    await pagarAntes(db, INDIVIDUAL, 3);
    compra = await comprar(cloud, db, MARIA);
    // A mesma pessoa já está inscrita e paga: com descanso 9 e três equipes, nenhuma posição serve.
    const repetida = await comprar(cloud, db, MARIA);
    expect(await avisarPagamento(cloud, repetida.transacao_id, repetida.valor, "PAGO")).toBe("APLICADO");
  });
  if (!compra) throw new Error("Compra ausente.");
  const { cloud, local, post, receber, sincronizar, sortear, ordem } = op;
  const volta = await sortear(INDIVIDUAL);
  await sincronizar();
  // O descanso muda depois do sorteio para obrigar o encaixe a decidir.
  for (const { db } of [op.local, op.nuvem]) await db.update(modalidades).set({ intervalo_minimo_descanso: 9 }).where(eq(modalidades.id, INDIVIDUAL));
  await avisarPagamento(cloud, compra.transacao_id, compra.valor, "PAGO");
  await receber();
  const [pendente] = await listar(op);
  expect(pendente).toMatchObject({ acoes: ["INCLUIR", "DEVOLVER"], encaixe: { numero_volta: 1, posicao: 5, equipes_na_frente: 4, descanso_reduzido: true } });
  expect(pendente?.outras_inscricoes).toHaveLength(1);
  const rota = rotaDecisao(compra.inscricao_id);
  const semAceite = await post(rota, "SECRETARIA", decidir(compra, { acao: "INCLUIR" }));
  expect(semAceite.statusCode).toBe(409);
  expect(semAceite.json()).toEqual({ erro: "Não há posição que respeite o descanso configurado." });
  const aceita = await post(rota, "SECRETARIA", decidir(compra, { acao: "INCLUIR", aceitar_descanso_reduzido: true }));
  expect(aceita.statusCode, aceita.body).toBe(201);
  expect(aceita.json()).toMatchObject({ status_pagamento: "PAGO", posicao: 5 });
  expect((await ordem(volta)).at(-1)).toMatchObject({ inscricao_id: compra.inscricao_id, inserido_porteira_aberta: 1, status: "AGUARDANDO" });
  const auditoria = await local.db.select().from(audit_logs).where(eq(audit_logs.registro_id, compra.inscricao_id));
  expect(auditoria.map(({ acao }) => acao).sort()).toEqual(["ENCAIXE_DESCANSO_REDUZIDO", "PAGAMENTO_ONLINE_INCLUIDO"]);
  await sincronizar();
  await conferirEspelho(op);
}, 40_000);

it("deixa a direção decidir o estorno e nunca tira da prova quem já está na ordem de chamada", async () => {
  const compras: Compra[] = [];
  const op = await iniciar(async (db, cloud) => {
    await pagarAntes(db, INDIVIDUAL, 2);
    for (const membro of [MARIA, JOSE]) {
      const compra = await comprar(cloud, db, membro);
      expect(await avisarPagamento(cloud, compra.transacao_id, compra.valor, "PAGO")).toBe("APLICADO");
      compras.push(compra);
    }
  });
  const [maria, jose] = compras;
  if (!maria || !jose) throw new Error("Compras ausentes.");
  const { cloud, local, post, receber, sincronizar, sortear, ordem } = op;
  await avisarPagamento(cloud, maria.transacao_id, maria.valor, "ESTORNADO");
  await receber();
  expect(await listar(op)).toMatchObject([{ codigo_formacao: maria.codigo, situacao: "ESTORNO", acoes: ["RETIRAR", "MANTER"], impedimento: null }]);
  // O estorno sozinho não muda a inscrição.
  expect((await local.db.select().from(inscricoes).where(eq(inscricoes.id, maria.inscricao_id)))[0]?.status_pagamento).toBe("PAGO");
  expect((await post(rotaDecisao(maria.inscricao_id), "SECRETARIA", decidir(maria, { acao: "RETIRAR", motivo }))).statusCode).toBe(403);
  expect((await post(rotaDecisao(maria.inscricao_id), "SECRETARIA", decidir(maria, { acao: "INCLUIR" }))).statusCode).toBe(409);
  const retirada = await post(rotaDecisao(maria.inscricao_id), "DIRETOR_CAMPEIRO", decidir(maria, { acao: "RETIRAR", motivo }));
  expect(retirada.statusCode, retirada.body).toBe(201);
  expect(retirada.json()).toMatchObject({ status_pagamento: "ESTORNADO", posicao: null });

  const volta = await sortear(INDIVIDUAL);
  expect((await ordem(volta)).map(({ inscricao_id }) => inscricao_id)).not.toContain(maria.inscricao_id);
  await avisarPagamento(cloud, jose.transacao_id, jose.valor, "ESTORNADO");
  await receber();
  expect(await listar(op)).toMatchObject([{ codigo_formacao: jose.codigo, acoes: ["MANTER"], impedimento: "A equipe já está na ordem de chamada e não pode ser retirada da prova." }]);
  expect((await post(rotaDecisao(jose.inscricao_id), "PATRAO", decidir(jose, { acao: "RETIRAR", motivo }))).statusCode).toBe(409);
  expect((await post(rotaDecisao(jose.inscricao_id), "PATRAO", decidir(jose, { acao: "MANTER", motivo }))).statusCode).toBe(201);
  expect((await post(rotaDecisao(jose.inscricao_id), "PATRAO", decidir(jose, { acao: "MANTER", motivo }))).statusCode).toBe(409);
  expect(await listar(op)).toEqual([]);
  expect((await ordem(volta)).map(({ inscricao_id }) => inscricao_id)).toContain(jose.inscricao_id);
  await sincronizar();
  await conferirEspelho(op);
}, 40_000);

it("gera pelo celular o código de recompra só para quem é da equipe eliminada", async () => {
  const op = await iniciar((db) => pagarAntes(db, DUELO, 3));
  const { cloud, nuvem, post, receber, sincronizar, sortear, chamarPrimeira, ordem, julgar, integrantes, abrirCaixa } = op;
  const volta = await sortear(DUELO);
  await chamarPrimeira();
  const [primeira, segunda] = await ordem(volta);
  if (!primeira || !segunda) throw new Error("Ordem ausente.");
  await julgar(volta, primeira.inscricao_id, "NEGATIVA");
  const dados = async (inscricaoId: string) => {
    const [inscricao] = await nuvem.db.select().from(inscricoes).where(eq(inscricoes.id, inscricaoId));
    const [membro] = await integrantes(inscricaoId);
    const [pessoa] = await nuvem.db.select().from(competidores).where(eq(competidores.id, membro?.competidor_id ?? ""));
    if (!inscricao || !pessoa) throw new Error("Inscrição ausente.");
    return { codigo_formacao: inscricao.codigo_formacao, cpf: pessoa.cpf };
  };
  let ip = 10;
  const pedir = (corpo: object) => cloud.inject({ method: "POST", url: `/api/v1/publico/rodeios/${SLUG}/recompra`, payload: { client_mutation_id: v7(), termo_aceite_versao, ...corpo }, remoteAddress: `203.0.113.${ip}` });
  const caiu = await dados(primeira.inscricao_id), segue = await dados(segunda.inscricao_id);
  // Sem os eventos do Hub, a nuvem ainda vê a equipe na prova e não promete recompra.
  expect((await pedir(caiu)).statusCode).toBe(409);
  await sincronizar();

  const errado = await pedir({ ...caiu, cpf: MARIA.cpf }), inexistente = await pedir({ ...caiu, codigo_formacao: "ON-9999" });
  expect([errado.statusCode, inexistente.statusCode]).toEqual([404, 404]);
  expect(errado.json()).toEqual(inexistente.json());
  expect((await pedir(segue)).json()).toEqual({ erro: "A equipe ainda está na prova. A recompra só vale depois da eliminação." });
  expect((await pedir({ ...caiu, termo_aceite_versao: "0" })).statusCode).toBe(409);
  expect((await pedir({ ...caiu, codigo_formacao: "XX-0001" })).statusCode).toBe(422);
  const criada = await pedir({ ...caiu, codigo_formacao: caiu.codigo_formacao.toLowerCase() });
  expect(criada.statusCode, criada.body).toBe(201);
  const codigo = recompraPublicaRespostaSchema.parse(criada.json());
  expect(codigo.valor_centavos).toBe(15_000);
  expect((await pedir(caiu)).json()).toEqual(codigo);
  for (let tentativa = 0; tentativa < 12 && (await pedir({ ...caiu, cpf: MARIA.cpf })).statusCode !== 429; tentativa++);
  expect((await pedir(caiu)).statusCode).toBe(429);
  ip++;

  await receber();
  const recompra = await post(`rodeios/${RODEIO}/inscricoes/turbo`, "SECRETARIA", { client_mutation_id: v7(), codigo_curto: codigo.codigo_curto, sessao_caixa_id: await abrirCaixa(), device_id: "balcao", metodo: "DINHEIRO" });
  expect(recompra.statusCode, recompra.body).toBe(201);
  expect(await sincronizar()).toContain("RECOMPRA_CRIADA");
  await conferirEspelho(op);
  expect((await pedir(caiu)).statusCode).toBe(409);
}, 40_000);

it("entrega as entradas só ao Hub que tem autoridade, em lotes e sem pular nenhuma", async () => {
  const op = await iniciar();
  const { cloud, local, nuvem, lerEntradas, receber } = op;
  expect((await lerEntradas(0, "credencial-errada-com-mais-de-trinta-e-dois-caracteres")).statusCode).toBe(401);
  expect((await lerEntradas(0, undefined, v7())).statusCode).toBe(403);
  expect((await lerEntradas(0, undefined, undefined, "018f7f11-0000-7000-8000-000000000003")).statusCode).toBe(403);
  expect((await lerEntradas(-1)).statusCode).toBe(422);
  expect((await lerEntradas(0, undefined, "hub-sem-uuid")).statusCode).toBe(422);
  await receber();
  // Mais do que um lote de uma vez, como depois de uma queda longa da internet do parque.
  const [modelo_] = await nuvem.db.select().from(pre_inscricoes_fila).limit(1);
  if (!modelo_) throw new Error("Pré-fila ausente.");
  const quando = new Date().toISOString(), expira_em = new Date(Date.now() + 3_600_000).toISOString();
  for (let i = 0; i < 120; i++) {
    const id = v7();
    await nuvem.db.insert(pre_inscricoes_fila).values({ ...modelo_, id, codigo_curto: `Q${String(100 + i).replace(/\d/g, (digito) => "ABCDEFGHJK".charAt(Number(digito)))}`, created_at: quando, expira_em });
    await nuvem.db.insert(entradas_hub).values({ tenant_id: modelo_.tenant_id, rodeio_id: RODEIO, tipo: "PRE_FILA", registro_id: id, criado_em: quando });
  }
  const antes = (await local.db.select().from(pre_inscricoes_fila)).length;
  expect(await receber()).toBe(120);
  expect((await local.db.select().from(pre_inscricoes_fila)).length).toBe(antes + 120);
  expect(await receber()).toBe(0);
  // Código vencido enquanto o Hub estava sem internet não ocupa o balcão, mas também não trava a leitura.
  const vencida = v7();
  await nuvem.db.insert(pre_inscricoes_fila).values({ ...modelo_, id: vencida, codigo_curto: "ZZZ2", created_at: quando, expira_em: "2020-01-01T00:00:00.000Z" });
  await nuvem.db.insert(entradas_hub).values({ tenant_id: modelo_.tenant_id, rodeio_id: RODEIO, tipo: "PRE_FILA", registro_id: vencida, criado_em: quando });
  expect(await receber()).toBe(1);
  expect(await local.db.select().from(pre_inscricoes_fila).where(eq(pre_inscricoes_fila.id, vencida))).toEqual([]);
  expect(cloud.hasRoute({ method: "POST", url: "/api/v1/rodeios/:id/inscricoes/:inscId/decisao-online" })).toBe(false);
}, 40_000);

it("a nuvem recusa decisão adulterada e não altera nada", async () => {
  let compra: Compra | undefined;
  const op = await iniciar(async (db, cloud) => { compra = await comprar(cloud, db, MARIA); });
  if (!compra) throw new Error("Compra ausente.");
  const { cloud, nuvem, post, receber, pendentes, enviar, sincronizar, retrato, local } = op;
  await avisarPagamento(cloud, compra.transacao_id, compra.valor, "PAGO");
  await receber();
  expect((await post(rotaDecisao(compra.inscricao_id), "SECRETARIA", decidir(compra, { acao: "INCLUIR" }))).statusCode).toBe(201);
  const [evento] = await pendentes();
  if (!evento) throw new Error("Evento ausente.");
  const antes = await retrato(nuvem);
  const { comando, derivados } = z.object({ comando: z.record(z.string(), z.unknown()), derivados: z.record(z.string(), z.unknown()) }).parse(evento.payload);
  expect(await local.db.select().from(local_event_store)).toHaveLength(1);
  const adulterados = [
    { ...evento, payload: { comando, derivados: { ...derivados, status_pagamento: "CANCELADO" } } },
    { ...evento, payload: { comando: { ...comando, acao: "RETIRAR" }, derivados } },
    { ...evento, payload: { comando: { ...comando, transacao_id: v7() }, derivados } },
    { ...evento, occurred_at: new Date(Date.parse(evento.occurred_at) + 1000).toISOString() },
    { ...evento, cancha_id: CANCHA },
  ];
  for (const adulterado of adulterados) expect((await enviar([adulterado])).statusCode).toBe(409);
  expect((await enviar([{ ...evento, payload: { comando } }])).statusCode).toBe(422);
  expect(await retrato(nuvem)).toEqual(antes);
  await sincronizar();
  await conferirEspelho(op);
  const [auditoria] = await nuvem.db.select().from(audit_logs).where(and(eq(audit_logs.registro_id, compra.inscricao_id), eq(audit_logs.acao, "PAGAMENTO_ONLINE_INCLUIDO")));
  expect(JSON.parse(auditoria?.valor_novo_json ?? "{}")).toEqual({ status_pagamento: "PAGO", encaixe: null, transacao_id: compra.transacao_id });
}, 40_000);

it("continua recebendo quando a nuvem é atualizada durante o rodeio e manda colunas que este computador ainda não conhece", async () => {
  let maria: Compra | undefined;
  const op = await iniciar(async (db, cloud) => { maria = await comprar(cloud, db, MARIA); }), { cloud, local, nuvem, ligacao } = op;
  if (!maria) throw new Error("Compra ausente.");
  expect(await avisarPagamento(cloud, maria.transacao_id, maria.valor, "PAGO")).toBe("AGUARDANDO_HUB");
  const criada = await preFila(cloud, { modalidade_id: INDIVIDUAL, membros: [JOSE] });
  expect(criada.statusCode, criada.body).toBe(201);

  const lidas = await comNuvemAtualizada(op, (cloudApiUrl) => receberEntradas(local.db, { cloudApiUrl, token: ligacao.hubSyncToken, hubDeviceId: ligacao.hubDeviceId, sinal: new AbortController().signal }));
  expect(lidas).toEqual({ entradas: 2, leituras: 1 });
  const noHub = (banco: Banco) => banco.db.select().from(transacoes_financeiras).where(eq(transacoes_financeiras.id, maria?.transacao_id ?? ""));
  expect(await noHub(local)).toEqual(await noHub(nuvem));
  expect(await noHub(local)).toMatchObject([{ status: "PAGO" }]);
  expect(await local.db.select().from(pre_inscricoes_fila)).toEqual(expect.arrayContaining(await nuvem.db.select().from(pre_inscricoes_fila).where(eq(pre_inscricoes_fila.codigo_curto, criada.json().codigo_curto))));
  expect((await listar(op)).map(({ transacao_id }) => transacao_id)).toEqual([maria.transacao_id]);
}, 40_000);
