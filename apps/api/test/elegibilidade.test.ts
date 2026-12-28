import { and, eq } from "drizzle-orm";
import { cobrancaPublicaSchema, TERMO_INSCRICAO, TERMO_RESPONSAVEL } from "@gestao-campeira/contracts";
import { categorias, cobrancas_online, competidores, hub_authorities, inscricao_membros, inscricoes, modalidades, openDatabase, rodeios, transacoes_financeiras } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { criarApi } from "../src/app.js";
import { autorizacaoEmDia } from "../src/inscricoes/elegibilidade.js";
import { prepararBancos } from "./apoio-bancos.js";
import { avisarPagamento, CATEGORIA_VACA, INDIVIDUAL, iniciarOperacao, RODEIO, SEGREDO_WEBHOOK, SLUG, TENANT, VACA } from "./apoio-operacao.js";
import type { Banco, Operacao } from "./apoio-operacao.js";

/*
 * Uma pessoa tem um cadastro só, usado por todas as inscrições dela. Mudar o cadastro por causa de uma inscrição nova não pode tirar de regra uma antiga:
 * o banco do parque confere idade e autorização do responsável de cada integrante, e uma linha fora da regra deixaria o rodeio inteiro sem carregar.
 */
let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-elegibilidade", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterEach(async () => { await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());
type Cloud = Operacao["cloud"];
type Db = Banco["db"];

const CPF = "52998224725", anoAtual = new Date().getUTCFullYear();
const crianca = { cpf: CPF, nome: "João Pedro Prestes", data_nascimento: `${anoAtual - 9}-01-15`, genero: "M" };
const autorizada = { ...crianca, consentimento: { responsavel_legal_nome: "Mãe do João Pedro", responsavel_legal_cpf: "11144477735", consentimento_lgpd_em: new Date().toISOString(), consentimento_lgpd_versao: TERMO_RESPONSAVEL.versao } };
const adulto = { cpf: CPF, nome: "João Batista Prestes", data_nascimento: "1985-03-20", genero: "M" };
const infantil = { modalidade_id: VACA, categoria_id: CATEGORIA_VACA };
const pedir = (cloud: Cloud, corpo: object) => cloud.inject({ method: "POST", url: `/api/v1/publico/rodeios/${SLUG}/checkout`, payload: {
  client_mutation_id: v7(), metodo: "PIX", pagador: { nome: "Pagador de Teste", cpf: "11144477735" }, termo_aceite_versao: TERMO_INSCRICAO.versao, ciente_sem_reembolso: true, ...corpo } });
async function inscrever(cloud: Cloud, db: Db, corpo: object) {
  const resposta = await pedir(cloud, corpo);
  expect(resposta.statusCode, resposta.body).toBe(201);
  const { inscricao_id, codigo_formacao } = cobrancaPublicaSchema.parse(resposta.json());
  const [transacao] = await db.select().from(transacoes_financeiras).where(eq(transacoes_financeiras.inscricao_id, inscricao_id));
  if (!transacao) throw new Error("Cobrança ausente.");
  return { inscricao_id, codigo: codigo_formacao, transacao_id: transacao.id, valor: transacao.valor_bruto_centavos };
}
const vencer = (db: Db, inscricaoId: string) => db.update(cobrancas_online).set({ vence_em: "2026-01-01" }).where(eq(cobrancas_online.inscricao_id, inscricaoId));
async function cadastroDe(db: Db, cpf = CPF) {
  const [pessoa] = await db.select().from(competidores).where(eq(competidores.cpf, cpf));
  if (!pessoa) throw new Error("Cadastro ausente.");
  return pessoa;
}

it("não deixa uma inscrição nova apagar a autorização do responsável de uma antiga, e o parque carrega o rodeio", async () => {
  let antiga: Awaited<ReturnType<typeof inscrever>> | undefined, original: Awaited<ReturnType<typeof cadastroDe>> | undefined;
  operacao = await iniciarOperacao(modelo, async (db, cloud) => {
    antiga = await inscrever(cloud, db, { ...infantil, membros: [autorizada] });
    original = await cadastroDe(db);
    await vencer(db, antiga.inscricao_id);
    const recusada = await pedir(cloud, { modalidade_id: INDIVIDUAL, membros: [adulto] });
    expect(recusada.statusCode, recusada.body).toBe(422);
    expect(recusada.body).not.toMatch(/cadastr|autoriza[cç][aã]o de/i);
    expect(await cadastroDe(db)).toEqual(original);
    // O Pix antigo ainda pode cair, mesmo vencido.
    expect(await avisarPagamento(cloud, antiga.transacao_id, antiga.valor, "PAGO")).toBe("APLICADO");
  });
  const { local } = operacao;
  const [noParque] = await local.db.select().from(inscricoes).where(eq(inscricoes.id, antiga?.inscricao_id ?? ""));
  expect(noParque).toMatchObject({ status_pagamento: "PAGO", categoria_id: CATEGORIA_VACA });
  expect(await cadastroDe(local.db)).toEqual(original);
  expect(original).toMatchObject({ responsavel_legal_nome: "Mãe do João Pedro", responsavel_legal_cpf: "11144477735", data_nascimento: crianca.data_nascimento });
}, 40_000);

/** Banco da nuvem sozinho, sem começar o rodeio. */
async function soNuvem() {
  const copia = await modelo.copiar(), databaseUrl = copia.url("cloud.db"), banco = await openDatabase({ url: databaseUrl });
  const cloud = await criarApi({ jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", databaseUrl, pagamentos: { provedor: "SANDBOX", segredoWebhook: SEGREDO_WEBHOOK, taxas: { pix: { fixoCentavos: 199, percentualBps: 0 }, cartao: { fixoCentavos: 49, percentualBps: 299 } } } });
  const [rodeio] = await banco.db.select().from(rodeios).where(eq(rodeios.id, RODEIO));
  if (!rodeio) throw new Error("Rodeio ausente.");
  return { db: banco.db, cloud, rodeio, encerrar: async () => { banco.client.close(); await cloud.close(); await copia.apagar(); } };
}
const deslocar = (dia: string, dias: number) => new Date(Date.parse(dia) + dias * 86_400_000).toISOString().slice(0, 10);

it("não troca nem completa o cadastro quando isso tira outra inscrição da categoria ou da idade", async () => {
  const { db, cloud, rodeio, encerrar } = await soNuvem();
  try {
    // Categoria só por idade, sem responsável: nenhum consentimento guardado segura a troca.
    const veteranos = v7();
    await db.insert(categorias).values({ id: veteranos, modalidade_id: VACA, nome: "Veteranos", idade_min: 40 });
    const veterano = { ...adulto, data_nascimento: "1970-03-20" };
    const antiga = await inscrever(cloud, db, { modalidade_id: VACA, categoria_id: veteranos, membros: [veterano] });
    await vencer(db, antiga.inscricao_id);
    const original = await cadastroDe(db);
    expect((await pedir(cloud, { modalidade_id: INDIVIDUAL, membros: [{ ...adulto, data_nascimento: "2000-03-20" }] })).statusCode).toBe(422);
    expect(await cadastroDe(db)).toEqual(original);
    // Outra data que também serve à categoria pode entrar: ninguém pagou nem conferiu a primeira.
    await inscrever(cloud, db, { modalidade_id: INDIVIDUAL, membros: [{ ...adulto, data_nascimento: "1971-04-21" }] });
    expect(await cadastroDe(db)).toMatchObject({ id: original.id, data_nascimento: "1971-04-21" });

    // Pessoa inscrita no balcão sem data de nascimento, em um rodeio que começa antes. Neste ela já terá 18 anos; naquele, ainda não.
    const cpf = "39053344705", agora = new Date().toISOString(), semData = v7(), noOutro = v7(), [outro] = await db.select().from(rodeios).where(and(eq(rodeios.tenant_id, TENANT), eq(rodeios.status, "RASCUNHO")));
    const [prova] = await db.select().from(modalidades).where(eq(modalidades.id, INDIVIDUAL));
    if (!outro || !prova) throw new Error("Demonstração incompleta.");
    await db.update(rodeios).set({ status: "INSCRICOES_ABERTAS", data_inicio: deslocar(rodeio.data_inicio, -10) }).where(eq(rodeios.id, outro.id));
    const modalidade = v7();
    await db.insert(modalidades).values({ ...prova, id: modalidade, rodeio_id: outro.id, cancha_padrao_id: null });
    await db.insert(competidores).values({ id: semData, cpf, nome: "Ana Paula Rolim", cadastro_simplificado_turbo: 1, created_at: agora, updated_at: agora });
    await db.insert(inscricoes).values({ id: noOutro, client_mutation_id: v7(), tenant_id: TENANT, rodeio_id: outro.id, modalidade_id: modalidade, codigo_formacao: "SEC-0001", status_pagamento: "PAGO", valor_devido_centavos: 100, valor_pago_centavos: 100, created_at: agora, updated_at: agora });
    await db.insert(inscricao_membros).values({ id: v7(), inscricao_id: noOutro, competidor_id: semData });
    const faz18 = { cpf, nome: "Ana Paula Rolim", genero: "F", data_nascimento: `${Number(rodeio.data_inicio.slice(0, 4)) - 18}${rodeio.data_inicio.slice(4)}` };
    expect((await pedir(cloud, { modalidade_id: INDIVIDUAL, membros: [faz18] })).statusCode).toBe(422);
    expect(await cadastroDe(db, cpf)).toMatchObject({ data_nascimento: null });
    // Terminado o outro rodeio, não há mais o que proteger nele.
    await db.update(rodeios).set({ status: "ENCERRADO" }).where(eq(rodeios.id, outro.id));
    await inscrever(cloud, db, { modalidade_id: INDIVIDUAL, membros: [faz18] });
    expect(await cadastroDe(db, cpf)).toMatchObject({ id: semData, data_nascimento: faz18.data_nascimento });
  } finally { await encerrar(); }
}, 40_000);

it("decide igual ao banco quem pode ser integrante", async () => {
  const { db, rodeio: { data_inicio }, encerrar } = await soNuvem();
  try {
    const pessoa = v7(), inscricao = v7(), regra = v7(), agora = new Date().toISOString(), ano = Number(data_inicio.slice(0, 4)), resto = data_inicio.slice(4);
    await db.insert(categorias).values({ id: regra, modalidade_id: VACA, nome: "Categoria do teste" });
    await db.insert(competidores).values({ id: pessoa, cpf: CPF, nome: "Pessoa do teste", created_at: agora, updated_at: agora });
    await db.insert(inscricoes).values({ id: inscricao, client_mutation_id: v7(), tenant_id: TENANT, rodeio_id: RODEIO, modalidade_id: VACA, categoria_id: regra, codigo_formacao: "ON-9001", valor_devido_centavos: 100, created_at: agora, updated_at: agora });
    const completo = { responsavel_legal_nome: "Responsável", responsavel_legal_cpf: "11144477735", consentimento_lgpd_em: agora, consentimento_lgpd_versao: "1" };
    const responsaveis = [completo, { ...completo, responsavel_legal_nome: "  " }, { ...completo, responsavel_legal_cpf: "111" }, { ...completo, responsavel_legal_cpf: "1114447773A" }, { ...completo, consentimento_lgpd_em: null }, { ...completo, consentimento_lgpd_versao: null },
      { responsavel_legal_nome: null, responsavel_legal_cpf: null, consentimento_lgpd_em: null, consentimento_lgpd_versao: null }];
    const nascimentos = [null, `${ano - 18}${resto}`, deslocar(`${ano - 18}${resto}`, 1), `${ano - 40}-01-01`, `${ano - 9}-12-31`, deslocar(data_inicio, 1)];
    const categoriasPossiveis = [{ idade_min: null, idade_max: null, exige_responsavel_menor: 0 }, { idade_min: 40, idade_max: null, exige_responsavel_menor: 0 }, { idade_min: null, idade_max: 12, exige_responsavel_menor: 0 }, { idade_min: null, idade_max: null, exige_responsavel_menor: 1 }];
    const contagem = { aceitos: 0, recusados: 0 };
    for (const limites of categoriasPossiveis) {
      await db.update(categorias).set(limites).where(eq(categorias.id, regra));
      for (const data_nascimento of nascimentos) for (const responsavel of responsaveis) {
        const campos = { data_nascimento, genero: null, ...responsavel }, membro = v7();
        await db.update(competidores).set(campos).where(eq(competidores.id, pessoa));
        const banco = await db.insert(inscricao_membros).values({ id: membro, inscricao_id: inscricao, competidor_id: pessoa }).then(() => true, (erro: unknown) => {
          expect(String(erro instanceof Error && erro.cause ? erro.cause : erro)).toContain("Consentimento LGPD ou data de nascimento obrigatórios");
          return false;
        });
        if (banco) await db.delete(inscricao_membros).where(eq(inscricao_membros.id, membro));
        contagem[banco ? "aceitos" : "recusados"]++;
        expect(autorizacaoEmDia(campos, { ...limites, genero: null }, data_inicio), JSON.stringify({ limites, campos, data_inicio })).toBe(banco);
      }
    }
    expect(contagem.aceitos + contagem.recusados).toBe(168);
    expect(Math.min(contagem.aceitos, contagem.recusados)).toBeGreaterThan(30);
  } finally { await encerrar(); }
}, 40_000);

it("não começa o rodeio nem entrega o comando ao parque com integrante que o banco de lá recusaria", async () => {
  const semResponsavel = { responsavel_legal_nome: null, responsavel_legal_cpf: null, consentimento_lgpd_em: null, consentimento_lgpd_versao: null };
  let segundo = "";
  operacao = await iniciarOperacao(modelo, async (db, cloud) => {
    const { codigo, inscricao_id } = await inscrever(cloud, db, { ...infantil, membros: [autorizada] });
    const original = await cadastroDe(db);
    // Mesmo cancelada, ela vai na carga do parque.
    await db.update(inscricoes).set({ status_pagamento: "CANCELADO" }).where(eq(inscricoes.id, inscricao_id));
    await db.update(competidores).set(semResponsavel).where(eq(competidores.id, original.id));
    const { token } = (await cloud.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: "patrao@sentinela.com.br", senha: "campeira123" } })).json();
    const inicio = await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${RODEIO}/iniciar-operacao`, headers: { authorization: `Bearer ${token}` }, payload: { client_mutation_id: v7() } });
    expect(inicio.statusCode, inicio.body).toBe(409);
    expect(inicio.json().erro).toContain(codigo);
    expect(inicio.body).not.toContain("João");
    expect(await db.select({ status: rodeios.status }).from(rodeios).where(eq(rodeios.id, RODEIO))).toEqual([{ status: "INSCRICOES_ABERTAS" }]);
    await db.update(competidores).set(original).where(eq(competidores.id, original.id));

    // A mesma pessoa em outro rodeio, que vai começar depois.
    const [outro] = await db.select().from(rodeios).where(and(eq(rodeios.tenant_id, TENANT), eq(rodeios.status, "RASCUNHO")));
    const [prova] = await db.select().from(modalidades).where(eq(modalidades.id, INDIVIDUAL));
    if (!outro || !prova) throw new Error("Demonstração incompleta.");
    segundo = outro.id;
    const agora = new Date().toISOString(), modalidade = v7(), inscricao = v7();
    await db.insert(modalidades).values({ ...prova, id: modalidade, rodeio_id: segundo, cancha_padrao_id: null });
    await db.insert(inscricoes).values({ id: inscricao, client_mutation_id: v7(), tenant_id: TENANT, rodeio_id: segundo, modalidade_id: modalidade, codigo_formacao: "ON-0777", valor_devido_centavos: 100, created_at: agora, updated_at: agora });
    await db.insert(inscricao_membros).values({ id: v7(), inscricao_id: inscricao, competidor_id: original.id });
    await db.update(rodeios).set({ status: "INSCRICOES_ABERTAS" }).where(eq(rodeios.id, segundo));
  });
  const { nuvem, iniciarNaNuvem, carregarNoHub } = operacao, original = await cadastroDe(nuvem.db);
  await iniciarNaNuvem(segundo, { override: { pin: "111111", motivo: "Impressora reserva instalada" } });
  const autoridade = () => nuvem.db.select().from(hub_authorities).where(eq(hub_authorities.rodeio_id, segundo));
  // O cadastro mudou depois do início: a nuvem recusa antes de dar o comando ao computador do parque.
  await nuvem.db.update(competidores).set(semResponsavel).where(eq(competidores.id, original.id));
  const recusada = await carregarNoHub(segundo);
  expect(recusada.statusCode, recusada.body).toBe(409);
  expect(recusada.json().erro).toContain("ON-0777");
  expect(await autoridade()).toEqual([]);
  // Acertado o cadastro, o mesmo computador assume e carrega.
  await nuvem.db.update(competidores).set(original).where(eq(competidores.id, original.id));
  const aceita = await carregarNoHub(segundo);
  expect(aceita.statusCode, aceita.body).toBe(200);
  expect(await autoridade()).toHaveLength(1);
}, 40_000);
