import { asc, eq } from "drizzle-orm";
import { configuracaoRodeioSchema, equipeRodeioSchema, patrocinadorRodeioSchema, rodeioConfiguradoSchema } from "@gestao-campeira/contracts";
import type { MembroEquipe, RodeioConfigurado } from "@gestao-campeira/contracts";
import { audit_logs, competidores, inscricao_membros, inscricoes, entidades_tradicionalistas, mutation_receipts, openDatabase, patrocinadores_midia, rodeios, tenants, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { criarErp, enderecoErpValido } from "../src/adapters/erp.js";
import { buscarExterno, enderecoInterno } from "../src/adapters/rede.js";
import { criarApi } from "../src/app.js";
import { prepararBancos } from "./apoio-bancos.js";

const tenantId = "018f7f11-0000-7000-8000-000000000001", rodeioId = "018f7f11-0000-7000-8000-000000000002", rascunhoId = "018f7f11-0000-7000-8000-000000000003";
const outroTenant = v7(), outroPatrao = v7(), motivo = "Mudança decidida em reunião da patronagem";
const PNG = `data:image/png;base64,${Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)]).toString("base64")}`;
type Api = Awaited<ReturnType<typeof criarApi>>;
let modelo: Awaited<ReturnType<typeof prepararBancos>>, copia: Awaited<ReturnType<typeof modelo.copiar>>, api: Api, banco: Awaited<ReturnType<typeof openDatabase>>;
let patrao: string, diretor: string, secretaria: string, intruso: string, patraoId: string;

beforeAll(async () => { modelo = await prepararBancos("camp-organizacao", { "cloud.db": "demonstracao" }); }, 40_000);
afterAll(() => modelo.apagar());
beforeEach(async () => {
  copia = await modelo.copiar();
  const databaseUrl = copia.url("cloud.db"), agora = new Date().toISOString();
  banco = await openDatabase({ url: databaseUrl });
  await banco.db.insert(tenants).values({ id: outroTenant, nome_entidade: "Outra entidade", slug: `outra-${outroTenant}`, cidade: "Teste", uf: "RS", created_at: agora, updated_at: agora });
  await banco.db.insert(usuarios).values({ id: outroPatrao, tenant_id: outroTenant, nome: "Outro patrão", email: "Outro@Entidade.com.br", role: "PATRAO", created_at: agora });
  api = await criarApi({ jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", databaseUrl });
  const contas = await banco.db.select().from(usuarios).where(eq(usuarios.tenant_id, tenantId));
  const conta = (papel: string) => { const achada = contas.find(({ role }) => role === papel); if (!achada) throw new Error(`Conta ausente: ${papel}`); return achada.id; };
  const assinar = (sub: string, tenant_id = tenantId) => api.jwt.sign({ sub, tenant_id });
  patraoId = conta("PATRAO"); patrao = assinar(patraoId); diretor = assinar(conta("DIRETOR_CAMPEIRO")); secretaria = assinar(conta("SECRETARIA")); intruso = assinar(outroPatrao, outroTenant);
}, 40_000);
afterEach(async () => { banco.client.close(); await api.close(); await copia.apagar(); });

const post = (caminho: string, corpo: object, token = patrao) => api.inject({ method: "POST", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${token}` }, payload: { client_mutation_id: v7(), ...corpo } });
const get = (caminho: string, token = patrao) => api.inject({ method: "GET", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${token}` } });
const configuracao = async (id = rodeioId, token = patrao) => {
  const resposta = await get(`rodeios/${id}/configuracao`, token);
  expect(resposta.statusCode, resposta.body).toBe(200);
  return configuracaoRodeioSchema.parse(resposta.json());
};
const auditoria = (registro: string) => banco.db.select().from(audit_logs).where(eq(audit_logs.registro_id, registro)).orderBy(asc(audit_logs.created_at), asc(audit_logs.id));
/** O que a tela devolve ao salvar: o que leu, sem o que só a API controla. */
const formulario = ({ id: _id, regulamento_base: _base, modelo_cobranca: _modelo, piso_minimo_centavos: _piso, status: _status, updated_at: _versao, ...dados }: RodeioConfigurado) => dados;
const dia = (dias: number) => new Date(Date.now() + dias * 86_400_000).toISOString().slice(0, 10);
const novo = (mudancas: object = {}) => ({ nome: "Rodeio da Primavera", slug: "rodeio-da-primavera", local_parque: "Parque de Exposições", cidade: "São Borja", uf: "RS", data_inicio: dia(40), data_fim: dia(42), aceitar_cartao_online: 1, cartao_cutoff_dias_antes: 5, pix_dividido: 0, pix_parcelas_max: 1, cartao_parcelas_max: 1,
  midia: { intervaloRotacaoSegundos: 10, broadcastDelayMs: 1500, mostrarPatrocinadoresOverlay: true }, ...mudancas });
const mensagens = (resposta: { json(): { campos?: { caminho: string }[] } }) => (resposta.json().campos ?? []).map(({ caminho }) => caminho);

it("cria o rodeio como rascunho, só abre as inscrições com cancha e prova, e então aparece no portal", async () => {
  expect((await post("rodeios", { rodeio: novo() }, secretaria)).statusCode).toBe(403);
  for (const [mudanca, caminho] of [[{ slug: "Rodeio São Borja" }, "rodeio.slug"], [{ data_fim: dia(39) }, "rodeio.data_fim"], [{ data_fim: dia(75) }, "rodeio.data_fim"], [{ cartao_cutoff_dias_antes: 4 }, "rodeio.cartao_cutoff_dias_antes"],
    [{ midia: { intervaloRotacaoSegundos: 10, broadcastDelayMs: 0, mostrarPatrocinadoresOverlay: true } }, "rodeio.midia.broadcastDelayMs"], [{ uf: "XX" }, "rodeio.uf"], [{ data_inicio: dia(-3), data_fim: dia(1) }, "rodeio.data_inicio"], [{ slug: "38-rodeio-santo-angelo" }, "rodeio.slug"]] as const) {
    const recusada = await post("rodeios", { rodeio: novo(mudanca) });
    expect(recusada.statusCode, caminho).toBe(422);
    expect(mensagens(recusada)).toEqual([caminho]);
  }
  await banco.db.update(tenants).set({ modelo_cobranca_padrao: "PACOTE_EVENTO", piso_minimo_rodeio_centavos: 55_000 }).where(eq(tenants.id, tenantId));
  const client_mutation_id = v7(), criado = await post("rodeios", { client_mutation_id, rodeio: novo() }, diretor);
  expect(criado.statusCode, criado.body).toBe(201);
  const rodeio = rodeioConfiguradoSchema.parse(criado.json().rodeio);
  expect(rodeio).toMatchObject({ status: "RASCUNHO", modelo_cobranca: "PACOTE_EVENTO", piso_minimo_centavos: 55_000, regulamento_base: "MTG_RS" });
  expect((await post("rodeios", { client_mutation_id, rodeio: novo() }, diretor)).json()).toEqual(criado.json());
  expect((await post("rodeios", { client_mutation_id, rodeio: novo({ nome: "Outro nome" }) }, diretor)).statusCode).toBe(409);
  expect(await banco.db.select().from(rodeios).where(eq(rodeios.slug, "rodeio-da-primavera"))).toHaveLength(1);
  expect(await auditoria(rodeio.id)).toMatchObject([{ acao: "CRIAR_RODEIO", rodeio_id: rodeio.id }]);

  expect((await configuracao(rodeio.id)).pendencias).toEqual(["Cadastre pelo menos uma cancha.", "Cadastre pelo menos uma prova com a porteira aberta."]);
  const abrir = (versao_esperada: string) => post(`rodeios/${rodeio.id}/abrir-inscricoes`, { versao_esperada });
  expect((await abrir(rodeio.updated_at)).json().erro).toBe("Cadastre pelo menos uma cancha. Cadastre pelo menos uma prova com a porteira aberta.");
  expect((await get("publico/rodeios/rodeio-da-primavera")).statusCode).toBe(404);
  const cancha = await post(`rodeios/${rodeio.id}/canchas`, { nome: "Cancha 1", codigo: "C1" });
  const { modelos } = (await get(`rodeios/${rodeio.id}/modalidades/modelos`)).json();
  const prova = await post(`rodeios/${rodeio.id}/modalidades`, { modalidade: { ...modelos[0].modalidade, cancha_padrao_id: cancha.json().cancha.id } });
  expect(prova.statusCode, prova.body).toBe(201);
  expect((await configuracao(rodeio.id)).pendencias).toEqual([]);
  expect((await abrir("2026-01-01T00:00:00.000Z")).statusCode).toBe(409);
  const aberto = await abrir(rodeio.updated_at);
  expect(aberto.statusCode, aberto.body).toBe(200);
  expect(aberto.json().rodeio.status).toBe("INSCRICOES_ABERTAS");
  expect((await abrir(aberto.json().rodeio.updated_at)).json().erro).toBe("As inscrições deste rodeio já estão abertas.");
  expect((await get("publico/rodeios/rodeio-da-primavera")).json()).toMatchObject({ inscricoes_abertas: true });
});

it("edita com versão conferida, protege o link divulgado e pede motivo para mudar o combinado", async () => {
  const { rodeio } = await configuracao(), dados = formulario(rodeio);
  const salvar = (mudancas: object, extra: object = {}, id = rodeioId, versao_esperada = rodeio.updated_at) => post(`rodeios/${id}/configuracao`, { versao_esperada, rodeio: { ...dados, ...mudancas }, ...extra });
  expect((await get(`rodeios/${rodeioId}/configuracao`, intruso)).statusCode).toBe(404);
  expect((await get(`rodeios/${rodeioId}/configuracao`, secretaria)).statusCode).toBe(403);
  expect(mensagens(await salvar({ slug: "outro-endereco" }))).toEqual(["rodeio.slug"]);
  expect(mensagens(await salvar({ local_parque: "Outro parque" }))).toEqual(["motivo"]);
  const simples = await salvar({ midia: { intervaloRotacaoSegundos: 15, broadcastDelayMs: 3000, mostrarPatrocinadoresOverlay: false } });
  expect(simples.statusCode, simples.body).toBe(200);
  expect(simples.json().rodeio.midia).toEqual({ intervaloRotacaoSegundos: 15, broadcastDelayMs: 3000, mostrarPatrocinadoresOverlay: false });
  expect((await salvar({ nome: "Com versão antiga" })).statusCode).toBe(409);
  const mudado = await salvar({ local_parque: "Outro parque" }, { motivo }, rodeioId, simples.json().rodeio.updated_at);
  expect(mudado.statusCode, mudado.body).toBe(200);
  expect((await auditoria(rodeioId)).filter(({ acao }) => acao === "EDITAR_RODEIO").map((item) => item.motivo)).toEqual(["Edição do rodeio pela organização.", motivo]);

  const rascunho = (await configuracao(rascunhoId)).rodeio;
  const renomeado = await post(`rodeios/${rascunhoId}/configuracao`, { versao_esperada: rascunho.updated_at, rodeio: { ...formulario(rascunho), slug: "novo-endereco" } });
  expect(renomeado.statusCode, renomeado.body).toBe(200);
  await banco.db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, rodeioId));
  expect((await salvar({}, {}, rodeioId, mudado.json().rodeio.updated_at)).json().erro).toBe("O rodeio já começou: o cadastro não muda mais durante a operação.");
});

it("recusa a data de início que deixaria alguém fora da categoria ou menor sem autorização", async () => {
  const { rodeio } = await configuracao(), dados = formulario(rodeio);
  const competidor = { id: v7(), cpf: "12345678909", nome: "Laçador de Teste" }, inscricaoId = v7(), agora = new Date().toISOString();
  await banco.db.insert(competidores).values({ ...competidor, created_at: agora, updated_at: agora });
  await banco.db.insert(inscricoes).values({ id: inscricaoId, client_mutation_id: v7(), tenant_id: tenantId, rodeio_id: rodeioId, modalidade_id: "018f7f11-0000-7000-8000-000000000018", codigo_formacao: "ON-9001", status_pagamento: "PAGO", valor_devido_centavos: 100, valor_pago_centavos: 100, created_at: agora, updated_at: agora });
  await banco.db.insert(inscricao_membros).values({ id: v7(), inscricao_id: inscricaoId, competidor_id: competidor.id });
  const [ano, resto] = [Number(rodeio.data_inicio.slice(0, 4)), rodeio.data_inicio.slice(4)];
  // Completa 18 anos exatamente na data atual: antecipar o rodeio em um dia o torna menor.
  await banco.db.update(competidores).set({ data_nascimento: `${ano - 18}${resto}`, consentimento_lgpd_em: null }).where(eq(competidores.id, competidor.id));
  const vespera = new Date(Date.parse(rodeio.data_inicio) - 86_400_000).toISOString().slice(0, 10);
  const mudar = () => post(`rodeios/${rodeioId}/configuracao`, { versao_esperada: rodeio.updated_at, rodeio: { ...dados, data_inicio: vespera }, motivo });
  const recusada = await mudar();
  expect(recusada.statusCode, recusada.body).toBe(409);
  expect(recusada.json().erro).toContain("uma inscrição fora da regra de idade: ON-9001");
  // Autorização pela metade não serve: o banco do computador do parque recusaria a inscrição, mesmo cancelada, e o rodeio não carregaria.
  await banco.db.update(competidores).set({ consentimento_lgpd_em: new Date().toISOString() }).where(eq(competidores.id, competidor.id));
  expect((await mudar()).statusCode).toBe(409);
  await banco.db.update(inscricoes).set({ status_pagamento: "CANCELADO" }).where(eq(inscricoes.id, inscricaoId));
  expect((await mudar()).statusCode).toBe(409);
  await banco.db.update(competidores).set({ responsavel_legal_nome: "Responsável de Teste", responsavel_legal_cpf: "11144477735", consentimento_lgpd_versao: "1" }).where(eq(competidores.id, competidor.id));
  expect((await mudar()).statusCode).toBe(200);
});

it("cadastra patrocinador com imagem conferida, sem devolver nem auditar o arquivo", async () => {
  const caminho = `rodeios/${rodeioId}/patrocinadores`, patrocinador = { nome_empresa: "Ferragem Missões", cota: "OURO", peso_rotacao: 3, exibir_telao: 1, exibir_overlay: 1, exibir_mobile: 1, valor_cota_centavos: 250_000, ativo: 1 };
  expect((await post(caminho, { patrocinador, logo: PNG }, secretaria)).statusCode).toBe(403);
  for (const logo of ["javascript:alert(1)", "http://site.com/logo.png", "/api/v1/rodeios", "data:image/svg+xml;base64,PHN2Zy8+", `data:image/png;base64,${Buffer.from("<html>").toString("base64")}`]) {
    const recusada = await post(caminho, { patrocinador, logo });
    expect(recusada.statusCode, logo).toBe(422);
    expect(mensagens(recusada)).toEqual(["logo"]);
  }
  expect((await post(caminho, { patrocinador, logo: `data:image/png;base64,${"A".repeat(130_000)}` })).statusCode).toBe(422);
  expect((await post(caminho, { patrocinador, logo: `data:image/png;base64,${"A".repeat(500_000)}` })).statusCode).toBe(413);

  const criado = await post(caminho, { patrocinador, logo: PNG, banner: "https://cdn.exemplo.com.br/banner.png" });
  expect(criado.statusCode, criado.body).toBe(201);
  const gravado = patrocinadorRodeioSchema.parse(criado.json().patrocinador);
  expect(gravado.logo).toMatch(new RegExp(`^/api/v1/midia/patrocinadores/${gravado.id}/logo\\?v=`));
  expect(gravado.banner).toBe("https://cdn.exemplo.com.br/banner.png");
  const imagem = await api.inject({ method: "GET", url: gravado.logo ?? "" });
  expect([imagem.statusCode, imagem.headers["content-type"]]).toEqual([200, "image/png"]);

  const editar = (versao_esperada: string, extra: object) => post(`${caminho}/${gravado.id}/editar`, { versao_esperada, patrocinador: { ...patrocinador, cota: "MASTER" }, ...extra });
  expect((await post(`rodeios/${rascunhoId}/patrocinadores/${gravado.id}/editar`, { versao_esperada: gravado.versao, patrocinador })).statusCode).toBe(404);
  const mantida = await editar(gravado.versao, {});
  expect(mantida.json().patrocinador).toMatchObject({ cota: "MASTER", logo: gravado.logo });
  expect((await editar(gravado.versao, {})).statusCode).toBe(409);
  const retirada = await editar(mantida.json().patrocinador.versao, { logo: null, banner: null });
  expect(retirada.json().patrocinador).toMatchObject({ logo: null, banner: null });
  expect((await configuracao()).patrocinadores.find(({ id }) => id === gravado.id)).toEqual(retirada.json().patrocinador);

  const registros = JSON.stringify([await auditoria(gravado.id), await banco.db.select().from(mutation_receipts)]);
  expect(registros).toContain("CRIAR_PATROCINADOR");
  expect(registros).not.toContain("base64");
  await banco.db.update(patrocinadores_midia).set({ rodeio_id: rascunhoId });
  await banco.db.insert(patrocinadores_midia).values(Array.from({ length: 40 }, (_, i) => ({ id: v7(), tenant_id: tenantId, rodeio_id: rodeioId, nome_empresa: `Empresa ${i}`, logo_url: "" })));
  expect((await post(caminho, { patrocinador })).statusCode).toBe(409);
});

const equipe = async (token = patrao) => equipeRodeioSchema.parse((await get(`rodeios/${rodeioId}/equipe`, token)).json());
const membro = async (id: string): Promise<MembroEquipe> => { const achado = (await equipe()).equipe.find((item) => item.id === id); if (!achado) throw new Error("Pessoa ausente."); return achado; };

it("cadastra a equipe com PIN único e senha própria, e a pessoa entra com a senha na nuvem e com o PIN no parque", async () => {
  const caminho = `rodeios/${rodeioId}/equipe`, pessoa = { nome: "Tesoureira", email: "Tesouraria@Sentinela.com.br", papel: "TESOUREIRO" };
  expect((await equipe(diretor)).pode_editar).toBe(false);
  expect(JSON.stringify(await equipe())).not.toMatch(/\$2[aby]\$|hash/);
  for (const token of [diretor, secretaria]) expect((await post(caminho, { membro: pessoa }, token)).statusCode).toBe(403);
  expect((await post(caminho, { membro: { ...pessoa, papel: "SUPER_ADMIN" } })).statusCode).toBe(422);
  for (const email of ["outro@entidade.com.br", "PATRAO@sentinela.com.br"]) expect((await post(caminho, { membro: { ...pessoa, email } })).json().campos).toEqual([{ caminho: "membro.email", mensagem: "Este e-mail não pode ser usado. Informe outro." }]);
  const criada = await post(caminho, { membro: pessoa });
  expect(criada.statusCode, criada.body).toBe(201);
  const { id, email, tem_pin, tem_senha } = criada.json().membro;
  expect({ email, tem_pin, tem_senha }).toEqual({ email: "tesouraria@sentinela.com.br", tem_pin: false, tem_senha: false });

  for (const pin of ["123456", "888888", "12345"]) expect((await post(`${caminho}/${id}/pin`, { pin })).statusCode, pin).toBe(422);
  // 222222 é o PIN do diretor no seed, e recusá-lo por ser óbvio esconderia o teste; por isso o diretor ganha outro.
  const { equipe: todos } = await equipe(), diretorId = todos.find(({ papel }) => papel === "DIRETOR_CAMPEIRO")?.id ?? "";
  expect((await post(`${caminho}/${diretorId}/pin`, { pin: "482915" })).statusCode).toBe(200);
  expect((await post(`${caminho}/${id}/pin`, { pin: "482915" })).json().campos).toEqual([{ caminho: "pin", mensagem: "Escolha outro PIN." }]);
  const client_mutation_id = v7(), definido = await post(`${caminho}/${id}/pin`, { client_mutation_id, pin: "730264" });
  expect(definido.statusCode, definido.body).toBe(200);
  expect((await post(`${caminho}/${id}/pin`, { client_mutation_id, pin: "730264" })).json()).toEqual(definido.json());
  expect((await post(`${caminho}/${id}/pin`, { client_mutation_id, pin: "730265" })).statusCode).toBe(409);
  expect((await post(`${caminho}/${id}/senha`, { senha: "curta" })).statusCode).toBe(422);
  expect((await post(`${caminho}/${id}/senha`, { senha: "é".repeat(40) })).statusCode).toBe(422);
  expect((await post(`${caminho}/${id}/senha`, { senha: "cavalo-crioulo-7" })).json().membro.tem_senha).toBe(true);
  const entrar = (rota: string, payload: object) => api.inject({ method: "POST", url: `/api/v1/auth/${rota}`, payload });
  expect((await entrar("login-pin", { rodeio_id: rodeioId, pin: "730264" })).statusCode).toBe(401);
  const porSenha = (await entrar("login", { email: "tesouraria@sentinela.com.br", senha: "cavalo-crioulo-7" })).json();
  expect(porSenha.papel).toBe("TESOUREIRO");
  const parque = await criarApi({ jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", databaseUrl: copia.url("cloud.db"), servico: "HUB" });
  try { expect((await parque.inject({ method: "POST", url: "/api/v1/auth/login-pin", payload: { rodeio_id: rodeioId, pin: "730264" } })).json().papel).toBe("TESOUREIRO"); }
  finally { await parque.close(); }
  const porPin = { token: api.jwt.sign({ sub: id, tenant_id: tenantId, rodeio_id: rodeioId }) };
  // Trocar a senha encerra quem entrou com a anterior; quem está no parque com o PIN segue trabalhando.
  expect((await get("rodeios", porSenha.token)).statusCode).toBe(200);
  expect((await post(`${caminho}/${id}/senha`, { senha: "outra-tropilha-9" })).statusCode).toBe(200);
  expect((await get("rodeios", porSenha.token)).statusCode).toBe(401);
  expect((await get(`rodeios/${rodeioId}/preflight`, porPin.token)).statusCode).not.toBe(401);

  const registros = JSON.stringify([await auditoria(id), await banco.db.select().from(mutation_receipts)]);
  expect((await auditoria(id)).map(({ acao }) => acao)).toEqual(["CRIAR_USUARIO", "DEFINIR_PIN", "DEFINIR_SENHA", "DEFINIR_SENHA"]);
  for (const segredo of ["730264", "cavalo-crioulo-7", "outra-tropilha-9", "$2"]) expect(registros).not.toContain(segredo);
}, 60_000);

it("não deixa a entidade sem patrão, exige motivo e corta o acesso na hora", async () => {
  const caminho = `rodeios/${rodeioId}/equipe`, eu = await membro(patraoId), { equipe: todos } = await equipe(), alvo = todos.find(({ papel }) => papel === "SECRETARIA");
  if (!alvo) throw new Error("Secretaria ausente.");
  const editar = (quem: MembroEquipe, mudancas: object, extra: object = {}) => post(`${caminho}/${quem.id}/editar`, { versao_esperada: quem.versao, membro: { nome: quem.nome, email: quem.email, papel: quem.papel, ativo: quem.ativo, ...mudancas }, ...extra });
  expect((await editar(eu, { ativo: 0 }, { motivo })).statusCode).toBe(409);
  expect((await editar(eu, { papel: "SECRETARIA" }, { motivo })).statusCode).toBe(409);
  expect((await post(`${caminho}/${eu.id}/senha`, { senha: null })).statusCode).toBe(409);
  expect(mensagens(await editar(eu, { email: null }))).toEqual(["membro.email"]);
  expect(mensagens(await editar(alvo, { ativo: 0 }))).toEqual(["motivo"]);
  expect((await post(`${caminho}/${outroPatrao}/pin`, { pin: null })).statusCode).toBe(404);
  expect((await get("rodeios", secretaria)).statusCode).toBe(200);
  const desativada = await editar(alvo, { ativo: 0 }, { motivo });
  expect(desativada.statusCode, desativada.body).toBe(200);
  expect((await get("rodeios", secretaria)).statusCode).toBe(401);
  expect((await editar(alvo, { nome: "Versão antiga" })).statusCode).toBe(409);
  // A equipe é da entidade: continua editável com o rodeio encerrado.
  await banco.db.update(rodeios).set({ status: "ENCERRADO" }).where(eq(rodeios.id, rodeioId));
  expect((await editar(await membro(alvo.id), { ativo: 1 }, { motivo })).statusCode).toBe(200);
});

it("cadastra o ERP só na internet e não envia para a rede interna", async () => {
  const caminho = `rodeios/${rodeioId}/erp`;
  for (const url of ["http://erp.exemplo.com.br/gancho", "https://localhost/x", "https://192.168.0.10/x", "https://2130706433/x", "https://[::1]/x", "https://[::ffff:10.0.0.1]/x", "https://hub.local/x", "https://hub/x", "https://u:s@erp.exemplo.com.br/x", "nada"]) {
    expect((await post(caminho, { url, motivo })).statusCode, url).toBe(422);
    expect(enderecoErpValido(url), url).toBe(false);
  }
  expect((await post(caminho, { url: "https://erp.exemplo.com.br/x", motivo }, diretor)).statusCode).toBe(403);
  expect((await post(caminho, { url: "https://erp.exemplo.com.br/gancho?chave=segredo", motivo })).json()).toEqual({ servidor: "erp.exemplo.com.br" });
  expect((await configuracao()).erp_servidor).toBe("erp.exemplo.com.br");
  expect(JSON.stringify([await auditoria(tenantId), await banco.db.select().from(mutation_receipts)])).not.toContain("chave=segredo");
  expect((await post(caminho, { url: null, motivo })).json()).toEqual({ servidor: null });

  for (const ip of ["10.1.2.3", "172.31.0.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:192.168.0.1", "não é ip"]) expect(enderecoInterno(ip), ip).toBe(true);
  for (const ip of ["8.8.8.8", "200.160.2.3", "2001:4860:4860::8888", "2804:14c::1"]) expect(enderecoInterno(ip), ip).toBe(false);
  // Um nome público pode apontar para dentro: a conferência vale para o endereço que a conexão vai usar.
  const resolver = (address: string) => new Promise((resolve) => buscarExterno((_host, responder) => responder(null, [{ address: "8.8.8.8", family: 4 }, { address, family: 4 }]))("erp.exemplo.com.br", { all: true }, (erro, enderecos) => resolve(erro?.message ?? enderecos)));
  expect(await resolver("192.168.0.10")).toBe("O servidor aponta para a rede interna.");
  expect(await resolver("8.8.4.4")).toHaveLength(2);
  await expect(criarErp({ segredo: "s".repeat(32) }).enviar("https://10.0.0.5/x", { id: v7(), enviado_em: new Date().toISOString(), conteudo: {} })).rejects.toThrow("não é válido");
});

it("inclui entidade no diretório uma vez só, aparece na busca pública e não muda depois do início", async () => {
  const caminho = `rodeios/${rodeioId}/entidades`, entidade = { nome: "CTG Querência Nova", tipo: "CTG", cidade: "Ijuí", uf: "RS" };
  const buscar = async () => (await api.inject({ method: "GET", url: `/api/v1/publico/entidades?${new URLSearchParams({ busca: "querencia nova" })}` })).json().entidades;
  expect(await buscar()).toEqual([]);
  expect((await post(caminho, { entidade }, secretaria)).statusCode).toBe(403);
  expect((await post(caminho, { entidade }, intruso)).statusCode).toBe(404);
  expect(mensagens(await post(caminho, { entidade: { ...entidade, tipo: "CLUBE", cidade: " " } }))).toEqual(["entidade.tipo", "entidade.cidade"]);
  const client_mutation_id = v7(), criada = await post(caminho, { client_mutation_id, entidade }, diretor);
  expect(criada.statusCode, criada.body).toBe(201);
  expect((await post(caminho, { client_mutation_id, entidade }, diretor)).json()).toEqual(criada.json());
  expect(await buscar()).toEqual([criada.json().entidade]);
  const repetida = await post(caminho, { entidade: { ...entidade, nome: "ctg  querencia NOVA", cidade: "ijui" } });
  expect([repetida.statusCode, mensagens(repetida)]).toEqual([422, ["entidade.nome"]]);
  // Entidade de mesmo nome em outra cidade é outra entidade.
  expect((await post(caminho, { entidade: { ...entidade, cidade: "Panambi" } })).statusCode).toBe(201);
  expect(await banco.db.select().from(entidades_tradicionalistas).where(eq(entidades_tradicionalistas.nome, entidade.nome))).toHaveLength(2);
  const { registros } = (await get(`rodeios/${rodeioId}/auditoria?grupo=CADASTRO`)).json();
  expect(registros[0]).toMatchObject({ acao: "CRIAR_ENTIDADE", titulo: "Entidade tradicionalista incluída", alvo: "CTG Querência Nova" });
  await banco.db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, rodeioId));
  expect((await post(caminho, { entidade: { ...entidade, cidade: "Santa Rosa" } })).statusCode).toBe(409);
});

it("deixa a tesouraria escolher o rodeio para abrir o fechamento, sem abrir o cadastro", async () => {
  const tesoureiro = v7();
  await banco.db.insert(usuarios).values({ id: tesoureiro, tenant_id: tenantId, nome: "Tesouraria", email: "tesouraria@sentinela.com.br", role: "TESOUREIRO", created_at: new Date().toISOString() });
  const token = api.jwt.sign({ sub: tesoureiro, tenant_id: tenantId });
  const lista = await get("rodeios", token);
  expect(lista.statusCode, lista.body).toBe(200);
  expect(lista.json().rodeios.map(({ id }: { id: string }) => id)).toContain(rodeioId);
  expect((await get(`rodeios/${rodeioId}/configuracao`, token)).statusCode).toBe(403);
});
