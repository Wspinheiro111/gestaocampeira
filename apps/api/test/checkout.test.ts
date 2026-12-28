import { and, eq, ne } from "drizzle-orm";
import { buscaEntidadesSchema, cobrancaPublicaSchema, rodeioPublicoSchema, TERMO_INSCRICAO, TERMO_RESPONSAVEL } from "@gestao-campeira/contracts";
import { competidores, cobrancas_online, entidades_tradicionalistas, hub_authorities, inscricao_membros, inscricoes, modalidades, mutation_receipts, openDatabase, rodeios, tenants, transacoes_financeiras, webhooks_gateway } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { assinarSandbox, CABECALHO_SANDBOX } from "../src/adapters/sandbox.js";
import { criarApi } from "../src/app.js";
import { prepararBancos } from "./apoio-bancos.js";

const tenantId = "018f7f11-0000-7000-8000-000000000001", rodeioId = "018f7f11-0000-7000-8000-000000000002", rascunho = "rodeio-ensaio-pre-voo", slug = "38-rodeio-santo-angelo";
const duplaId = "018f7f11-0000-7000-8000-000000000014", vacaId = "018f7f11-0000-7000-8000-000000000017", individualId = "018f7f11-0000-7000-8000-000000000018", catVaca = "018f7f11-0000-7000-8000-000000000019";
const segredo = "segredo-do-sandbox-exclusivo-para-teste-automatizado";
const taxas = { pix: { fixoCentavos: 199, percentualBps: 0 }, cartao: { fixoCentavos: 49, percentualBps: 299 } };
const configuracao = { jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000" };
type Api = Awaited<ReturnType<typeof criarApi>>;
let modelo: Awaited<ReturnType<typeof prepararBancos>>, copia: Awaited<ReturnType<typeof modelo.copiar>>, api: Api, banco: Awaited<ReturnType<typeof openDatabase>>;

beforeAll(async () => { modelo = await prepararBancos("camp-checkout", { "cloud.db": "demonstracao" }); }, 40_000);
afterAll(() => modelo.apagar());
beforeEach(async () => {
  copia = await modelo.copiar();
  const databaseUrl = copia.url("cloud.db");
  banco = await openDatabase({ url: databaseUrl });
  api = await criarApi({ ...configuracao, databaseUrl, pagamentos: [{ provedor: "SANDBOX", segredoWebhook: segredo, taxas }] });
}, 40_000);
afterEach(async () => { banco.client.close(); await api.close(); await copia.apagar(); });

const pessoa = (cpf: string, nome: string, extra: object = {}) => ({ cpf, nome, data_nascimento: "1990-05-10", genero: "M", ...extra });
const pedido = (mudancas: object = {}) => ({
  client_mutation_id: v7(), modalidade_id: individualId, membros: [pessoa("52998224725", "Laçador do Portal")], metodo: "PIX",
  pagador: { nome: "Pagador de Teste", cpf: "11144477735" }, termo_aceite_versao: TERMO_INSCRICAO.versao, ciente_sem_reembolso: true, ...mudancas,
});
const comprar = (corpo: object, destino = slug, remoteAddress = "203.0.113.7") => api.inject({ method: "POST", url: `/api/v1/publico/rodeios/${destino}/checkout`, payload: corpo, remoteAddress });
const criar = async (mudancas: object = {}) => {
  const resposta = await comprar(pedido(mudancas));
  expect(resposta.statusCode, resposta.body).toBe(201);
  return cobrancaPublicaSchema.parse(resposta.json());
};
const consultar = async (inscricaoId: string) => cobrancaPublicaSchema.parse((await api.inject({ method: "GET", url: `/api/v1/publico/rodeios/${slug}/cobrancas/${inscricaoId}` })).json());
const estado = async (inscricaoId: string) => {
  const [inscricao] = await banco.db.select().from(inscricoes).where(eq(inscricoes.id, inscricaoId));
  const transacoes = await banco.db.select().from(transacoes_financeiras).where(eq(transacoes_financeiras.inscricao_id, inscricaoId)).orderBy(transacoes_financeiras.created_at, transacoes_financeiras.id);
  const original = transacoes.find(({ tipo }) => tipo === "INSCRICAO");
  if (!inscricao || !original) throw new Error("Inscrição sem lançamento.");
  return { inscricao, original, estornos: transacoes.filter(({ tipo }) => tipo === "ESTORNO"), avisos: await banco.db.select().from(webhooks_gateway).where(eq(webhooks_gateway.transacao_id, original.id)) };
};
const avisar = (corpo: string, assinatura = assinarSandbox(corpo, segredo)) => api.inject({ method: "POST", url: "/api/v1/financeiro/webhooks/sandbox", headers: { "content-type": "application/json", [CABECALHO_SANDBOX]: assinatura }, payload: corpo });
const aviso = (transacaoId: string, valor: number, mudancas: object = {}) => JSON.stringify({ id: `evt_${v7()}`, sentido: "PAGO", gateway_payment_id: `sbx_${transacaoId}`, valor_centavos: valor, liquido_centavos: valor - 199, ...mudancas });
const situacao = async (corpo: string) => {
  const resposta = await avisar(corpo);
  expect(resposta.statusCode, resposta.body).toBe(200);
  return resposta.json();
};
const assumirHub = () => banco.db.insert(hub_authorities).values({ rodeio_id: rodeioId, tenant_id: tenantId, device_id: v7(), claimed_at: new Date().toISOString() });
const chaves = (valor: unknown): string[] => Array.isArray(valor) ? valor.flatMap(chaves) : typeof valor === "object" && valor !== null ? Object.entries(valor).flatMap(([chave, conteudo]) => [chave, ...chaves(conteudo)]) : [];

it("procura CTG por parte do nome ou da cidade, sem acento e sem despejar o diretório", async () => {
  const buscar = (busca: string) => api.inject({ method: "GET", url: `/api/v1/publico/entidades?${new URLSearchParams({ busca })}` });
  const missoes = await buscar("missoes");
  expect(missoes.statusCode, missoes.body).toBe(200);
  expect(missoes.headers["cache-control"]).toBe("public, max-age=300");
  expect(buscaEntidadesSchema.parse(missoes.json()).entidades.map(({ nome }) => nome)).toEqual(["CTG Rincão das Missões", "CTG Sentinela das Missões"]);
  expect(buscaEntidadesSchema.parse((await buscar("Piquete giruá")).json()).entidades).toMatchObject([{ nome: "Piquete Porteira do Sul", cidade_uf: "Giruá/RS" }]);
  expect((await buscar("nenhum com esse nome")).json()).toEqual({ entidades: [] });
  for (const curta of ["", "ct", "  a  "]) expect((await buscar(curta)).statusCode).toBe(422);
  await banco.db.insert(entidades_tradicionalistas).values(Array.from({ length: 12 }, (_, i) => ({ id: v7(), nome: `CTG Repetido ${i}`, cidade: "Ijuí", uf: "RS", tipo: "CTG" as const, created_at: new Date().toISOString() })));
  expect(buscaEntidadesSchema.parse((await buscar("repetido ijui")).json()).entidades).toHaveLength(10);
});

it("mostra o rodeio com preço completo e sem dado pessoal", async () => {
  await criar();
  const resposta = await api.inject({ method: "GET", url: `/api/v1/publico/rodeios/${slug}` });
  expect(resposta.statusCode, resposta.body).toBe(200);
  expect(resposta.headers["cache-control"]).toBe("no-store");
  const dados = rodeioPublicoSchema.parse(resposta.json());
  expect(dados).toMatchObject({ inscricoes_abertas: true, termo: TERMO_INSCRICAO, pagamento_online: { disponivel: true, demonstracao: true } });
  const individual = dados.modalidades.find(({ id }) => id === individualId);
  // 100,00 + 4% da plataforma + 1,99 do Pix; o cartão soma 0,49 + 2,99% sobre o total cobrado.
  expect(individual?.preco).toMatchObject({ inscricao_centavos: 10_000, total_pix_centavos: 10_599, balcao_centavos: 12_000 });
  if (dados.pagamento_online.cartao) expect(individual?.preco.total_cartao_centavos).toBe(10_772);

  const proibidas = new Set(["cpf", "membros", "competidores", "telefone", "telefone_whatsapp", "email", "data_nascimento", "responsavel_legal_nome", "responsavel_legal_cpf", "gateway_subaccount_id", "tenant_id"]);
  expect(chaves(dados).filter((chave) => proibidas.has(chave))).toEqual([]);
  const pessoas = await banco.db.select({ nome: competidores.nome, cpf: competidores.cpf }).from(competidores);
  expect(pessoas.length).toBeGreaterThan(10);
  expect(pessoas.filter(({ nome, cpf }) => resposta.body.includes(nome) || resposta.body.includes(cpf))).toEqual([]);
  expect((await api.inject({ method: "GET", url: `/api/v1/publico/rodeios/${rascunho}` })).statusCode).toBe(404);
});

it("grava aceite, valores e uma única cobrança mesmo com repetição", async () => {
  const corpo = pedido({ termo_aceite_ip: undefined });
  const [primeira, segunda] = [await comprar(corpo), await comprar(corpo)];
  expect(primeira.statusCode, primeira.body).toBe(201);
  expect(segunda.json()).toEqual(primeira.json());
  const cobranca = cobrancaPublicaSchema.parse(primeira.json());
  expect(cobranca).toMatchObject({ situacao: "AGUARDANDO_PAGAMENTO", metodo: "PIX", valor_inscricao_centavos: 10_000, valor_total_centavos: 10_599, url_pagamento: null, demonstracao: true });
  expect(cobranca.pix_copia_e_cola).toContain("DEMONSTRACAO-SEM-VALOR");
  expect(cobranca.codigo_formacao).toBe("ON-0039");

  const { inscricao, original } = await estado(cobranca.inscricao_id);
  expect(inscricao).toMatchObject({ status_pagamento: "PENDENTE", valor_devido_centavos: 10_000, valor_pago_centavos: 0, termo_aceite_versao: TERMO_INSCRICAO.versao, termo_aceite_ip: "203.0.113.7" });
  expect(inscricao.termo_aceite_em).toMatch(/Z$/);
  expect(original).toMatchObject({ origem: "ONLINE", metodo: "PIX", status: "PENDENTE", valor_bruto_centavos: 10_599, taxa_plataforma_centavos: 400, taxa_gateway_centavos: 199, valor_liquido_ctg_centavos: 10_000, gateway_payment_id: `sbx_${original.id}` });
  expect(await banco.db.select().from(cobrancas_online).where(eq(cobrancas_online.inscricao_id, inscricao.id))).toHaveLength(1);
  // O documento do pagador vai ao provedor e não fica guardado aqui.
  const recibos = await banco.db.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, corpo.client_mutation_id));
  expect(JSON.stringify([recibos, original, await banco.db.select().from(cobrancas_online)])).not.toContain("11144477735");
  expect((await comprar({ ...corpo, metodo: "CARTAO_CREDITO" })).statusCode).toBe(409);
});

it("recusa inscrição sem aceite, sem ciência, com termo antigo ou fora das regras", async () => {
  const casos: [object, number][] = [
    [{ ciente_sem_reembolso: false }, 422], [{ termo_aceite_versao: undefined }, 422], [{ termo_aceite_versao: "0" }, 409], [{ campo_estranho: 1 }, 422],
    [{ modalidade_id: v7() }, 404], [{ modalidade_id: duplaId }, 422], [{ modalidade_id: vacaId }, 422], [{ entidade_representada_id: v7() }, 422],
    [{ membros: [pessoa("52998224725", "Sem nascimento", { data_nascimento: undefined })] }, 422],
  ];
  for (const [mudancas, codigo] of casos) {
    const resposta = await comprar(pedido(mudancas));
    expect(resposta.statusCode, `${JSON.stringify(mudancas)} ${resposta.body}`).toBe(codigo);
  }
  expect((await comprar(pedido(), "nao-existe")).statusCode).toBe(404);
  expect((await comprar(pedido(), rascunho)).statusCode).toBe(404);
  expect(await banco.db.select().from(competidores).where(eq(competidores.cpf, "52998224725"))).toEqual([]);

  await banco.db.update(modalidades).set({ porteira_fechada_em: new Date().toISOString() }).where(eq(modalidades.id, individualId));
  expect((await comprar(pedido())).statusCode).toBe(409);
  await banco.db.update(modalidades).set({ porteira_fechada_em: null }).where(eq(modalidades.id, individualId));
  await banco.db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, rodeioId));
  expect((await comprar(pedido())).json()).toEqual({ erro: "As inscrições online deste rodeio estão encerradas." });
});

it("bloqueia o cartão perto do rodeio, com o motivo, e mantém o Pix", async () => {
  const dia = (dias: number) => new Date(Date.now() - 3 * 3_600_000 + dias * 86_400_000).toISOString().slice(0, 10);
  await banco.db.update(rodeios).set({ data_inicio: dia(6), data_fim: dia(8) }).where(eq(rodeios.id, rodeioId));
  const noCartao = await criar({ metodo: "CARTAO_CREDITO" });
  expect(noCartao).toMatchObject({ metodo: "CARTAO_CREDITO", valor_total_centavos: 10_772, pix_copia_e_cola: null });
  expect(noCartao.url_pagamento).toContain("demonstracao.invalid");

  await banco.db.update(rodeios).set({ data_inicio: dia(5) }).where(eq(rodeios.id, rodeioId));
  const recusada = await comprar(pedido({ metodo: "CARTAO_CREDITO" }));
  expect(recusada.statusCode).toBe(409);
  expect(recusada.json().erro).toContain("Utilize Pix");
  const publico = rodeioPublicoSchema.parse((await api.inject({ method: "GET", url: `/api/v1/publico/rodeios/${slug}` })).json());
  expect(publico.pagamento_online).toMatchObject({ cartao: false, dias_ate_inicio: 5, motivo_bloqueio_cartao: "Vendas no cartão encerram 5 dias antes do rodeio. Utilize Pix." });
  expect(publico.modalidades.every(({ preco }) => preco.total_cartao_centavos === null)).toBe(true);
  // O vencimento nunca passa do primeiro dia do rodeio.
  await banco.db.update(rodeios).set({ data_inicio: dia(1) }).where(eq(rodeios.id, rodeioId));
  expect(await criar()).toMatchObject({ metodo: "PIX", vence_em: dia(1) });
});

it("exige consentimento do responsável por menor e não troca cadastro existente", async () => {
  const crianca = pessoa("52998224725", "Piá da Vaca", { data_nascimento: `${new Date().getUTCFullYear() - 9}-01-15` });
  const vaca = { modalidade_id: vacaId, categoria_id: catVaca };
  expect((await comprar(pedido({ ...vaca, membros: [crianca] }))).statusCode).toBe(422);
  const consentimento = { responsavel_legal_nome: "Mãe do Piá", responsavel_legal_cpf: "11144477735", responsavel_legal_telefone: "55999990000", consentimento_lgpd_em: new Date().toISOString(), consentimento_lgpd_versao: "1", mascarar_nome_publico: 1 };
  const { inscricao_id } = await criar({ ...vaca, membros: [{ ...crianca, consentimento }] });
  const [gravado] = await banco.db.select({ pessoa: competidores }).from(inscricao_membros).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id)).where(eq(inscricao_membros.inscricao_id, inscricao_id));
  expect(gravado?.pessoa).toMatchObject({ responsavel_legal_cpf: "11144477735", mascarar_nome_publico: 1 });

  // Outro nascimento para o mesmo CPF: o portal responde como dado inválido, sem confirmar que o CPF existe.
  const divergente = await comprar(pedido({ membros: [pessoa("52998224725", "Outro nome")] }));
  expect(divergente.statusCode).toBe(422);
  expect(divergente.body).not.toContain("cadastr");
  expect((await banco.db.select().from(competidores).where(eq(competidores.cpf, "52998224725")))[0]).toEqual(gravado?.pessoa);
});

it("não inscreve outra pessoa quando o primeiro nome não é o do CPF", async () => {
  const { inscricao_id } = await criar({ membros: [pessoa("52998224725", "João Batista Prestes")] });
  const antes = await banco.db.select().from(competidores).where(eq(competidores.cpf, "52998224725"));
  const trocado = await comprar(pedido({ membros: [pessoa("52998224725", "Pedro Prestes")] }));
  expect(trocado.statusCode, trocado.body).toBe(422);
  // A resposta é a de um dado inválido qualquer: não conta que o CPF existe, nem de quem é.
  expect(trocado.body).not.toMatch(/cadastr|jo[aã]o|batista/i);
  expect(await banco.db.select().from(competidores).where(eq(competidores.cpf, "52998224725"))).toEqual(antes);
  expect(await banco.db.select({ id: inscricao_membros.inscricao_id }).from(inscricao_membros).where(eq(inscricao_membros.competidor_id, antes[0]?.id ?? ""))).toEqual([{ id: inscricao_id }]);
  // Acento, caixa e sobrenome a mais ou a menos não são outra pessoa.
  await criar({ membros: [pessoa("52998224725", "JOAO  Prestes")] });
});

it("solta o cadastro que só tem inscrição online vencida e nunca paga", async () => {
  const cpf = "52998224725", dono = { membros: [pessoa(cpf, "João Batista", { data_nascimento: "1985-03-20" })] };
  const cadastro = async () => { const [linha] = await banco.db.select().from(competidores).where(eq(competidores.cpf, cpf)); if (!linha) throw new Error("Cadastro ausente."); return linha; };
  const vencer = (inscricaoId: string) => banco.db.update(cobrancas_online).set({ vence_em: "2026-01-01" }).where(eq(cobrancas_online.inscricao_id, inscricaoId));
  // Alguém digitou o CPF errado, ou o de outra pessoa, e não pagou.
  const errada = await criar({ membros: [pessoa(cpf, "Pedro Prestes")] });
  const primeiro = await cadastro();
  // Enquanto aquela cobrança pode ser paga, os dados dela valem.
  expect((await comprar(pedido(dono))).statusCode).toBe(422);
  expect(await cadastro()).toEqual(primeiro);
  await vencer(errada.inscricao_id);
  const certa = await criar(dono);
  expect(await cadastro()).toMatchObject({ id: primeiro.id, nome: "João Batista", data_nascimento: "1985-03-20", created_at: primeiro.created_at });
  // Nada foi apagado: a inscrição antiga continua lá, sem pagamento.
  expect((await estado(errada.inscricao_id)).inscricao).toMatchObject({ status_pagamento: "PENDENTE", valor_pago_centavos: 0 });
  // Com uma inscrição paga, mesmo depois do vencimento, o cadastro não muda mais pelo portal.
  await vencer(certa.inscricao_id);
  const { original } = await estado(certa.inscricao_id);
  expect(await situacao(aviso(original.id, certa.valor_total_centavos))).toEqual({ recebido: true, situacao: "APLICADO" });
  const confirmado = await cadastro();
  expect((await comprar(pedido({ membros: [pessoa(cpf, "Pedro Prestes")] }))).statusCode).toBe(422);
  expect(await cadastro()).toEqual(confirmado);
});

it("não solta o cadastro que a secretaria já usou", async () => {
  const { inscricao_id } = await criar({ membros: [pessoa("52998224725", "João Batista")] });
  await banco.db.update(cobrancas_online).set({ vence_em: "2026-01-01" }).where(eq(cobrancas_online.inscricao_id, inscricao_id));
  await banco.db.update(inscricoes).set({ check_in_cancha_em: new Date().toISOString() }).where(eq(inscricoes.id, inscricao_id));
  expect((await comprar(pedido({ membros: [pessoa("52998224725", "Pedro Prestes")] }))).statusCode).toBe(422);
  // Quem veio do balcão ou de antes não tem cobrança online: vale o que está registrado.
  const [conhecido] = await banco.db.select({ pessoa: competidores }).from(inscricao_membros).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id)).innerJoin(inscricoes, eq(inscricoes.id, inscricao_membros.inscricao_id)).where(ne(inscricoes.id, inscricao_id)).limit(1);
  if (!conhecido) throw new Error("Demonstração sem inscrição anterior.");
  expect((await comprar(pedido({ membros: [pessoa(conhecido.pessoa.cpf, "Outra Pessoa")] }))).statusCode).toBe(422);
  expect((await banco.db.select().from(competidores).where(eq(competidores.id, conhecido.pessoa.id)))[0]).toEqual(conhecido.pessoa);
});

it("registra a hora do servidor no aceite do responsável e só aceita o termo que está no ar", async () => {
  const crianca = pessoa("52998224725", "Piá da Vaca", { data_nascimento: `${new Date().getUTCFullYear() - 9}-01-15` });
  const consentimento = { responsavel_legal_nome: "Mãe do Piá", responsavel_legal_cpf: "11144477735", consentimento_lgpd_em: "2020-01-01T00:00:00.000Z", consentimento_lgpd_versao: TERMO_RESPONSAVEL.versao };
  const comprarVaca = (aceite: object) => comprar(pedido({ modalidade_id: vacaId, categoria_id: catVaca, membros: [{ ...crianca, consentimento: aceite }] }));
  const antigo = await comprarVaca({ ...consentimento, consentimento_lgpd_versao: "0" });
  expect(antigo.statusCode, antigo.body).toBe(409);
  expect(antigo.json().erro).toContain("autorização do responsável");
  expect(await banco.db.select().from(competidores).where(eq(competidores.cpf, "52998224725"))).toEqual([]);
  const inicio = new Date().toISOString();
  expect((await comprarVaca(consentimento)).statusCode).toBe(201);
  const [gravado] = await banco.db.select().from(competidores).where(eq(competidores.cpf, "52998224725"));
  expect(gravado).toMatchObject({ consentimento_lgpd_versao: TERMO_RESPONSAVEL.versao });
  expect(gravado?.consentimento_lgpd_em).toBe(gravado?.created_at);
  expect((gravado?.consentimento_lgpd_em ?? "") >= inicio).toBe(true);
});

it("recebe o mesmo aviso de Pix três vezes e registra um pagamento", async () => {
  const cobranca = await criar();
  const { original } = await estado(cobranca.inscricao_id);
  const corpo = aviso(original.id, cobranca.valor_total_centavos);
  expect(await Promise.all([situacao(corpo), situacao(corpo), situacao(corpo)])).toEqual(expect.arrayContaining([{ recebido: true, situacao: "APLICADO" }, { recebido: true, situacao: "REPETIDO" }]));
  // O provedor também manda dois eventos diferentes para o mesmo dinheiro (confirmado e recebido).
  expect(await situacao(aviso(original.id, cobranca.valor_total_centavos))).toEqual({ recebido: true, situacao: "IGNORADO" });
  const depois = await estado(cobranca.inscricao_id);
  expect(depois.inscricao).toMatchObject({ status_pagamento: "PAGO", valor_pago_centavos: 10_000 });
  expect(depois.original).toMatchObject({ status: "PAGO", valor_bruto_centavos: 10_599, valor_liquido_ctg_centavos: 10_000, taxa_gateway_centavos: 199, taxa_plataforma_centavos: 400 });
  expect(depois.avisos.map(({ situacao: s }) => s).sort()).toEqual(["APLICADO", "IGNORADO"]);
  expect(await consultar(cobranca.inscricao_id)).toMatchObject({ situacao: "PAGA", pix_copia_e_cola: null });
});

it("recusa aviso sem assinatura, ilegível ou de provedor não configurado", async () => {
  const cobranca = await criar();
  const { original } = await estado(cobranca.inscricao_id);
  const corpo = aviso(original.id, cobranca.valor_total_centavos);
  expect((await avisar(corpo, "")).statusCode).toBe(401);
  expect((await avisar(corpo, assinarSandbox(corpo, `${segredo}x`))).statusCode).toBe(401);
  expect((await avisar(corpo.replace("PAGO", "PAGO "), assinarSandbox(corpo, segredo))).statusCode).toBe(401);
  expect((await avisar("{")).statusCode).toBe(422);
  expect((await api.inject({ method: "POST", url: "/api/v1/financeiro/webhooks/asaas", payload: {} })).statusCode).toBe(404);
  expect(await estado(cobranca.inscricao_id)).toMatchObject({ inscricao: { status_pagamento: "PENDENTE" }, original: { status: "PENDENTE" }, avisos: [] });
  expect(await situacao(aviso(v7(), 10_599))).toEqual({ recebido: true, situacao: "DESCONHECIDO" });
});

it("separa para conferência o valor divergente e registra sem inscrever o pagamento após o rodeio", async () => {
  const cobranca = await criar();
  const { original } = await estado(cobranca.inscricao_id);
  expect(await situacao(aviso(original.id, 10_000))).toEqual({ recebido: true, situacao: "CONFERIR" });
  expect(await estado(cobranca.inscricao_id)).toMatchObject({ inscricao: { status_pagamento: "PENDENTE" }, original: { status: "PENDENTE" } });
  await banco.db.update(rodeios).set({ status: "ENCERRADO" }).where(eq(rodeios.id, rodeioId));
  expect(await situacao(aviso(original.id, cobranca.valor_total_centavos))).toEqual({ recebido: true, situacao: "APLICADO" });
  // O dinheiro entrou e precisa aparecer no caixa, mas a equipe não vira paga sozinha.
  expect(await estado(cobranca.inscricao_id)).toMatchObject({ inscricao: { status_pagamento: "PENDENTE" }, original: { status: "PAGO" } });
});

it("estorna com lançamento novo, sem apagar o pagamento", async () => {
  const cobranca = await criar();
  const { original } = await estado(cobranca.inscricao_id);
  const total = cobranca.valor_total_centavos;
  expect(await situacao(aviso(original.id, total, { sentido: "ESTORNADO" }))).toEqual({ recebido: true, situacao: "CONFERIR" });
  await situacao(aviso(original.id, total));
  expect(await situacao(aviso(original.id, total, { sentido: "ESTORNADO" }))).toEqual({ recebido: true, situacao: "APLICADO" });
  expect(await situacao(aviso(original.id, total, { sentido: "ESTORNADO" }))).toEqual({ recebido: true, situacao: "IGNORADO" });
  const depois = await estado(cobranca.inscricao_id);
  expect(depois).toMatchObject({ inscricao: { status_pagamento: "ESTORNADO", valor_pago_centavos: 0 }, original: { status: "ESTORNADO", valor_bruto_centavos: total } });
  expect(depois.estornos).toHaveLength(1);
  expect(depois.estornos[0]).toMatchObject({ status: "PAGO", valor_bruto_centavos: total, origem: "ONLINE" });
  expect(await consultar(cobranca.inscricao_id)).toMatchObject({ situacao: "ESTORNADA" });
});

it("cancela a cobrança e trata pagamento posterior como conferência", async () => {
  const cobranca = await criar();
  const { original } = await estado(cobranca.inscricao_id);
  expect(await situacao(aviso(original.id, cobranca.valor_total_centavos, { sentido: "CANCELADO" }))).toEqual({ recebido: true, situacao: "APLICADO" });
  expect(await consultar(cobranca.inscricao_id)).toMatchObject({ situacao: "CANCELADA", pix_copia_e_cola: null });
  expect(await situacao(aviso(original.id, cobranca.valor_total_centavos))).toEqual({ recebido: true, situacao: "CONFERIR" });
  expect(await estado(cobranca.inscricao_id)).toMatchObject({ inscricao: { status_pagamento: "CANCELADO" }, original: { status: "CANCELADO" } });
});

it("com o Hub no comando, registra o dinheiro sem alterar a inscrição", async () => {
  const paga = await criar(), aberta = await criar({ membros: [pessoa("11144477735", "Segundo laçador")] });
  const primeira = await estado(paga.inscricao_id), segunda = await estado(aberta.inscricao_id);
  await situacao(aviso(primeira.original.id, paga.valor_total_centavos));
  await assumirHub();
  await banco.db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, rodeioId));
  expect(await situacao(aviso(segunda.original.id, aberta.valor_total_centavos))).toEqual({ recebido: true, situacao: "AGUARDANDO_HUB" });
  expect(await situacao(aviso(primeira.original.id, paga.valor_total_centavos, { sentido: "ESTORNADO" }))).toEqual({ recebido: true, situacao: "AGUARDANDO_HUB" });
  expect(await estado(aberta.inscricao_id)).toMatchObject({ inscricao: { status_pagamento: "PENDENTE" }, original: { status: "PAGO" } });
  expect(await estado(paga.inscricao_id)).toMatchObject({ inscricao: { status_pagamento: "PAGO" }, original: { status: "ESTORNADO" }, estornos: [{ status: "PAGO" }] });
});

it("não oferece pagamento online sem provedor compatível com a entidade", async () => {
  await banco.db.update(tenants).set({ gateway_provider: "ASAAS" }).where(eq(tenants.id, tenantId));
  expect((await comprar(pedido())).statusCode).toBe(409);
  const semProvedor = await criarApi({ ...configuracao, databaseUrl: copia.url("cloud.db") });
  try {
    const lido = rodeioPublicoSchema.parse((await semProvedor.inject({ method: "GET", url: `/api/v1/publico/rodeios/${slug}` })).json());
    expect(lido.pagamento_online).toMatchObject({ disponivel: false, cartao: false });
    expect((await semProvedor.inject({ method: "POST", url: `/api/v1/publico/rodeios/${slug}/checkout`, payload: pedido() })).statusCode).toBe(503);
  } finally { await semProvedor.close(); }
  expect(await banco.db.select().from(transacoes_financeiras).where(and(eq(transacoes_financeiras.rodeio_id, rodeioId), eq(transacoes_financeiras.origem, "ONLINE")))).toEqual([]);
});

it("identifica o aparelho atrás do proxy só quando o proxy é confiável", async () => {
  const cabecalhos = { "x-forwarded-for": "198.51.100.9" };
  const semConfianca = await api.inject({ method: "POST", url: `/api/v1/publico/rodeios/${slug}/checkout`, payload: pedido(), headers: cabecalhos, remoteAddress: "127.0.0.1" });
  expect((await estado(cobrancaPublicaSchema.parse(semConfianca.json()).inscricao_id)).inscricao.termo_aceite_ip).toBe("127.0.0.1");
  const atras = await criarApi({ ...configuracao, databaseUrl: copia.url("cloud.db"), pagamentos: [{ provedor: "SANDBOX", segredoWebhook: segredo, taxas }], proxiesConfiaveis: ["loopback"] });
  try {
    const enviar = (remoteAddress: string, cpf: string) => atras.inject({ method: "POST", url: `/api/v1/publico/rodeios/${slug}/checkout`, payload: pedido({ membros: [pessoa(cpf, "Outra pessoa")] }), headers: cabecalhos, remoteAddress });
    const peloProxy = cobrancaPublicaSchema.parse((await enviar("127.0.0.1", "11144477735")).json());
    expect((await estado(peloProxy.inscricao_id)).inscricao.termo_aceite_ip).toBe("198.51.100.9");
    const direto = cobrancaPublicaSchema.parse((await enviar("203.0.113.50", "11144477735")).json());
    expect((await estado(direto.inscricao_id)).inscricao.termo_aceite_ip).toBe("203.0.113.50");
  } finally { await atras.close(); }
});
