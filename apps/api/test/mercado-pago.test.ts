import { and, asc, eq, inArray } from "drizzle-orm";
import { cobrancaPublicaSchema, ligacaoIniciadaSchema, minhaEntidadeSchema, rodeioPublicoSchema, TERMO_INSCRICAO } from "@gestao-campeira/contracts";
import { auditoria_entidades, autorizacoes_recebimento, cobrancas_online, cobrancas_teste, contas_recebimento, credenciais_recebimento, inscricoes, openDatabase, rodeios, tenants, transacoes_financeiras, usuarios, webhooks_gateway } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { lerPagamentos } from "../src/adapters/ambiente.js";
import { criarGuarda } from "../src/adapters/guarda.js";
import { acharProvedor, criarPagamentos } from "../src/adapters/index.js";
import { liberarAdministrador } from "../src/plataforma/administrador.js";
import { criarApi } from "../src/app.js";
import { conferirAbertas, renovarVencendo } from "../src/financeiro/mercado-pago.js";
import { subirAsaas } from "./apoio-asaas.js";
import type { AsaasLocal } from "./apoio-asaas.js";
import { prepararBancos } from "./apoio-bancos.js";
import { subirMercadoPago, TAXAS_MP } from "./apoio-mercado-pago.js";
import type { MercadoPagoLocal } from "./apoio-mercado-pago.js";
import { DUPLA, INDIVIDUAL, RODEIO, SLUG, TENANT } from "./apoio-operacao.js";
import type { Banco } from "./apoio-operacao.js";

type Api = Awaited<ReturnType<typeof criarApi>>;
const jwtSecret = "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin = "http://localhost:3000", senha = "campeira123", motivo = "A patronagem decidiu em reunião", CONTA = 111222333, email = "Ana@Exemplo.com.br";
const dia = (dias: number) => new Date(Date.now() + dias * 86_400_000).toISOString().slice(0, 10);
let asaas: AsaasLocal, mp: MercadoPagoLocal, modelo: Awaited<ReturnType<typeof prepararBancos>>, copia: Awaited<ReturnType<typeof modelo.copiar>>, api: Api, banco: Banco, patrao: string;

beforeAll(async () => { [asaas, mp, modelo] = await Promise.all([subirAsaas(), subirMercadoPago(), prepararBancos("camp-mercado-pago", { "cloud.db": "demonstracao" })]); }, 40_000);
afterAll(async () => { await Promise.all([asaas.fechar(), mp.fechar()]); await modelo.apagar(); });
beforeEach(async () => {
  asaas.zerar(); mp.zerar(); copia = await modelo.copiar();
  const databaseUrl = copia.url("cloud.db");
  banco = await openDatabase({ url: databaseUrl });
  await banco.db.update(tenants).set({ cnpj: "11222333000181" }).where(eq(tenants.id, TENANT));
  await banco.db.update(rodeios).set({ data_inicio: dia(100), data_fim: dia(102), pix_dividido: 1, pix_parcelas_max: 3, cartao_parcelas_max: 6 }).where(eq(rodeios.id, RODEIO));
  api = await criarApi({ jwtSecret, webOrigin, databaseUrl, pagamentos: [asaas.config, mp.config] });
  const [pessoa] = await banco.db.select().from(usuarios).where(and(eq(usuarios.tenant_id, TENANT), eq(usuarios.role, "PATRAO")));
  if (!pessoa) throw new Error("Patrão ausente.");
  patrao = api.jwt.sign({ sub: pessoa.id, tenant_id: TENANT });
}, 40_000);
afterEach(async () => { vi.useRealTimers(); banco.client.close(); await api.close(); await copia.apagar(); });

let chamadas = 0;
const post = (caminho: string, corpo: object, token = patrao) => api.inject({ method: "POST", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${token}` }, payload: { client_mutation_id: v7(), ...corpo }, remoteAddress: `10.1.0.${chamadas++ % 250 + 1}` });
const recebimento = async () => minhaEntidadeSchema.parse((await api.inject({ method: "GET", url: "/api/v1/entidade", headers: { authorization: `Bearer ${patrao}` } })).json()).recebimento;
const iniciar = async (mudancas: object = {}) => { const resposta = await post("entidade/recebimento/mercado-pago/ligar", { senha, ...mudancas }); expect(resposta.statusCode, resposta.body).toBe(200); return ligacaoIniciadaSchema.parse(resposta.json()).url; };
const concluir = (retorno: object, mudancas: object = {}) => post("entidade/recebimento/mercado-pago/concluir", { ...retorno, ...mudancas });
const ligar = async (conta = CONTA, mudancas: object = {}) => { const resposta = await concluir(mp.autorizar(await iniciar(mudancas), conta)); expect(resposta.statusCode, resposta.body).toBe(200); };
const avisar = async (pagamento: { id: number }, conta = CONTA, mudancas: object = {}) => (await api.inject({ method: "POST", ...mp.aviso(pagamento, conta, mudancas) })).json();
const ultimo = () => { const pagamento = mp.estado.pagamentos.at(-1); if (!pagamento) throw new Error("Pagamento ausente."); return pagamento; };
const contas = () => banco.db.select().from(contas_recebimento).orderBy(asc(contas_recebimento.created_at));
const acoes = async () => (await banco.db.select({ acao: auditoria_entidades.acao }).from(auditoria_entidades).where(eq(auditoria_entidades.tenant_id, TENANT)).orderBy(asc(auditoria_entidades.created_at), asc(auditoria_entidades.id))).map(({ acao }) => acao);
const provedorMp = () => { const lido = acharProvedor(criarPagamentos([mp.config]), "MERCADO_PAGO")?.mercadoPago; if (!lido) throw new Error("Mercado Pago ausente."); return lido; };
/** Outro CTG desta instalação, já ligado a um número do Mercado Pago. */
async function outraEntidade(conta: number): Promise<string> {
  const id = v7(), dono = v7(), contaId = v7(), agora = new Date().toISOString(), [entidade] = await banco.db.select().from(tenants).where(eq(tenants.id, TENANT)), [pessoa] = await banco.db.select().from(usuarios).where(eq(usuarios.role, "PATRAO"));
  if (!entidade || !pessoa) throw new Error("Entidade ausente.");
  await banco.db.insert(tenants).values({ ...entidade, id, slug: "outro-ctg", cnpj: "11444777000161", nome_entidade: "CTG Outro" });
  await banco.db.insert(usuarios).values({ ...pessoa, id: dono, tenant_id: id, email: "patrao@outro.com.br" });
  await banco.db.insert(contas_recebimento).values({ id: contaId, tenant_id: id, provider: "MERCADO_PAGO", origem: "AUTORIZADA", pedido: "PRONTA", carteira: String(conta), criada_por: dono, created_at: agora, updated_at: agora });
  return contaId;
}
/** Liga a conta e prova o recebimento com o Pix de teste, como o patrão faz. */
async function habilitar() {
  await ligar();
  const resposta = await post("entidade/recebimento/teste", { email });
  expect(resposta.statusCode, resposta.body).toBe(200);
  mp.aprovar(ultimo(), 0.05);
  expect(await avisar(ultimo())).toEqual({ recebido: true, situacao: "APLICADO" });
}
const ANA = { cpf: "52998224725", nome: "Ana Prates" }, BENTO = { cpf: "39053344705", nome: "Bento Dorneles" }, membro = (pessoa: typeof ANA) => ({ ...pessoa, data_nascimento: "1990-05-10", genero: "M" });
const pedido = (mudancas: object = {}) => ({ client_mutation_id: v7(), modalidade_id: INDIVIDUAL, membros: [membro(ANA)], metodo: "PIX", pagador: ANA, email_pagador: email, termo_aceite_versao: TERMO_INSCRICAO.versao, ciente_sem_reembolso: true, ...mudancas });
const comprar = (corpo: object) => api.inject({ method: "POST", url: `/api/v1/publico/rodeios/${SLUG}/checkout`, payload: corpo });
const criar = async (mudancas: object = {}) => { const resposta = await comprar(pedido(mudancas)); expect(resposta.statusCode, resposta.body).toBe(201); return cobrancaPublicaSchema.parse(resposta.json()); };
const consultar = async (id: string) => cobrancaPublicaSchema.parse((await api.inject({ method: "GET", url: `/api/v1/publico/rodeios/${SLUG}/cobrancas/${id}` })).json());
const partesDe = (id: string) => banco.db.select().from(transacoes_financeiras).where(and(eq(transacoes_financeiras.inscricao_id, id), eq(transacoes_financeiras.tipo, "INSCRICAO"))).orderBy(asc(transacoes_financeiras.parcela_numero));
const parteDe = async (id: string) => { const [parte] = await partesDe(id); if (!parte) throw new Error("Parte ausente."); return parte; };
const oferta = async () => { const { modalidades, pagamento_online } = rodeioPublicoSchema.parse((await api.inject({ method: "GET", url: `/api/v1/publico/rodeios/${SLUG}` })).json()); return { online: pagamento_online, preco: modalidades.find(({ id }) => id === DUPLA)?.preco }; };

it("liga a conta do CTG pela página do Mercado Pago e só vende depois que o Pix de teste divide o dinheiro", async () => {
  expect(await recebimento()).toMatchObject({ modo: "CONTA", provedores: ["ASAAS", "MERCADO_PAGO"], recebe: false, conta: null });
  expect((await post("entidade/recebimento/mercado-pago/ligar", { senha: "errada-123" })).json()).toMatchObject({ campos: [{ caminho: "senha" }] });
  const retorno = mp.autorizar(await iniciar(), CONTA), corpo = { ...retorno, client_mutation_id: v7() }, ligada = await concluir(corpo);
  expect(ligada.statusCode, ligada.body).toBe(200);
  // Repetir a mesma solicitação devolve o resultado; o mesmo retorno em outra é recusado.
  expect((await concluir(corpo)).json()).toEqual(ligada.json());
  expect((await concluir(retorno)).statusCode).toBe(409);
  expect(await recebimento()).toMatchObject({ recebe: false, conta: { provedor: "MERCADO_PAGO", origem: "AUTORIZADA", pedido: "PRONTA", carteira: String(CONTA), email: `ctg-${CONTA}@exemplo.com.br`, situacao: "PENDENTE", ligacao: { situacao: "VALIDA" } } });
  expect((await comprar(pedido())).statusCode).toBe(409);

  expect((await post("entidade/recebimento/teste", {})).json()).toMatchObject({ campos: [{ caminho: "email" }] });
  // Ninguém paga a si mesmo: o e-mail da própria conta é recusado antes de pedir o Pix.
  expect((await post("entidade/recebimento/teste", { email: `ctg-${CONTA}@exemplo.com.br` })).json()).toMatchObject({ campos: [{ caminho: "email" }] });
  const teste = await post("entidade/recebimento/teste", { email });
  expect(teste.statusCode, teste.body).toBe(200);
  expect(mp.estado.pix).toMatchObject([{ transaction_amount: 5, application_fee: 0.01, payer: { email: email.toLowerCase(), identification: { type: "CNPJ" } } }]);
  expect(await avisar(ultimo())).toEqual({ recebido: true, situacao: "IGNORADO" });
  mp.aprovar(ultimo(), 0.05);
  expect(await avisar(ultimo())).toEqual({ recebido: true, situacao: "APLICADO" });
  expect(await avisar(ultimo())).toEqual({ recebido: true, situacao: "REPETIDO" });
  expect(await recebimento()).toMatchObject({ recebe: true, conta: { situacao: "APROVADA" }, teste: { status: "PAGA", repasse: "FEITO" } });
  expect(await acoes()).toEqual(expect.arrayContaining(["LIGAR_MERCADO_PAGO", "RECEBIMENTO_COMPROVADO"]));

  // Nem a resposta, nem o banco, nem a auditoria mostram a autorização do CTG.
  const vendedor = mp.estado.vendedores.get(CONTA), [credencial] = await banco.db.select().from(credenciais_recebimento), tudo = JSON.stringify([credencial, ligada.body, teste.body, await contas(), await banco.db.select().from(auditoria_entidades), await banco.db.select().from(autorizacoes_recebimento)]);
  if (!vendedor || !credencial) throw new Error("Credencial ausente.");
  for (const segredo of [vendedor.acesso, vendedor.renovacao, retorno.codigo]) expect(tudo).not.toContain(segredo);
  const guarda = criarGuarda(mp.config.senhaGuarda);
  expect(guarda.abrir(credencial.acesso_cifrado, credencial.conta_id)).toBe(vendedor.acesso);
  expect(() => guarda.abrir(credencial.acesso_cifrado, v7())).toThrow();
});

it("sem a divisão com a plataforma, o Pix de teste não aprova a conta", async () => {
  await ligar(); await post("entidade/recebimento/teste", { email });
  ultimo().application_fee = 0; mp.aprovar(ultimo(), 0.05);
  expect(await avisar(ultimo())).toEqual({ recebido: true, situacao: "CONFERIR" });
  expect(await recebimento()).toMatchObject({ recebe: false, conta: { situacao: "PENDENTE" }, teste: { status: "PAGA", repasse: "RECUSADO" } });
});

it("não aceita retorno forjado, vencido, de outra pessoa ou de conta que já é de outra entidade", async () => {
  const retorno = mp.autorizar(await iniciar(), CONTA);
  expect((await concluir({ ...retorno, estado: `${v7()}.${retorno.estado.split(".")[1]}` })).statusCode).toBe(409);
  expect((await concluir({ ...retorno, codigo: "TG-inventado" })).statusCode).toBe(424);
  const vencido = mp.autorizar(await iniciar(), CONTA);
  vi.useFakeTimers({ now: Date.now() + 31 * 60_000, toFake: ["Date"] });
  expect((await concluir(vencido)).statusCode).toBe(409);
  vi.useRealTimers();
  expect(await contas()).toEqual([]);

  // Outra entidade daqui já recebe neste número.
  await outraEntidade(CONTA);
  const recusada = await concluir(mp.autorizar(await iniciar(), CONTA));
  expect(recusada.statusCode).toBe(409); expect(recusada.json().erro).toContain("outra entidade");
});

it("cobra o Pix em nome do CTG, retém só a parte da plataforma e grava o que ele recebeu de verdade", async () => {
  await habilitar();
  expect((await oferta()).online).toMatchObject({ provedor: "MERCADO_PAGO", exige_email: true, cartao_vezes_na_pagina: 6, demonstracao: false });
  expect((await comprar(pedido({ email_pagador: undefined }))).statusCode).toBe(422);
  const cobranca = await criar(), parte = await parteDe(cobranca.inscricao_id), pagamento = ultimo();
  expect(cobranca).toMatchObject({ provedor: "MERCADO_PAGO", pix_copia_e_cola: pagamento.point_of_interaction.transaction_data.qr_code, url_pagamento: null, situacao: "AGUARDANDO_PAGAMENTO" });
  expect(mp.estado.pix.at(-1)).toMatchObject({ external_reference: parte.id, transaction_amount: parte.valor_bruto_centavos / 100, application_fee: parte.taxa_plataforma_centavos / 100, payer: { identification: { type: "CPF", number: ANA.cpf } } });
  // Quem paga não fica guardado.
  expect(JSON.stringify([await banco.db.select().from(cobrancas_online), await banco.db.select().from(inscricoes)]).toLowerCase()).not.toContain(email.toLowerCase());

  mp.aprovar(pagamento, 3);
  expect(await avisar(pagamento)).toEqual({ recebido: true, situacao: "APLICADO" });
  expect(await consultar(cobranca.inscricao_id)).toMatchObject({ situacao: "PAGA" });
  expect(await parteDe(cobranca.inscricao_id)).toMatchObject({ status: "PAGO", taxa_gateway_centavos: 300, taxa_plataforma_centavos: parte.taxa_plataforma_centavos, valor_liquido_ctg_centavos: parte.valor_bruto_centavos - 300 - parte.taxa_plataforma_centavos, disponivel_em: null });

  Object.assign(pagamento, { status: "refunded", status_detail: "refunded", transaction_amount_refunded: pagamento.transaction_amount });
  expect(await avisar(pagamento)).toEqual({ recebido: true, situacao: "APLICADO" });
  expect(await consultar(cobranca.inscricao_id)).toMatchObject({ situacao: "ESTORNADA" });
});

it("divide o Pix pela equipe e não cobra duas vezes quando a resposta se perde", async () => {
  await habilitar();
  const corpo = pedido({ modalidade_id: DUPLA, membros: [membro(ANA), membro(BENTO)], plano: { forma: "PIX_DIVIDIDO", demais_pagadores: [BENTO] } });
  mp.estado.modo = "PERDE_RESPOSTA";
  expect((await comprar(corpo)).statusCode).toBeGreaterThanOrEqual(400);
  mp.estado.modo = "NORMAL";
  const resposta = await comprar(corpo);
  expect(resposta.statusCode, resposta.body).toBe(201);
  const { inscricao_id, partes } = cobrancaPublicaSchema.parse(resposta.json());
  expect(partes).toHaveLength(2);
  const doRodeio = mp.estado.pagamentos.slice(1);
  expect(doRodeio).toHaveLength(2);
  for (const [indice, pagamento] of doRodeio.entries()) {
    mp.aprovar(pagamento, 1); await avisar(pagamento);
    expect((await consultar(inscricao_id)).situacao).toBe(indice ? "PAGA" : "PAGA_EM_PARTE");
  }
});

it("leva o cartão e o Pix de prazo longo à página do Mercado Pago, e o fechamento separa o que ainda vai cair", async () => {
  await habilitar();
  // Lá a pessoa escolhe as vezes na página: o plano de parcelas daqui não aparece.
  expect((await oferta()).preco?.cartao_parcelado).toEqual([]);
  const { partes } = await criar({ plano: { forma: "PIX_PARCELADO", parcelas: 3 } }), ultima = partes.at(-1);
  expect(partes[0]?.pix_copia_e_cola).toContain("br.gov.bcb.pix"); expect(ultima?.pix_copia_e_cola).toBeNull(); expect(ultima?.url_pagamento).toContain("mercadopago.com.br");
  expect(mp.estado.paginas.at(-1)).toMatchObject({ payment_methods: { installments: 1 }, back_urls: { success: expect.stringMatching(new RegExp(`^${mp.config.portal}/r/${SLUG}\\?inscricao=[0-9a-f-]{36}$`)) } });

  const cartao = await criar({ metodo: "CARTAO_CREDITO", membros: [membro(BENTO)], pagador: BENTO }), pagina = mp.estado.paginas.at(-1), parte = await parteDe(cartao.inscricao_id);
  expect(pagina).toMatchObject({ external_reference: parte.id, marketplace_fee: parte.taxa_plataforma_centavos / 100, payment_methods: { installments: 6 } });
  const tentar = () => mp.criarPagamento(CONTA, { valor: parte.valor_bruto_centavos / 100, referencia: parte.id, plataforma: parte.taxa_plataforma_centavos / 100, tipo: "cartao" });
  const recusado = Object.assign(tentar(), { status: "rejected", status_detail: "cc_rejected_insufficient_amount" }), desistiu = Object.assign(tentar(), { status: "cancelled", status_detail: "by_payer" });
  expect((await avisar(recusado)).situacao).toBe("IGNORADO"); expect((await avisar(desistiu)).situacao).toBe("IGNORADO");
  expect((await consultar(cartao.inscricao_id)).situacao).toBe("AGUARDANDO_PAGAMENTO");

  const aprovado = tentar(), liberado = new Date(Date.now() + 14 * 86_400_000);
  mp.aprovar(aprovado, 8, liberado);
  expect((await avisar(aprovado)).situacao).toBe("APLICADO");
  expect(await parteDe(cartao.inscricao_id)).toMatchObject({ status: "PAGO", disponivel_em: liberado.toISOString(), gateway_payment_id: String(aprovado.id) });
  // Devolução de um pedaço feita no painel deles: continua pago, e o que já voltou fica anotado.
  aprovado.transaction_amount_refunded = 15.5; aprovado.status_detail = "partially_refunded";
  expect((await avisar(aprovado)).situacao).toBe("CONFERIR");
  expect(await parteDe(cartao.inscricao_id)).toMatchObject({ status: "PAGO", estornado_centavos: 1_550 });
  // Um segundo pagamento da mesma inscrição não some: vai para a tesouraria conferir.
  const emDobro = tentar(); mp.aprovar(emDobro, 8, liberado);
  expect((await avisar(emDobro)).situacao).toBe("CONFERIR");
});

it("registra o pagamento quando a primeira notícia dele já traz uma devolução parcial", async () => {
  await habilitar();
  const { inscricao_id } = await criar({ metodo: "CARTAO_CREDITO" }), parte = await parteDe(inscricao_id), liberado = new Date(Date.now() + 14 * 86_400_000);
  const pagamento = mp.criarPagamento(CONTA, { valor: parte.valor_bruto_centavos / 100, referencia: parte.id, plataforma: parte.taxa_plataforma_centavos / 100, tipo: "cartao" });
  mp.aprovar(pagamento, 8, liberado);
  // O líquido pode já vir descontado do que voltou: a divisão sai das taxas, e a devolução é contada uma vez só.
  Object.assign(pagamento, { transaction_amount_refunded: 15.5, status_detail: "partially_refunded", transaction_details: { ...pagamento.transaction_details, net_received_amount: 1 } });
  expect((await avisar(pagamento)).situacao).toBe("CONFERIR");
  const entidade = parte.valor_bruto_centavos - 800 - parte.taxa_plataforma_centavos;
  expect(await parteDe(inscricao_id)).toMatchObject({ taxa_gateway_centavos: 800, taxa_plataforma_centavos: parte.taxa_plataforma_centavos, valor_liquido_ctg_centavos: entidade, estornado_entidade_centavos: Math.round(entidade * 1_550 / parte.valor_bruto_centavos) });
  expect(await parteDe(inscricao_id)).toMatchObject({ status: "PAGO", estornado_centavos: 1_550, gateway_payment_id: String(pagamento.id), disponivel_em: liberado.toISOString() });
  expect((await consultar(inscricao_id)).situacao).toBe("PAGA");
});

it("só acredita em aviso assinado e no que lê na conta, e não guarda as outras vendas do CTG", async () => {
  await habilitar();
  const cobranca = await criar(), parte = await parteDe(cobranca.inscricao_id), antes = (await banco.db.select().from(webhooks_gateway)).length;
  const { url, payload, headers } = mp.aviso({ id: 1 }, CONTA);
  expect((await api.inject({ method: "POST", url, payload, headers: { ...headers, "x-signature": "ts=1,v1=00" } })).statusCode).toBe(401);
  expect((await api.inject({ method: "POST", url: url.replace("data.id=1", "data.id=2"), payload, headers })).statusCode).toBe(401);
  expect((await avisar({ id: 404 })).situacao).toBe("DESCONHECIDO");
  const copa = mp.criarPagamento(CONTA, { valor: 12, referencia: null, plataforma: 0, tipo: "pix" }); mp.aprovar(copa, 0.12);
  expect((await avisar(copa)).situacao).toBe("DESCONHECIDO");
  // Pagamento de teste não quita inscrição de verdade.
  const deTeste = mp.criarPagamento(CONTA, { valor: parte.valor_bruto_centavos / 100, referencia: parte.id, plataforma: 0, tipo: "pix" }); mp.aprovar(deTeste, 0); deTeste.live_mode = false;
  expect((await avisar(deTeste)).situacao).toBe("DESCONHECIDO");
  expect((await banco.db.select().from(webhooks_gateway)).length).toBe(antes);
  // Fora do ar, o aviso é pedido de novo.
  mp.estado.modo = "FORA_DO_AR";
  expect((await api.inject({ method: "POST", ...mp.aviso(copa, CONTA) })).statusCode).toBe(503);
  expect((await consultar(cobranca.inscricao_id)).situacao).toBe("AGUARDANDO_PAGAMENTO");
});

it("um CTG não dá baixa na inscrição de outro usando a referência dele", async () => {
  await habilitar();
  const cobranca = await criar(), parte = await parteDe(cobranca.inscricao_id), INTRUSO = 999888777, contaId = await outraEntidade(INTRUSO), [credencial] = await banco.db.select().from(credenciais_recebimento);
  if (!credencial) throw new Error("Credencial ausente.");
  mp.estado.vendedores.set(INTRUSO, { conta: INTRUSO, email: "x@exemplo.com.br", acesso: "APP_USR-acesso-intruso", renovacao: "TG-intruso-renovacao" });
  const guarda = criarGuarda(mp.config.senhaGuarda);
  await banco.db.insert(credenciais_recebimento).values({ ...credencial, conta_id: contaId, acesso_cifrado: guarda.fechar("APP_USR-acesso-intruso", contaId), renovacao_cifrada: guarda.fechar("TG-intruso-renovacao", contaId) });
  const forjado = mp.criarPagamento(INTRUSO, { valor: parte.valor_bruto_centavos / 100, referencia: parte.id, plataforma: 0, tipo: "pix" }); mp.aprovar(forjado, 0);
  expect((await avisar(forjado, INTRUSO)).situacao).toBe("DESCONHECIDO");
  expect((await parteDe(cobranca.inscricao_id)).status).toBe("PENDENTE");
});

it("sem aviso nenhum, a conferência acha o pagamento sozinha", async () => {
  await habilitar();
  const cobranca = await criar(), falhas: string[] = [];
  mp.aprovar(ultimo(), 2);
  mp.estado.modo = "FORA_DO_AR"; await conferirAbertas(banco.db, provedorMp(), (motivoDaFalha) => falhas.push(motivoDaFalha));
  expect(falhas).toHaveLength(1); expect((await consultar(cobranca.inscricao_id)).situacao).toBe("AGUARDANDO_PAGAMENTO");
  mp.estado.modo = "NORMAL"; await conferirAbertas(banco.db, provedorMp(), (motivoDaFalha) => falhas.push(motivoDaFalha));
  expect((await consultar(cobranca.inscricao_id)).situacao).toBe("PAGA");
  expect(falhas).toHaveLength(1);
});

it("cobrança paga e vencida durante uma falha longa ainda é achada, e só sai da conferência depois de respondida", async () => {
  await habilitar();
  const paga = await criar(), abandonada = await criar({ membros: [membro(BENTO)], pagador: BENTO }), falhas: string[] = [], conferir = () => conferirAbertas(banco.db, provedorMp(), (texto) => falhas.push(texto));
  const buscas = () => mp.estado.pedidos.filter(({ caminho }) => caminho.startsWith("/v1/payments/search")).length;
  const pagamento = mp.estado.pagamentos.at(-2); if (!pagamento) throw new Error("Pagamento ausente.");
  mp.aprovar(pagamento, 2);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 40 * 86_400_000 });
  mp.estado.modo = "FORA_DO_AR"; await conferir(); expect(falhas).toHaveLength(2);
  expect((await parteDe(paga.inscricao_id)).status).toBe("PENDENTE");
  // O Pix sem pagamento ainda consta em aberto por lá: continua na fila até o Mercado Pago dar por encerrado.
  mp.estado.modo = "NORMAL"; await conferir();
  expect((await parteDe(paga.inscricao_id)).status).toBe("PAGO");
  let antes = buscas(); await conferir(); expect(buscas()).toBe(antes + 1);
  Object.assign(ultimo(), { status: "cancelled", status_detail: "expired" });
  // Enquanto uma conta do CTG espera ser ligada de novo, a consulta não encerra nada: o pagamento pode estar nela.
  const situar = (situacao: string) => banco.db.update(credenciais_recebimento).set({ situacao });
  await situar("RECONECTAR"); antes = buscas(); await conferir(); expect(buscas()).toBe(antes); await situar("VALIDA");
  await conferir(); expect(buscas()).toBe(antes + 1); antes = buscas(); await conferir(); expect(buscas()).toBe(antes);
  expect((await parteDe(abandonada.inscricao_id)).status).toBe("PENDENTE"); expect(falhas).toHaveLength(2);
});

it("cobranças no prazo não tiram a vez das vencidas na conferência", async () => {
  await habilitar();
  const vencida = await criar(), pagamento = ultimo(), conferir = () => conferirAbertas(banco.db, provedorMp(), (texto) => { throw new Error(texto); }, { porRodada: 1 });
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 40 * 86_400_000 });
  await criar({ membros: [membro(BENTO)], pagador: BENTO });
  await conferir(); mp.aprovar(pagamento, 2);
  // A vencida já teve a vez e voltou ao fim da fila: a do prazo passa, e ela é consultada de novo em seguida.
  for (let rodada = 0; rodada < 2; rodada++) { vi.setSystemTime(Date.now() + 1000); await conferir(); }
  expect((await parteDe(vencida.inscricao_id)).status).toBe("PAGO");
});

it("a administração não libera uma conta do Mercado Pago sem o Pix de teste", async () => {
  await ligar();
  await liberarAdministrador(banco.db, { nome: "Administração", email: "admin@exemplo.com.br", segredo: jwtSecret, webOrigin });
  const [conta] = await contas(), [pessoa] = await banco.db.select().from(usuarios).where(eq(usuarios.role, "SUPER_ADMIN"));
  if (!conta || !pessoa) throw new Error("Conta ou administração ausente.");
  const resposta = await post(`plataforma/entidades/${TENANT}/recebimento/confirmar`, { conta_id: conta.id, motivo }, api.jwt.sign({ sub: pessoa.id, tenant_id: pessoa.tenant_id }));
  expect(resposta.statusCode, resposta.body).toBe(409); expect(resposta.body).toContain("Pix de teste");
  expect(await recebimento()).toMatchObject({ recebe: false, conta: { situacao: "PENDENTE" } });
});

it("renova a autorização antes de vencer, e para de vender quando o CTG desliga", async () => {
  await habilitar();
  const primeira = mp.estado.vendedores.get(CONTA)?.acesso, falhas: string[] = [], aoFalhar = (texto: string) => { falhas.push(texto); };
  await renovarVencendo(banco.db, provedorMp(), aoFalhar);
  expect(mp.estado.vendedores.get(CONTA)?.acesso).toBe(primeira);
  await banco.db.update(credenciais_recebimento).set({ expira_em: new Date(Date.now() + 30 * 86_400_000).toISOString() });
  await Promise.all([renovarVencendo(banco.db, provedorMp(), aoFalhar), renovarVencendo(banco.db, provedorMp(), aoFalhar)]);
  expect(mp.estado.pedidos.filter(({ caminho }) => caminho === "/oauth/token")).toHaveLength(2);
  expect(mp.estado.vendedores.get(CONTA)?.acesso).not.toBe(primeira);
  expect((await criar()).pix_copia_e_cola).not.toBeNull();

  // Aviso de desligamento com a autorização ainda valendo não derruba nada: qualquer um poderia escrever o número da conta no corpo.
  await avisar({ id: 5 }, CONTA, { action: "application.deauthorized", type: "mp-connect" });
  expect((await recebimento()).recebe).toBe(true);
  mp.estado.vendedores.clear();
  await avisar({ id: 5 }, CONTA, { action: "application.deauthorized", type: "mp-connect" });
  expect(await recebimento()).toMatchObject({ recebe: false, conta: { situacao: "APROVADA", ligacao: { situacao: "RECONECTAR" } } });
  expect((await comprar(pedido())).statusCode).toBe(409);
  // Ligar de novo a mesma conta volta a vender, sem novo teste nem motivo de troca.
  const [antes] = await contas();
  const resposta = await concluir(mp.autorizar(await iniciar({ motivo }), CONTA));
  expect(resposta.statusCode, resposta.body).toBe(200);
  expect(await recebimento()).toMatchObject({ recebe: true, conta: { id: antes?.id, ligacao: { situacao: "VALIDA" } } });
  expect(await acoes()).toContain("RELIGAR_MERCADO_PAGO");
});

it("troca entre Asaas e Mercado Pago com motivo, e a cobrança aberta antes continua sendo recebida", async () => {
  await habilitar();
  const cobranca = await criar(), aberta = ultimo(), carteira = v7().toUpperCase();
  expect((await post("entidade/recebimento/informar", { carteira, senha })).statusCode).toBe(422);
  expect((await post("entidade/recebimento/informar", { carteira, senha, motivo })).statusCode).toBe(200);
  expect(await recebimento()).toMatchObject({ recebe: false, conta: { provedor: "ASAAS", ligacao: null } });
  mp.aprovar(aberta, 2);
  expect((await avisar(aberta)).situacao).toBe("APLICADO");
  expect((await consultar(cobranca.inscricao_id)).situacao).toBe("PAGA");
  expect((await post("entidade/recebimento/mercado-pago/ligar", { senha })).json()).toMatchObject({ campos: [{ caminho: "motivo" }] });
  await ligar(CONTA, { motivo });
  expect((await recebimento()).conta).toMatchObject({ provedor: "MERCADO_PAGO", situacao: "PENDENTE" });
  expect((await contas()).map(({ provider, vigente }) => [provider, vigente])).toEqual([["MERCADO_PAGO", 0], ["ASAAS", 0], ["MERCADO_PAGO", 1]]);
  expect(await banco.db.select().from(cobrancas_teste).where(inArray(cobrancas_teste.status, ["ABERTA"]))).toEqual([]);
});

it("lê a configuração do Mercado Pago sozinho ou ao lado do Asaas", () => {
  const taxas = { GATEWAY_PIX_FEE_CENTAVOS: "215", GATEWAY_PIX_FEE_BPS: "0", GATEWAY_CARD_FEE_CENTAVOS: "49", GATEWAY_CARD_FEE_BPS: "299" };
  const doAsaas = { ...taxas, ASAAS_API_URL: "https://api-sandbox.asaas.com", ASAAS_API_KEY: "$aact_hmlg_chave-bem-comprida", ASAAS_WEBHOOK_TOKEN: "t".repeat(32), PUBLIC_API_URL: "https://api.exemplo.com.br", ASAAS_ALERT_EMAIL: "avisos@exemplo.com.br" };
  const completo = { PAYMENT_PROVIDER: "MERCADO_PAGO", MERCADO_PAGO_CLIENT_ID: mp.config.clienteId, MERCADO_PAGO_CLIENT_SECRET: mp.config.clienteSegredo, MERCADO_PAGO_WEBHOOK_SECRET: mp.config.segredoWebhook, MERCADO_PAGO_TOKEN_SECRET: mp.config.senhaGuarda, WEB_ORIGIN: "https://rodeio.exemplo.com.br" };
  expect(lerPagamentos(completo)).toMatchObject([{ provedor: "MERCADO_PAGO", portal: "https://rodeio.exemplo.com.br", teste: false, taxas: { pix: TAXAS_MP.pix, cartao: TAXAS_MP.cartao } }]);
  expect(lerPagamentos({ ...completo, ...doAsaas, PAYMENT_PROVIDER: "ASAAS,MERCADO_PAGO", MERCADO_PAGO_TESTE: "sim" })?.map(({ provedor }) => provedor)).toEqual(["ASAAS", "MERCADO_PAGO"]);
  for (const falta of ["MERCADO_PAGO_CLIENT_ID", "MERCADO_PAGO_CLIENT_SECRET", "MERCADO_PAGO_WEBHOOK_SECRET", "MERCADO_PAGO_TOKEN_SECRET", "WEB_ORIGIN"]) expect(() => lerPagamentos({ ...completo, [falta]: undefined }), falta).toThrow(falta);
  expect(() => criarPagamentos([mp.config])).not.toThrow();
});
