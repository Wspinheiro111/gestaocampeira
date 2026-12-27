import { asc, eq, ne } from "drizzle-orm";
import { entidadeCriadaSchema, entidadeDetalheSchema, entidadesPlataformaSchema, linkGeradoSchema, patraoIncluidoSchema } from "@gestao-campeira/contracts";
import type { EntidadeGravada } from "@gestao-campeira/contracts";
import { auditoria_entidades, links_acesso, mutation_receipts, openDatabase, rodeios, tenants, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { criarApi } from "../src/app.js";
import { liberarAdministrador } from "../src/plataforma/administrador.js";
import { prepararBancos } from "./apoio-bancos.js";

const segredo = "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin = "http://localhost:3000";
const demo = "018f7f11-0000-7000-8000-000000000001", rodeioId = "018f7f11-0000-7000-8000-000000000002";
const motivo = "Combinado com a patronagem por telefone", senha = "chimarrão bem quente 7";
type Api = Awaited<ReturnType<typeof criarApi>>;
let modelo: Awaited<ReturnType<typeof prepararBancos>>, copia: Awaited<ReturnType<typeof modelo.copiar>>, api: Api, banco: Awaited<ReturnType<typeof openDatabase>>, admin: string, adminId: string;

beforeAll(async () => { modelo = await prepararBancos("camp-plataforma", { "cloud.db": "demonstracao" }); }, 40_000);
afterAll(() => modelo.apagar());
beforeEach(async () => {
  copia = await modelo.copiar();
  const databaseUrl = copia.url("cloud.db");
  banco = await openDatabase({ url: databaseUrl });
  api = await criarApi({ jwtSecret: segredo, webOrigin, databaseUrl });
  await liberarAdministrador(banco.db, { nome: "Administração", email: "admin@exemplo.com.br", segredo, webOrigin });
  const [conta] = await banco.db.select().from(usuarios).where(eq(usuarios.role, "SUPER_ADMIN"));
  if (!conta) throw new Error("Administrador ausente.");
  adminId = conta.id; admin = api.jwt.sign({ sub: conta.id, tenant_id: conta.tenant_id });
}, 40_000);
afterEach(async () => { banco.client.close(); await api.close(); await copia.apagar(); });

const post = (caminho: string, corpo: object = {}, token = admin) => api.inject({ method: "POST", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${token}` }, payload: { client_mutation_id: v7(), ...corpo } });
const livre = (caminho: string, corpo: object) => api.inject({ method: "POST", url: `/api/v1/${caminho}`, payload: corpo });
const get = (caminho: string, token = admin) => api.inject({ method: "GET", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${token}` } });
const nova = (mudancas: object = {}) => ({ nome_entidade: "CTG Porteira Aberta", slug: "ctg-porteira-aberta", cnpj: "12.ABC.345/01DE-35", regiao_tradicionalista: "3ª RT", cidade: "São Borja", uf: "RS", modelo_cobranca_padrao: "PACOTE_EVENTO", piso_minimo_rodeio_centavos: 60000, taxa_split_padrao_bps: 350, repassar_taxa_competidor: 0, ...mudancas });
const patrao = { nome: "Patrão Novo", email: "Patrao@PorteiraAberta.com.br" };
const caminhos = (resposta: { json(): { campos?: { caminho: string }[] } }) => (resposta.json().campos ?? []).map(({ caminho }) => caminho);
const codigo = (caminho: string) => caminho.slice("/acesso#".length);
const formulario = ({ id: _id, ativo: _ativo, created_at: _criado, updated_at: _versao, ...dados }: EntidadeGravada) => dados;
const detalhe = async (id: string) => entidadeDetalheSchema.parse((await get(`plataforma/entidades/${id}`)).json());
async function criar() {
  const resposta = await post("plataforma/entidades", { entidade: nova(), patrao });
  expect(resposta.statusCode, resposta.body).toBe(201);
  return entidadeCriadaSchema.parse(resposta.json());
}

it("cria o CTG pela administração, e o patrão convidado define a senha, entra e monta o rodeio", async () => {
  const client_mutation_id = v7(), corpo = { client_mutation_id, entidade: nova(), patrao };
  const criada = await post("plataforma/entidades", corpo);
  expect(criada.statusCode, criada.body).toBe(201);
  const { entidade, link } = entidadeCriadaSchema.parse(criada.json());
  expect(entidade).toMatchObject({ slug: "ctg-porteira-aberta", cnpj: "12ABC34501DE35", modelo_cobranca_padrao: "PACOTE_EVENTO", taxa_split_padrao_bps: 350, ativo: 1 });
  // Repetir devolve o mesmo link, e nem o banco nem o recibo guardam o código que o abre.
  expect((await post("plataforma/entidades", corpo)).json()).toEqual(criada.json());
  expect((await post("plataforma/entidades", { ...corpo, patrao: { ...patrao, nome: "Outro" } })).statusCode).toBe(409);
  const [recibo] = await banco.db.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
  expect(recibo?.result_json).toContain("link_id");
  expect(recibo?.result_json).not.toContain(codigo(link.caminho).split(".")[1]);
  expect(link.tipo).toBe("CONVITE");

  const antes = await detalhe(entidade.id);
  expect(antes.patroes).toMatchObject([{ nome: "Patrão Novo", email: "patrao@porteiraaberta.com.br", ativo: 1, tem_senha: false, link_ate: link.expira_em }]);
  expect(antes.historico.map(({ acao }) => acao).sort()).toEqual(["CRIAR_ENTIDADE", "GERAR_LINK_ACESSO", "INCLUIR_PATRAO"]);
  expect(antes.historico.every(({ por, origem }) => por === "Administração" && origem === "ADMINISTRACAO")).toBe(true);

  const consulta = await livre("acesso/consultar", { codigo: codigo(link.caminho) });
  expect(consulta.json()).toEqual({ tipo: "CONVITE", nome: "Patrão Novo", email: "patrao@porteiraaberta.com.br", entidade: "CTG Porteira Aberta", papel: "PATRAO", expira_em: link.expira_em });
  expect((await livre("acesso/usar", { client_mutation_id: v7(), codigo: codigo(link.caminho), senha: "curta" })).statusCode).toBe(422);
  expect((await livre("acesso/usar", { client_mutation_id: v7(), codigo: codigo(link.caminho), senha })).json()).toEqual({ email: "patrao@porteiraaberta.com.br", papel: "PATRAO" });
  const entrada = await livre("auth/login", { email: patrao.email, senha });
  expect(entrada.statusCode, entrada.body).toBe(200);
  const token: string = entrada.json().token;
  expect((await get("rodeios", token)).json()).toEqual({ rodeios: [] });
  const dia = (dias: number) => new Date(Date.now() + dias * 86_400_000).toISOString().slice(0, 10);
  const rodeio = await post("rodeios", { rodeio: { nome: "Primeiro Rodeio", slug: "primeiro-rodeio", local_parque: "Parque", cidade: "São Borja", uf: "RS", data_inicio: dia(40), data_fim: dia(41), aceitar_cartao_online: 0, cartao_cutoff_dias_antes: 5, pix_dividido: 0, pix_parcelas_max: 1, cartao_parcelas_max: 1, midia: { intervaloRotacaoSegundos: 10, broadcastDelayMs: 1500, mostrarPatrocinadoresOverlay: true } } }, token);
  expect(rodeio.statusCode, rodeio.body).toBe(201);
  expect(rodeio.json().rodeio).toMatchObject({ modelo_cobranca: "PACOTE_EVENTO", piso_minimo_centavos: 60000 });
  // O patrão não administra o sistema, e o CTG novo não enxerga o dos outros.
  expect((await get("plataforma/entidades", token)).statusCode).toBe(403);
  expect((await get(`rodeios/${rodeioId}/equipe`, token)).statusCode).toBe(404);
  const lista = entidadesPlataformaSchema.parse((await get("plataforma/entidades")).json()).entidades;
  expect(lista.find(({ id }) => id === entidade.id)).toMatchObject({ patrao_entrou: true, rodeios: 1, em_andamento: 0 });
  expect(lista.some(({ slug }) => slug === "plataforma")).toBe(false);
});

it("recusa cadastro repetido, reservado ou sem permissão, sem deixar nada pela metade", async () => {
  await criar();
  const total = await banco.db.select({ id: tenants.id }).from(tenants);
  const [doDemo] = await banco.db.select().from(usuarios).where(eq(usuarios.tenant_id, demo)).orderBy(asc(usuarios.created_at));
  for (const [entidade, pessoa, caminho] of [
    [nova({ cnpj: null }), patrao, "entidade.slug"], [nova({ slug: "outro-ctg" }), patrao, "entidade.cnpj"], [nova({ slug: "outro-ctg", cnpj: null }), patrao, "patrao.email"],
    [nova({ slug: "outro-ctg", cnpj: null }), { nome: "Alheio", email: doDemo?.email?.toUpperCase() }, "patrao.email"], [nova({ slug: "plataforma", cnpj: null }), patrao, "entidade.slug"], [nova({ slug: "outro-ctg", cnpj: "123" }), patrao, "entidade.cnpj"],
  ] as const) {
    const recusada = await post("plataforma/entidades", { entidade, patrao: pessoa });
    expect(recusada.statusCode, caminho).toBe(422);
    expect(caminhos(recusada)).toEqual([caminho]);
  }
  expect(await banco.db.select({ id: tenants.id }).from(tenants)).toHaveLength(total.length);
  for (const conta of await banco.db.select().from(usuarios).where(eq(usuarios.tenant_id, demo))) {
    const token = api.jwt.sign({ sub: conta.id, tenant_id: demo });
    expect((await get("plataforma/entidades", token)).statusCode, conta.role).toBe(403);
    expect((await post("plataforma/entidades", { entidade: nova({ slug: "intruso", cnpj: null }), patrao: { nome: "Intruso", email: "intruso@exemplo.com" } }, token)).statusCode, conta.role).toBe(403);
  }
  expect((await api.inject({ method: "GET", url: "/api/v1/plataforma/entidades" })).statusCode).toBe(401);
  // A administração não opera rodeio de ninguém.
  expect((await get("rodeios")).statusCode).toBe(403);
  expect((await get(`rodeios/${rodeioId}/equipe`)).statusCode).toBe(403);
  await banco.db.update(usuarios).set({ ativo: 0 }).where(eq(usuarios.id, adminId));
  expect((await get("plataforma/entidades")).statusCode).toBe(401);
});

it("pede motivo para mudar o acordo, segura o acordo e a suspensão durante o rodeio e registra tudo", async () => {
  const { entidade } = await criar(), rota = `plataforma/entidades/${entidade.id}`;
  const editar = (mudancas: object, extra: object = {}, versao_esperada = entidade.updated_at) => post(`${rota}/editar`, { entidade: { ...formulario(entidade), ...mudancas }, versao_esperada, ...extra });
  const cidade = await editar({ cidade: "Itaqui" });
  expect(cidade.statusCode, cidade.body).toBe(200);
  const versao: string = cidade.json().entidade.updated_at;
  expect((await editar({ cidade: "Uruguaiana" })).statusCode).toBe(409);
  expect(caminhos(await editar({ taxa_split_padrao_bps: 500 }, {}, versao))).toEqual(["motivo"]);
  const taxa = await editar({ cidade: "Itaqui", taxa_split_padrao_bps: 500 }, { motivo }, versao);
  expect(taxa.json().entidade).toMatchObject({ taxa_split_padrao_bps: 500, cidade: "Itaqui" });
  const [ultimo] = (await detalhe(entidade.id)).historico;
  expect(ultimo).toMatchObject({ acao: "EDITAR_ENTIDADE", titulo: "Cadastro do CTG alterado", motivo, mudancas: [{ campo: "taxa_split_padrao_bps", de: "350", para: "500" }] });

  // No CTG de demonstração, o rodeio começa e trava o acordo e a suspensão.
  await banco.db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, rodeioId));
  const ocupado = await detalhe(demo), base = { entidade: formulario(ocupado.entidade), versao_esperada: ocupado.entidade.updated_at };
  expect((await post(`plataforma/entidades/${demo}/editar`, { ...base, entidade: { ...base.entidade, piso_minimo_rodeio_centavos: 1 }, motivo })).json().erro).toContain("está acontecendo");
  expect((await post(`plataforma/entidades/${demo}/situacao`, { ativo: 0, versao_esperada: base.versao_esperada, motivo })).statusCode).toBe(409);
  expect((await post(`plataforma/entidades/${demo}/editar`, { ...base, entidade: { ...base.entidade, regiao_tradicionalista: "9ª RT" } })).statusCode).toBe(200);

  const suspender = await post(`${rota}/situacao`, { ativo: 0, versao_esperada: taxa.json().entidade.updated_at, motivo });
  expect(suspender.json().entidade.ativo).toBe(0);
  const [dono] = await banco.db.select().from(usuarios).where(eq(usuarios.tenant_id, entidade.id));
  if (!dono) throw new Error("Patrão ausente.");
  const token = api.jwt.sign({ sub: dono.id, tenant_id: entidade.id });
  expect((await get("rodeios", token)).statusCode).toBe(401);
  expect((await post(`${rota}/patroes/${dono.id}/link`)).statusCode).toBe(409);
  expect((await post(`${rota}/situacao`, { ativo: 0, versao_esperada: suspender.json().entidade.updated_at, motivo })).statusCode).toBe(409);
  expect((await post(`${rota}/situacao`, { ativo: 1, versao_esperada: suspender.json().entidade.updated_at, motivo })).json().entidade.ativo).toBe(1);
  expect((await get("rodeios", token)).statusCode).toBe(200);
  const [plataforma] = await banco.db.select().from(tenants).where(eq(tenants.slug, "plataforma"));
  expect((await get(`plataforma/entidades/${plataforma?.id}`)).statusCode).toBe(404);
  expect((await post(`plataforma/entidades/${plataforma?.id}/situacao`, { ativo: 0, versao_esperada: plataforma?.updated_at, motivo })).statusCode).toBe(404);
});

it("troca o patrão sem perder a conta de quem já é da equipe e sem deixar o CTG sem ninguém", async () => {
  const { entidade, link } = await criar(), rota = `plataforma/entidades/${entidade.id}`;
  const [primeiro] = (await detalhe(entidade.id)).patroes;
  if (!primeiro) throw new Error("Patrão ausente.");
  const editar = (mudancas: object, versao_esperada = primeiro.versao) => post(`${rota}/patroes/${primeiro.id}/editar`, { patrao: { nome: primeiro.nome, email: primeiro.email, ativo: 1, ...mudancas }, versao_esperada, motivo });
  expect((await editar({ ativo: 0 })).json().erro).toContain("único patrão");
  // Corrigir o e-mail derruba o convite que foi para o endereço errado.
  const corrigido = await editar({ email: "certo@porteiraaberta.com.br" });
  expect(corrigido.json().pessoa).toMatchObject({ email: "certo@porteiraaberta.com.br", link_ate: null });
  expect((await livre("acesso/consultar", { codigo: codigo(link.caminho) })).statusCode).toBe(410);
  const segundo = linkGeradoSchema.parse((await post(`${rota}/patroes/${primeiro.id}/link`)).json()).link, terceiro = linkGeradoSchema.parse((await post(`${rota}/patroes/${primeiro.id}/link`)).json()).link;
  expect((await livre("acesso/consultar", { codigo: codigo(segundo.caminho) })).json().erro).toContain("trocado por outro");
  expect((await livre("acesso/consultar", { codigo: codigo(terceiro.caminho) })).statusCode).toBe(200);

  const tesoureiro = v7();
  await banco.db.insert(usuarios).values({ id: tesoureiro, tenant_id: entidade.id, nome: "Tesoureira", email: "tesouraria@porteiraaberta.com.br", role: "TESOUREIRO", password_hash: "$2b$12$El4K70Wp1n8QldN4a8P5XerGl1cNQKV5I5hKdhJvOy8n0lbbIYE6a", created_at: new Date().toISOString() });
  const promovida = await post(`${rota}/patroes`, { patrao: { nome: "Tesoureira", email: "Tesouraria@porteiraaberta.com.br" }, motivo });
  expect(promovida.statusCode, promovida.body).toBe(201);
  expect(patraoIncluidoSchema.parse(promovida.json())).toMatchObject({ pessoa: { id: tesoureiro, tem_senha: true }, era_da_equipe: "TESOUREIRO", link: null });
  expect(caminhos(await post(`${rota}/patroes`, { patrao: { nome: "Tesoureira", email: "tesouraria@porteiraaberta.com.br" }, motivo }))).toEqual(["patrao.email"]);
  const nova = patraoIncluidoSchema.parse((await post(`${rota}/patroes`, { patrao: { nome: "Vice", email: "vice@porteiraaberta.com.br" }, motivo })).json());
  expect(nova).toMatchObject({ era_da_equipe: null, link: { tipo: "CONVITE" } });
  expect((await editar({ email: "certo@porteiraaberta.com.br", ativo: 0 }, corrigido.json().pessoa.versao)).json().pessoa.ativo).toBe(0);
  expect((await livre("acesso/consultar", { codigo: codigo(terceiro.caminho) })).statusCode).toBe(404);
  // Pessoa de outro CTG não é alcançada por este endereço.
  const [alheio] = await banco.db.select().from(usuarios).where(eq(usuarios.tenant_id, demo));
  expect((await post(`${rota}/patroes/${alheio?.id}/link`)).statusCode).toBe(404);
  const abertos = await banco.db.select().from(links_acesso).where(eq(links_acesso.usuario_id, primeiro.id));
  expect(abertos.every(({ cancelado_em }) => cancelado_em !== null)).toBe(true);
  expect(new Set((await banco.db.select().from(auditoria_entidades).where(ne(auditoria_entidades.tenant_id, entidade.id))).map(({ origem }) => origem))).toEqual(new Set(["COMANDO"]));
});
