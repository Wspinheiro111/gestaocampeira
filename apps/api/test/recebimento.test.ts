import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { cobrancaPublicaSchema, entidadeDetalheSchema, minhaEntidadeSchema, recebimentoSalvoSchema, TERMO_INSCRICAO } from "@gestao-campeira/contracts";
import { auditoria_entidades, cobrancas_teste, contas_recebimento, inscricoes, mutation_receipts, openDatabase, tenants, transacoes_financeiras, usuarios, webhooks_gateway } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { tokenDaConta } from "../src/adapters/asaas-contas.js";
import { criarApi } from "../src/app.js";
import { liberarAdministrador } from "../src/plataforma/administrador.js";
import { CHAVE_DA_CONTA, subirAsaas, TAXAS, TOKEN_WEBHOOK } from "./apoio-asaas.js";
import type { AsaasLocal } from "./apoio-asaas.js";
import { prepararBancos } from "./apoio-bancos.js";
import { INDIVIDUAL, SLUG, TENANT } from "./apoio-operacao.js";
import type { Banco } from "./apoio-operacao.js";

type Api = Awaited<ReturnType<typeof criarApi>>;
const jwtSecret = "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin = "http://localhost:3000", CNPJ = "11222333000181", senha = "campeira123", motivo = "A patronagem decidiu em reunião";
const conta = { tipo_empresa: "ASSOCIACAO", email: "Tesouraria@Sentinela.com.br", celular: "(55) 99999-1234", faturamento_mensal_centavos: 1_500_050, cep: "98.800-000", endereco: "Rua das Tropas", numero: "100", complemento: null, bairro: "Centro" };
let asaas: AsaasLocal, modelo: Awaited<ReturnType<typeof prepararBancos>>, copia: Awaited<ReturnType<typeof modelo.copiar>>, api: Api, banco: Banco, admin: string, patrao: string, patraoId: string;

beforeAll(async () => { [asaas, modelo] = await Promise.all([subirAsaas(), prepararBancos("camp-recebimento", { "cloud.db": "demonstracao" })]); }, 40_000);
afterAll(async () => { await asaas.fechar(); await modelo.apagar(); });
beforeEach(async () => {
  asaas.zerar(); copia = await modelo.copiar();
  const databaseUrl = copia.url("cloud.db");
  banco = await openDatabase({ url: databaseUrl });
  await banco.db.update(tenants).set({ cnpj: CNPJ }).where(eq(tenants.id, TENANT));
  api = await criarApi({ jwtSecret, webOrigin, databaseUrl, pagamentos: [asaas.config] });
  await liberarAdministrador(banco.db, { nome: "Administração", email: "admin@exemplo.com.br", segredo: jwtSecret, webOrigin });
  const pessoas = await banco.db.select().from(usuarios).where(inArray(usuarios.role, ["SUPER_ADMIN", "PATRAO"]));
  const token = (papel: string) => { const pessoa = pessoas.find(({ role }) => role === papel); if (!pessoa) throw new Error(`Conta ausente: ${papel}`); return { id: pessoa.id, token: api.jwt.sign({ sub: pessoa.id, tenant_id: pessoa.tenant_id }) }; };
  admin = token("SUPER_ADMIN").token; ({ id: patraoId, token: patrao } = token("PATRAO"));
}, 40_000);
afterEach(async () => { vi.useRealTimers(); banco.client.close(); await api.close(); await copia.apagar(); });

// Cada chamada sai de um endereço diferente: o limite por minuto tem o próprio teste.
let chamadas = 0;
const post = (caminho: string, corpo: object, token = patrao, remoteAddress = `10.0.${Math.floor(chamadas / 250)}.${chamadas++ % 250 + 1}`) => api.inject({ method: "POST", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${token}` }, payload: { client_mutation_id: v7(), ...corpo }, remoteAddress });
const get = (caminho: string, token = patrao) => api.inject({ method: "GET", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${token}` } });
const abrir = (mudancas: object = {}) => post("entidade/recebimento/abrir", { conta, aceite: true, senha, ...mudancas });
const informar = (carteira: string, mudancas: object = {}) => post("entidade/recebimento/informar", { carteira, senha, ...mudancas });
const testar = (mudancas: object = {}) => post("entidade/recebimento/teste", mudancas);
const recebimento = async () => minhaEntidadeSchema.parse((await get("entidade")).json()).recebimento;
const entidade = async () => (await banco.db.select().from(tenants).where(eq(tenants.id, TENANT)))[0];
const contas = () => banco.db.select().from(contas_recebimento).orderBy(asc(contas_recebimento.created_at));
const acoes = async () => (await banco.db.select({ acao: auditoria_entidades.acao }).from(auditoria_entidades).where(eq(auditoria_entidades.tenant_id, TENANT)).orderBy(asc(auditoria_entidades.created_at), asc(auditoria_entidades.id))).map(({ acao }) => acao);
const caminhos = (resposta: { json(): { campos?: { caminho: string }[] } }) => (resposta.json().campos ?? []).map(({ caminho }) => caminho);

/** Manda ao nosso serviço o que o Asaas manda quando a situação da conta muda. */
let relogio = 0;
async function avisarConta(event: string, partes: Partial<Record<"commercialInfo" | "bankAccountInfo" | "documentation" | "general", string>> | null, { contaId, token, externa, id = `evt_${v7()}`, dateCreated, additionalInfo }: { contaId?: string; token?: string; externa?: string; id?: string; dateCreated?: string; additionalInfo?: object } = {}) {
  const alvo = contaId ?? (await contas()).at(-1)?.id ?? "";
  return api.inject({ method: "POST", url: `/api/v1/financeiro/webhooks/asaas/contas/${alvo}`, headers: { "asaas-access-token": token ?? tokenDaConta(TOKEN_WEBHOOK, alvo) }, payload: {
    id, event, dateCreated: dateCreated ?? `2026-12-25 10:00:${String(relogio++ % 60).padStart(2, "0")}`, account: { id: externa ?? asaas.estado.contas.at(-1)?.id ?? "", ownerId: null }, novoCampo: 1,
    ...(partes ? { accountStatus: { id: "s1", commercialInfo: "PENDING", bankAccountInfo: "PENDING", documentation: "PENDING", general: "PENDING", ...partes } } : {}), ...(additionalInfo ? { additionalInfo } : {}),
  } });
}
const APROVADA = { commercialInfo: "APPROVED", bankAccountInfo: "APPROVED", documentation: "APPROVED", general: "APPROVED" };
const aprovar = async () => { const resposta = await avisarConta("ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED", APROVADA); expect(resposta.json()).toEqual({ recebido: true, situacao: "APLICADO" }); };
/** Aviso de cobrança no webhook da plataforma. */
const avisarCobranca = (event: string, payment: object, resto: object = {}) => api.inject({ method: "POST", url: "/api/v1/financeiro/webhooks/asaas", headers: { "asaas-access-token": TOKEN_WEBHOOK }, payload: { id: `evt_${v7()}`, event, payment: { value: 5, netValue: 4.01, billingType: "PIX", status: "RECEIVED", ...payment }, ...resto } });
async function avisarTeste(event: string, status: string | null, mudancas: object = {}) {
  const [linha] = await banco.db.select({ id: cobrancas_teste.id, carteira: contas_recebimento.carteira }).from(cobrancas_teste).innerJoin(contas_recebimento, eq(contas_recebimento.id, cobrancas_teste.conta_id)).orderBy(desc(cobrancas_teste.created_at)).limit(1);
  return avisarCobranca(event, { id: asaas.estado.cobrancas.at(-1)?.id, externalReference: linha?.id, ...(status ? { split: [{ id: "sp_1", walletId: linha?.carteira, fixedValue: 3.01, status }] } : {}), ...mudancas });
}
const comprar = () => api.inject({ method: "POST", url: `/api/v1/publico/rodeios/${SLUG}/checkout`, payload: {
  client_mutation_id: v7(), modalidade_id: INDIVIDUAL, membros: [{ cpf: "52998224725", nome: "Laçador do Portal", data_nascimento: "1990-05-10", genero: "M" }], metodo: "PIX", pagador: { nome: "Pagador de Teste", cpf: "11144477735" }, termo_aceite_versao: TERMO_INSCRICAO.versao, ciente_sem_reembolso: true,
} });

it("abre a conta no Asaas, acompanha a aprovação e só então deixa vender e testar", async () => {
  expect(await recebimento()).toEqual({ modo: "CONTA", provedores: ["ASAAS"], recebe: false, tem_cnpj: true, conta: null, teste: null });
  const aberta = await abrir();
  expect(aberta.statusCode, aberta.body).toBe(200);
  expect(aberta.headers["cache-control"]).toBe("no-store");
  const [noAsaas] = asaas.estado.contas, [linha] = await contas();
  expect(recebimentoSalvoSchema.parse(aberta.json()).recebimento).toMatchObject({ recebe: false, conta: { id: linha?.id, origem: "ABERTA", pedido: "PRONTA", carteira: noAsaas?.walletId.toLowerCase(), email: "tesouraria@sentinela.com.br", situacao: "PENDENTE", documentos: null }, teste: null });
  expect(noAsaas?.pedido).toMatchObject({ cpfCnpj: CNPJ, companyType: "ASSOCIATION", mobilePhone: "55999991234", incomeValue: 15000.5, postalCode: "98800000", province: "Centro",
    webhooks: [{ url: `https://api.exemplo.com.br/api/v1/financeiro/webhooks/asaas/contas/${linha?.id}`, email: "avisos@exemplo.com.br", authToken: tokenDaConta(TOKEN_WEBHOOK, linha?.id ?? "") }] });
  expect(noAsaas?.pedido).not.toHaveProperty("complement");
  expect(noAsaas?.pedido?.accessTokenConfig.permissions).toEqual([{ name: "ACCOUNT_INFO", scope: "READ" }]);
  // Endereço, celular e faturamento só passaram por aqui; a chave que o Asaas devolve e a senha digitada também não ficam em lugar nenhum.
  const gravado = JSON.stringify([await contas(), await banco.db.select().from(auditoria_entidades), await banco.db.select().from(mutation_receipts), aberta.body]);
  for (const segredo of [CHAVE_DA_CONTA, "Rua das Tropas", "55999991234", "1500050", senha, tokenDaConta(TOKEN_WEBHOOK, linha?.id ?? "")]) expect(gravado, segredo).not.toContain(segredo);

  expect(await entidade()).toMatchObject({ gateway_provider: "ASAAS", gateway_subaccount_id: noAsaas?.walletId.toLowerCase(), kyc_subconta_aprovado: 0 });
  expect([(await comprar()).statusCode, (await testar()).json().erro]).toEqual([409, "O teste fica disponível quando o Asaas aprovar a conta."]);
  expect((await avisarConta("ACCOUNT_STATUS_DOCUMENT_REJECTED", { documentation: "REJECTED", commercialInfo: "APPROVED" })).json().situacao).toBe("APLICADO");
  expect((await recebimento()).conta).toMatchObject({ situacao: "PENDENTE", documentos: "RECUSADA", dados_comerciais: "APROVADA" });
  const versao = (await entidade())?.updated_at;
  await aprovar();
  expect(await recebimento()).toMatchObject({ recebe: true, conta: { situacao: "APROVADA", documentos: "APROVADA" } });
  // A versão do cadastro é da administração: um aviso do Asaas não pode derrubar o que ela está editando.
  expect((await entidade())?.updated_at).toBe(versao);
  const compra = await comprar();
  expect(compra.statusCode, compra.body).toBe(201);
  expect(cobrancaPublicaSchema.parse(compra.json()).situacao).toBe("AGUARDANDO_PAGAMENTO");
  expect(asaas.estado.cobrancas[0]?.split).toEqual([{ walletId: noAsaas?.walletId.toLowerCase(), fixedValue: 100 }]);
  expect(await acoes()).toEqual(["ABRIR_CONTA_RECEBIMENTO", "SITUACAO_CONTA_RECEBIMENTO", "SITUACAO_CONTA_RECEBIMENTO"]);
  expect((await abrir()).json().erro).toBe("O CTG já tem conta aberta no Asaas.");
});

it("faz uma cobrança de teste de verdade e mostra o que chegou", async () => {
  await abrir(); await aprovar();
  const corpo = { client_mutation_id: v7() }, criada = await testar(corpo);
  expect(criada.statusCode, criada.body).toBe(200);
  expect(recebimentoSalvoSchema.parse(criada.json()).recebimento.teste).toMatchObject({ status: "ABERTA", valor_centavos: 500, repasse_centavos: 500 - TAXAS.pix.fixoCentavos, liquido_centavos: null, pix_copia_e_cola: "00020101021226730014br.gov.bcb.pix-exemplo", paga_em: null, repasse: null });
  expect(asaas.estado.cobrancas).toEqual([expect.objectContaining({ value: 5, billingType: "PIX", split: [{ walletId: asaas.estado.contas[0]?.walletId.toLowerCase(), fixedValue: 3.01 }] })]);
  expect(asaas.estado.clientes).toEqual([expect.objectContaining({ cpfCnpj: CNPJ, notificationDisabled: true })]);
  expect((await testar(corpo)).json()).toEqual(criada.json());
  expect((await testar()).json().erro).toBe("Já existe uma cobrança de teste esperando pagamento.");
  expect(asaas.estado.cobrancas).toHaveLength(1);

  expect((await avisarTeste("PAYMENT_RECEIVED", "AWAITING_CREDIT", { value: 7 })).json().situacao).toBe("CONFERIR");
  expect((await avisarTeste("PAYMENT_RECEIVED", "AWAITING_CREDIT")).json().situacao).toBe("APLICADO");
  expect((await recebimento()).teste).toMatchObject({ status: "PAGA", liquido_centavos: 401, repasse: null, pix_copia_e_cola: null });
  // O aviso de liquidação aponta o repasse pelo identificador e pode trazer a situação antiga na lista.
  expect((await avisarTeste("PAYMENT_SPLIT_DONE", "PENDING", {})).json().situacao).toBe("IGNORADO");
  const [linha] = await banco.db.select().from(cobrancas_teste), carteira = asaas.estado.contas[0]?.walletId;
  const feito = await avisarCobranca("PAYMENT_SPLIT_DONE", { id: asaas.estado.cobrancas[0]?.id, externalReference: linha?.id, split: [{ id: "sp_1", walletId: carteira, status: "PENDING" }] }, { additionalInfo: { splitId: "sp_1" } });
  expect(feito.json().situacao).toBe("APLICADO");
  expect((await recebimento()).teste).toMatchObject({ status: "PAGA", repasse: "FEITO" });
  expect((await acoes()).at(-1)).toBe("RECEBIMENTO_COMPROVADO");
  expect((await avisarTeste("PAYMENT_REFUNDED", null)).json().situacao).toBe("IGNORADO");
  const avisos = await banco.db.select().from(webhooks_gateway);
  expect(avisos.every(({ conta_id, transacao_id, tenant_id }) => conta_id === linha?.conta_id && transacao_id === null && tenant_id === null)).toBe(true);
  // Dinheiro de teste não entra no caixa de rodeio nenhum.
  expect(await banco.db.select().from(transacoes_financeiras).where(eq(transacoes_financeiras.origem, "ONLINE"))).toEqual([]);
  // Pago o primeiro, outro teste pode ser gerado; o sexto do dia, não.
  for (let i = 0; i < 4; i++) { expect((await testar()).statusCode).toBe(200); expect((await avisarTeste("PAYMENT_DELETED", null)).json().situacao).toBe("APLICADO"); }
  expect((await testar()).json().erro).toContain("no máximo 5 testes por dia");
});

it("retoma a abertura que falhou sem abrir duas contas nem travar com dado errado", async () => {
  asaas.estado.modo = "FORA_DO_AR";
  const corpo = { client_mutation_id: v7(), conta, aceite: true, senha }, caiu = await abrir(corpo);
  expect([caiu.statusCode, caiu.json().erro]).toEqual([424, "O Asaas não respondeu agora. O pedido ficou guardado: tente de novo em instantes."]);
  expect((await recebimento()).conta).toMatchObject({ pedido: "FALHOU", carteira: null });
  asaas.estado.modo = "RECUSA";
  const recusada = await abrir(corpo);
  expect([recusada.statusCode, recusada.json().erro]).toEqual([424, "O Asaas não aceitou: O email informado já está em uso. O celular informado é inválido."]);
  // Com o dado corrigido, é um pedido novo na mesma conta. A conta nasce lá, mas a resposta se perde.
  asaas.estado.modo = "PERDE_RESPOSTA";
  const corrigido = { ...corpo, client_mutation_id: v7(), conta: { ...conta, email: "outra@sentinela.com.br" } };
  expect((await abrir(corrigido)).statusCode).toBe(424);
  asaas.estado.modo = "NORMAL";
  const pronta = await abrir(corrigido);
  expect(pronta.statusCode, pronta.body).toBe(200);
  expect(asaas.estado.contas).toHaveLength(1);
  expect(await contas()).toMatchObject([{ pedido: "PRONTA", origem: "ENCONTRADA", tentativas: 4, reservada_ate: null, email: "outra@sentinela.com.br", vigente: 1 }]);
  // Repetir o que já deu certo não volta a falar com o Asaas.
  const antes = asaas.estado.pedidos.length;
  expect((await abrir(corrigido)).json()).toEqual(pronta.json());
  expect(asaas.estado.pedidos).toHaveLength(antes);
});

it("não abre duas vezes ao mesmo tempo e reconhece como sua a conta que já avisou", async () => {
  let liberar: () => void = () => undefined;
  asaas.estado.espera = new Promise((pronto) => { liberar = pronto; });
  const primeira = abrir();
  await vi.waitFor(async () => { expect((await contas())[0]?.reservada_ate).toBeTruthy(); });
  expect((await recebimento()).conta?.pedido).toBe("CRIANDO");
  for (const resposta of [await abrir(), await informar(v7())]) expect([resposta.statusCode, resposta.json().erro]).toEqual([409, "O pedido anterior ainda está em andamento. Aguarde alguns segundos e tente de novo."]);
  // O primeiro aviso pode chegar antes da resposta da criação.
  expect((await avisarConta("ACCOUNT_STATUS_COMMERCIAL_INFO_APPROVED", { commercialInfo: "APPROVED" }, { externa: "conta-que-esta-nascendo" })).json().situacao).toBe("APLICADO");
  liberar();
  expect((await primeira).json()).toMatchObject({ recebimento: { conta: { origem: "ABERTA", pedido: "PRONTA", dados_comerciais: "APROVADA" } } });
  expect(asaas.estado.contas).toHaveLength(1);
});

it("um pedido interrompido no meio aparece como falha e pode ser tentado de novo", async () => {
  asaas.estado.modo = "FORA_DO_AR"; await abrir();
  await banco.db.update(contas_recebimento).set({ pedido: "CRIANDO", reservada_ate: "2026-01-01T00:00:00.000Z" });
  expect((await recebimento()).conta?.pedido).toBe("FALHOU");
  asaas.estado.modo = "NORMAL";
  expect((await abrir()).json().recebimento.conta.pedido).toBe("PRONTA");
});

it("usa a conta do mesmo CNPJ que já existe, e nunca a de outro CTG", async () => {
  const achada = { id: "acc_1", walletId: "0021c712-d963-4d86-a59d-031e7ac51a2e", email: "antiga@sentinela.com.br", cpfCnpj: CNPJ, pedido: null };
  asaas.estado.contas = [achada, { ...achada, id: "acc_2", walletId: "1121c712-d963-4d86-a59d-031e7ac51a2e" }];
  expect((await abrir()).statusCode).toBe(424);
  asaas.estado.contas = [achada];
  expect((await abrir()).json()).toMatchObject({ recebimento: { recebe: false, conta: { origem: "ENCONTRADA", carteira: achada.walletId, email: achada.email, situacao: "PENDENTE" } } });
  expect(asaas.estado.contas).toHaveLength(1);
  // Ninguém avisa a situação de uma conta que não nasceu daqui: o dinheiro do teste é a prova.
  expect((await testar()).statusCode).toBe(200);
  expect((await avisarTeste("PAYMENT_RECEIVED", "DONE")).json().situacao).toBe("APLICADO");
  expect(await recebimento()).toMatchObject({ recebe: true, conta: { situacao: "APROVADA" }, teste: { status: "PAGA", repasse: "FEITO" } });
});

it("aceita a carteira que o CTG já tem, com prova antes de vender e motivo para trocar", async () => {
  const minha = "0021C712-D963-4D86-A59D-031E7AC51A2E", outra = "2221c712-d963-4d86-a59d-031e7ac51a2e";
  expect(caminhos(await informar("não é carteira"))).toEqual(["carteira"]);
  expect((await informar(minha)).json()).toMatchObject({ recebimento: { recebe: false, conta: { origem: "INFORMADA", pedido: "PRONTA", carteira: minha.toLowerCase(), email: null } } });
  expect(asaas.estado.pedidos).toEqual([]);
  expect(caminhos(await informar(minha))).toEqual(["carteira"]);
  await testar();
  expect((await avisarTeste("PAYMENT_SPLIT_CANCELLED", "CANCELLED")).json().situacao).toBe("CONFERIR");
  expect(await recebimento()).toMatchObject({ recebe: false, teste: { status: "ABERTA", repasse: "RECUSADO" } });
  expect((await avisarTeste("PAYMENT_SPLIT_DONE", "DONE")).json().situacao).toBe("APLICADO");
  expect((await recebimento()).recebe).toBe(true);

  expect(caminhos(await informar(outra))).toEqual(["motivo"]);
  expect((await informar(outra, { motivo })).json()).toMatchObject({ recebimento: { recebe: false, conta: { carteira: outra, situacao: "PENDENTE" }, teste: null } });
  // O Pix de teste da conta antiga, pago depois da troca, não aprova a nova.
  expect((await comprar()).statusCode).toBe(409);
  expect(caminhos(await abrir())).toEqual(["motivo"]);
  expect((await abrir({ motivo })).json()).toMatchObject({ recebimento: { recebe: false, conta: { origem: "ABERTA", carteira: asaas.estado.contas[0]?.walletId.toLowerCase() } } });
  expect((await contas()).map(({ origem, vigente }) => [origem, vigente])).toEqual([["INFORMADA", 0], ["INFORMADA", 0], ["ABERTA", 1]]);
  expect(await acoes()).toEqual(["INFORMAR_CONTA_RECEBIMENTO", "TESTAR_RECEBIMENTO", "RECEBIMENTO_COMPROVADO", "TROCAR_CONTA_RECEBIMENTO", "INFORMAR_CONTA_RECEBIMENTO", "TROCAR_CONTA_RECEBIMENTO", "ABRIR_CONTA_RECEBIMENTO"]);
});

it("não liga a mesma carteira a dois CTGs", async () => {
  const carteira = "0021c712-d963-4d86-a59d-031e7ac51a2e", outro = v7(), dono = v7(), agora = new Date().toISOString();
  const [demo] = await banco.db.select().from(tenants).where(eq(tenants.id, TENANT));
  if (!demo) throw new Error("Entidade ausente.");
  await banco.db.insert(tenants).values({ ...demo, id: outro, slug: "outro-ctg", cnpj: "12ABC34501DE35" });
  await banco.db.insert(usuarios).values({ id: dono, tenant_id: outro, nome: "Outro Patrão", role: "PATRAO", email: "outro@exemplo.com.br", created_at: agora });
  await banco.db.insert(contas_recebimento).values({ id: v7(), tenant_id: outro, provider: "ASAAS", origem: "INFORMADA", pedido: "PRONTA", carteira, criada_por: dono, created_at: agora, updated_at: agora });
  expect(caminhos(await informar(carteira))).toEqual(["carteira"]);
  asaas.estado.contas = [{ id: "acc_1", walletId: carteira, email: "x@exemplo.com.br", cpfCnpj: CNPJ, pedido: null }];
  const repetida = await abrir();
  expect([repetida.statusCode, repetida.json().erro]).toEqual([409, "A conta deste CNPJ no Asaas já está ligada a outra entidade daqui. Fale com a administração do sistema."]);
  expect((await recebimento()).conta).toMatchObject({ pedido: "FALHOU", carteira: null });
  expect(await entidade()).toMatchObject({ gateway_subaccount_id: null, kyc_subconta_aprovado: 0 });
});

it("para de vender quando os dados vencem ou o Asaas encerra a conta, e avisa antes", async () => {
  await abrir(); await aprovar();
  const [guardada] = await contas(); if (!guardada) throw new Error("Conta ausente.");
  await avisarConta("ACCOUNT_STATUS_COMMERCIAL_INFO_EXPIRING_SOON", APROVADA);
  expect(await recebimento()).toMatchObject({ recebe: true, conta: { confirmacao_anual: "VENCENDO" } });
  await avisarConta("ACCOUNT_STATUS_COMMERCIAL_INFO_EXPIRED", APROVADA);
  expect(await recebimento()).toMatchObject({ recebe: false, conta: { situacao: "APROVADA", confirmacao_anual: "VENCIDA" } });
  expect((await comprar()).statusCode).toBe(409);
  await avisarConta("ACCOUNT_STATUS_COMMERCIAL_INFO_APPROVED", APROVADA);
  expect(await recebimento()).toMatchObject({ recebe: true, conta: { confirmacao_anual: null } });
  await avisarConta("ACCOUNT_STATUS_DISABLE_SCHEDULED", null, { additionalInfo: { scheduledDate: "2027-01-10", disableReason: "x" } });
  expect(await recebimento()).toMatchObject({ recebe: true, conta: { encerra_em: "2027-01-10" } });
  await avisarConta("ACCOUNT_STATUS_DISABLE_SCHEDULE_CANCELLED", null, { additionalInfo: { cancellationDate: "2026-12-26" } });
  expect((await recebimento()).conta?.encerra_em).toBeNull();
  await avisarConta("ACCOUNT_STATUS_DISABLED", null, { additionalInfo: { disableDate: "2027-01-10 12:00:00", disableReason: "x" } });
  expect(await recebimento()).toMatchObject({ recebe: false, conta: { situacao: "ENCERRADA", encerra_em: "2027-01-10" } });
  expect((await avisarConta("ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED", APROVADA)).json().situacao).toBe("IGNORADO");
  expect((await testar()).json().erro).toBe("O Asaas encerrou esta conta. Abra ou informe outra.");
  // A conta encerrada não pode voltar pela busca do CNPJ.
  const nova = await abrir({ motivo });
  expect(nova.json()).toMatchObject({ recebimento: { conta: { origem: "ABERTA", situacao: "PENDENTE" } } });
  expect(asaas.estado.contas).toHaveLength(2);
  expect((await avisarConta("ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED", APROVADA, { contaId: guardada.id, externa: guardada.conta_externa_id ?? "" })).json().situacao).toBe("IGNORADO");
  expect((await recebimento()).recebe).toBe(false);
});

it("só acredita no aviso certo, da conta certa, uma vez e na ordem", async () => {
  await abrir();
  const [linha] = await contas(), id = `evt_${v7()}`;
  if (!linha) throw new Error("Conta ausente.");
  // O token de uma conta não serve para outra, nem o da plataforma.
  for (const token of [TOKEN_WEBHOOK, tokenDaConta(TOKEN_WEBHOOK, v7()), ""]) expect((await avisarConta("ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED", APROVADA, { token })).statusCode).toBe(401);
  expect((await avisarConta("ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED", APROVADA, { externa: "conta-de-outro" })).json().situacao).toBe("CONFERIR");
  const desconhecida = v7();
  expect((await avisarConta("ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED", APROVADA, { contaId: desconhecida })).json().situacao).toBe("DESCONHECIDO");
  expect((await avisarConta("ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED", APROVADA, { contaId: "não-é-uuid" })).statusCode).toBe(404);
  expect((await recebimento()).conta?.situacao).toBe("PENDENTE");
  const [agora, antes] = ["2026-12-25 11:00:00", "2026-12-25 10:59:59"];
  expect([(await avisarConta("ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED", APROVADA, { id, dateCreated: agora })).json().situacao, (await avisarConta("ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED", APROVADA, { id, dateCreated: agora })).json().situacao]).toEqual(["APLICADO", "REPETIDO"]);
  expect((await avisarConta("ACCOUNT_STATUS_GENERAL_APPROVAL_AWAITING_APPROVAL", { general: "AWAITING_APPROVAL" }, { dateCreated: antes })).json().situacao).toBe("IGNORADO");
  // Vocabulário novo do Asaas não derruba o que já se sabe nem trava a fila de avisos.
  expect((await avisarConta("ACCOUNT_STATUS_ALGO_NOVO", { general: "SOMETHING_NEW", documentation: "APPROVED", commercialInfo: "APPROVED", bankAccountInfo: "APPROVED" }, { dateCreated: "2026-12-25 11:00:01" })).json().situacao).toBe("IGNORADO");
  expect(await recebimento()).toMatchObject({ recebe: true, conta: { situacao: "APROVADA" } });
  const registros = await banco.db.select().from(webhooks_gateway);
  expect(registros.filter(({ situacao }) => situacao === "DESCONHECIDO")).toMatchObject([{ conta_id: null }]);
});

it("pede a senha certa do patrão ativo e segura quem fica tentando", async () => {
  for (const corpo of [{ senha: "errada" }, { senha: "" }]) expect(caminhos(await abrir(corpo))).toEqual(["senha"]);
  expect(caminhos(await informar(v7(), { senha: "errada" }))).toEqual(["senha"]);
  expect(await contas()).toEqual([]);
  const tentativas = await Promise.all(Array.from({ length: 6 }, () => post("entidade/recebimento/abrir", { conta, aceite: true, senha: "errada" }, patrao, "192.0.2.10")));
  expect(tentativas.map(({ statusCode }) => statusCode).sort()).toEqual([422, 422, 422, 422, 422, 429]);
  expect((await post("entidade/recebimento/abrir", { conta, aceite: true, senha }, admin)).statusCode).toBe(403);
  const invalidos = await abrir({ aceite: false, conta: { ...conta, celular: "123", cep: "1", faturamento_mensal_centavos: 0, tipo_empresa: "OUTRO" } });
  expect(caminhos(invalidos).sort()).toEqual(["aceite", "conta.celular", "conta.cep", "conta.faturamento_mensal_centavos", "conta.tipo_empresa"]);
  await banco.db.update(tenants).set({ cnpj: null }).where(eq(tenants.id, TENANT));
  expect((await abrir()).json().erro).toContain("O CTG está sem CNPJ");
  await banco.db.update(usuarios).set({ ativo: 0 }).where(eq(usuarios.id, patraoId));
  expect((await abrir()).statusCode).toBe(401);
  expect(asaas.estado.pedidos).toEqual([]);
});

it("a administração vê a conta e confirma o que conferiu no painel do Asaas, com motivo", async () => {
  const confirmar = (corpo: object, token = admin) => post(`plataforma/entidades/${TENANT}/recebimento/confirmar`, corpo, token);
  await abrir();
  const [linha] = await contas();
  const visto = entidadeDetalheSchema.parse((await get(`plataforma/entidades/${TENANT}`, admin)).json());
  expect(visto.recebimento.conta?.id).toBe(linha?.id);
  expect(caminhos(await confirmar({ conta_id: linha?.id }))).toEqual(["motivo"]);
  expect([(await confirmar({ conta_id: v7(), motivo })).statusCode, (await confirmar({ conta_id: linha?.id, motivo }, patrao)).statusCode]).toEqual([409, 403]);
  expect((await confirmar({ conta_id: linha?.id, motivo })).json()).toMatchObject({ recebimento: { recebe: true, conta: { situacao: "APROVADA" } } });
  expect((await confirmar({ conta_id: linha?.id, motivo })).json().erro).toBe("Esta conta já está aprovada.");
  const [registro] = await banco.db.select().from(auditoria_entidades).where(eq(auditoria_entidades.acao, "CONFIRMAR_CONTA_RECEBIMENTO"));
  expect(registro).toMatchObject({ origem: "ADMINISTRACAO", motivo, entidade_alvo: "contas_recebimento" });
});

it("não cobra a inscrição guardada se a conta do CTG saiu do ar, e avisa quando um repasse falha", async () => {
  await abrir(); await aprovar();
  asaas.estado.modo = "FORA_DO_AR";
  const client_mutation_id = v7(), corpo = { client_mutation_id, modalidade_id: INDIVIDUAL, membros: [{ cpf: "52998224725", nome: "Laçador do Portal", data_nascimento: "1990-05-10", genero: "M" }], metodo: "PIX", pagador: { nome: "Pagador de Teste", cpf: "11144477735" }, termo_aceite_versao: TERMO_INSCRICAO.versao, ciente_sem_reembolso: true };
  const comprarDeNovo = () => api.inject({ method: "POST", url: `/api/v1/publico/rodeios/${SLUG}/checkout`, payload: corpo });
  expect((await comprarDeNovo()).statusCode).toBe(502);
  asaas.estado.modo = "NORMAL";
  await avisarConta("ACCOUNT_STATUS_COMMERCIAL_INFO_EXPIRED", APROVADA);
  const semConta = await comprarDeNovo();
  expect([semConta.statusCode, asaas.estado.cobrancas.length]).toEqual([409, 0]);
  await avisarConta("ACCOUNT_STATUS_COMMERCIAL_INFO_APPROVED", APROVADA);
  expect((await comprarDeNovo()).statusCode).toBe(201);
  const [transacao] = await banco.db.select().from(transacoes_financeiras).where(and(eq(transacoes_financeiras.origem, "ONLINE"), eq(transacoes_financeiras.tenant_id, TENANT)));
  const pagamento = { id: "pay_000001", externalReference: transacao?.id, value: (transacao?.valor_bruto_centavos ?? 0) / 100, netValue: 104 };
  expect((await avisarCobranca("PAYMENT_RECEIVED", pagamento)).json().situacao).toBe("APLICADO");
  expect((await avisarCobranca("PAYMENT_SPLIT_CANCELLED", { ...pagamento, split: [{ id: "sp_1", walletId: asaas.estado.contas[0]?.walletId, status: "CANCELLED" }] })).json().situacao).toBe("CONFERIR");
  // A inscrição paga continua paga: o que falta é o CTG receber, e isso fica registrado para conferir.
  expect((await banco.db.select().from(inscricoes).where(eq(inscricoes.id, transacao?.inscricao_id ?? "")))[0]?.status_pagamento).toBe("PAGO");
  const [aviso] = await banco.db.select().from(webhooks_gateway).where(eq(webhooks_gateway.situacao, "CONFERIR"));
  expect(aviso).toMatchObject({ transacao_id: transacao?.id, conta_id: null }); expect(aviso?.detalhe).toContain("a parte da entidade");
});

it("sem conta própria no provedor, a demonstração segue como era", async () => {
  const demonstracao = await criarApi({ jwtSecret, webOrigin, databaseUrl: copia.url("cloud.db"), pagamentos: [{ provedor: "SANDBOX", segredoWebhook: "s".repeat(32), taxas: TAXAS }] }), desligado = await criarApi({ jwtSecret, webOrigin, databaseUrl: copia.url("cloud.db") });
  try {
    const ler = async (em: Api) => minhaEntidadeSchema.parse((await em.inject({ method: "GET", url: "/api/v1/entidade", headers: { authorization: `Bearer ${patrao}` } })).json()).recebimento;
    expect([(await ler(demonstracao)).modo, await ler(desligado)]).toEqual(["DEMONSTRACAO", { modo: "DESLIGADO", provedores: [], recebe: false, tem_cnpj: true, conta: null, teste: null }]);
    for (const em of [demonstracao, desligado]) expect((await em.inject({ method: "POST", url: "/api/v1/entidade/recebimento/abrir", headers: { authorization: `Bearer ${patrao}` }, payload: { client_mutation_id: v7(), conta, aceite: true, senha } })).statusCode).toBe(409);
    expect((await demonstracao.inject({ method: "POST", url: `/api/v1/financeiro/webhooks/asaas/contas/${v7()}`, payload: {} })).statusCode).toBe(404);
  } finally { await Promise.all([demonstracao.close(), desligado.close()]); }
});
