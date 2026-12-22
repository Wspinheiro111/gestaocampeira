import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { and, asc, eq } from "drizzle-orm";
import { modalidadeRodeioSchema } from "@gestao-campeira/contracts";
import type { ModalidadeCadastro, ModalidadeRodeio } from "@gestao-campeira/contracts";
import { audit_logs, canchas, categorias, inscricoes, local_event_store, modalidades, mutation_receipts, openDatabase, pre_inscricoes_fila, rodeios, tenants, usuarios } from "@gestao-campeira/db";
import { MODELOS_MODALIDADE } from "@gestao-campeira/engines";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";

const tenantId = "018f7f11-0000-7000-8000-000000000001", rodeioId = "018f7f11-0000-7000-8000-000000000002", rascunhoId = "018f7f11-0000-7000-8000-000000000003";
const c1 = "018f7f11-0000-7000-8000-000000000004", duplaId = "018f7f11-0000-7000-8000-000000000014", vacaId = "018f7f11-0000-7000-8000-000000000017", catVaca = "018f7f11-0000-7000-8000-000000000019";
const syncToken = "credencial-de-sincronizacao-exclusiva-para-teste", hubDeviceId = v7(), outroTenant = v7(), outroRodeio = v7(), outroPatrao = v7();
const motivo = "Ajuste decidido em reunião da comissão";
type Api = Awaited<ReturnType<typeof criarApi>>;
type BancoTeste = Awaited<ReturnType<typeof openDatabase>>;
let modeloDeBanco: string, pasta: string, cloud: Api, nuvem: BancoTeste, hub: Api | undefined, local: BancoTeste | undefined, cloudUrl: string, hubUrl: string;
let patrao: string, diretor: string, secretaria: string, intruso: string;
const opcoes = { jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000" };

// Migrações e seed reais rodam uma vez; cada teste recebe a própria cópia dos bancos já fechados.
beforeAll(async () => {
  modeloDeBanco = await mkdtemp(join(tmpdir(), "camp-cadastro-modelo-"));
  const cwd = fileURLToPath(new URL("../../../packages/db/", import.meta.url));
  const rodar = (tarefa: string, arquivo: string) => execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], { cwd, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: pathToFileURL(join(modeloDeBanco, arquivo)).href } });
  rodar("migrate", "hub.db"); rodar("migrate", "cloud.db"); rodar("seed", "cloud.db");
}, 40_000);
afterAll(async () => { await rm(modeloDeBanco, { recursive: true, force: true }); });

beforeEach(async () => {
  pasta = await mkdtemp(join(tmpdir(), "camp-cadastro-"));
  for (const arquivo of await readdir(modeloDeBanco)) await copyFile(join(modeloDeBanco, arquivo), join(pasta, arquivo));
  cloudUrl = pathToFileURL(join(pasta, "cloud.db")).href; hubUrl = pathToFileURL(join(pasta, "hub.db")).href;
  nuvem = await openDatabase({ url: cloudUrl });
  const agora = new Date().toISOString();
  await nuvem.db.insert(tenants).values({ id: outroTenant, nome_entidade: "Outra entidade", slug: `outra-${outroTenant}`, cidade: "Teste", uf: "RS", created_at: agora, updated_at: agora });
  await nuvem.db.insert(usuarios).values({ id: outroPatrao, tenant_id: outroTenant, nome: "Outro patrão", role: "PATRAO", created_at: agora });
  await nuvem.db.insert(rodeios).values({ id: outroRodeio, tenant_id: outroTenant, nome: "Outro rodeio", slug: "outro-rodeio", local_parque: "Parque", cidade: "Teste", uf: "RS", data_inicio: "2027-01-20", data_fim: "2027-01-21", status: "INSCRICOES_ABERTAS", created_at: agora, updated_at: agora });
  cloud = await criarApi({ ...opcoes, databaseUrl: cloudUrl, hubSyncCredentials: [{ tenantId, token: syncToken }] });
  const contas = await nuvem.db.select().from(usuarios).where(eq(usuarios.tenant_id, tenantId));
  const assinar = (papel: string) => {
    const conta = contas.find((item) => item.role === papel);
    if (!conta) throw new Error(`Conta ausente: ${papel}`);
    return cloud.jwt.sign({ sub: conta.id, tenant_id: tenantId });
  };
  patrao = assinar("PATRAO"); diretor = assinar("DIRETOR_CAMPEIRO"); secretaria = assinar("SECRETARIA");
  intruso = cloud.jwt.sign({ sub: outroPatrao, tenant_id: outroTenant });
}, 40_000);

afterEach(async () => {
  local?.client.close(); nuvem?.client.close();
  await hub?.close(); await cloud?.close();
  hub = undefined; local = undefined;
  await rm(pasta, { recursive: true, force: true });
});

const cabecalho = (token: string) => ({ authorization: `Bearer ${token}` });
const post = (caminho: string, payload: object, token = patrao, api: Api = cloud) => api.inject({ method: "POST", url: `/api/v1/${caminho}`, headers: cabecalho(token), payload });
const ler = (caminho: string, token = patrao, api: Api = cloud) => api.inject({ method: "GET", url: `/api/v1/${caminho}`, headers: cabecalho(token) });
const listar = async (rodeio = rodeioId, token = patrao, api: Api = cloud) => {
  const resposta = await ler(`rodeios/${rodeio}/modalidades`, token, api);
  expect(resposta.statusCode, resposta.body).toBe(200);
  return z.strictObject({ modalidades: z.array(modalidadeRodeioSchema) }).parse(resposta.json()).modalidades;
};
const obter = async (id: string, rodeio = rodeioId) => {
  const modalidade = (await listar(rodeio)).find((item) => item.id === id);
  if (!modalidade) throw new Error(`Modalidade ausente: ${id}`);
  return modalidade;
};
/** O que a tela devolve ao salvar: o cadastro lido, sem os campos que só a API controla. */
const formulario = ({ id: _id, porteira_fechada_em: _porteira, updated_at: _versao, inscricoes: _inscricoes, prefilas_ativas: _filas, ...dados }: ModalidadeRodeio) => dados;
const editar = (atual: ModalidadeRodeio, mudancas: Partial<ModalidadeCadastro>, extra: object = {}, rodeio = rodeioId) =>
  post(`rodeios/${rodeio}/modalidades/${atual.id}/editar`, { client_mutation_id: v7(), versao_esperada: atual.updated_at, modalidade: { ...formulario(atual), ...mudancas }, ...extra });
const modelo = (codigo: string) => {
  const encontrado = MODELOS_MODALIDADE.find((item) => item.codigo === codigo);
  if (!encontrado) throw new Error(`Modelo ausente: ${codigo}`);
  return encontrado.modalidade;
};
const auditoria = (registro: string) => nuvem.db.select().from(audit_logs).where(eq(audit_logs.registro_id, registro)).orderBy(asc(audit_logs.created_at), asc(audit_logs.id));

it("cadastra, edita e desativa canchas com código único, autoria e repetição segura", async () => {
  const pedido = { client_mutation_id: v7(), nome: " Cancha do Mato ", codigo: " c2 " };
  const url = `rodeios/${rodeioId}/canchas`;
  expect((await cloud.inject({ method: "POST", url: `/api/v1/${url}`, payload: pedido })).statusCode).toBe(401);
  expect((await post(url, pedido, secretaria)).statusCode).toBe(403);
  expect((await post(url, pedido, intruso)).statusCode).toBe(404);
  const invalida = await post(url, { ...pedido, codigo: "C-2", extra: true });
  expect(invalida.statusCode).toBe(422);
  expect(invalida.json().campos).toEqual(expect.arrayContaining([{ caminho: "codigo", mensagem: "Use de 1 a 6 letras ou números, como C1 ou VP." }, { caminho: "", mensagem: "Valor ausente ou inválido." }]));
  expect(await nuvem.db.select().from(canchas).where(eq(canchas.rodeio_id, rodeioId))).toHaveLength(2);

  const criada = await post(url, pedido);
  expect(criada.statusCode, criada.body).toBe(201);
  expect(criada.headers["cache-control"]).toBe("no-store");
  const { cancha } = criada.json();
  expect(cancha).toMatchObject({ nome: "Cancha do Mato", codigo: "C2", ativa: 1 });
  expect((await post(url, pedido)).json()).toEqual({ cancha });
  expect((await post(url, { ...pedido, nome: "Outra" })).statusCode).toBe(409);
  expect((await post(url, pedido, diretor)).statusCode).toBe(409);
  expect((await post(url, { client_mutation_id: v7(), nome: "Repetida", codigo: "C2" })).json().erro).toBe("Já existe uma cancha com o código C2.");

  const alvo = `${url}/${cancha.id}/editar`;
  const esperada = { nome: cancha.nome, codigo: "C2", ativa: 1 };
  expect((await post(alvo, { client_mutation_id: v7(), nome: "Cancha 2", codigo: "C1", ativa: 1, esperada })).statusCode).toBe(409);
  expect((await post(`rodeios/${rascunhoId}/canchas/${cancha.id}/editar`, { client_mutation_id: v7(), nome: "Cancha 2", codigo: "C2", ativa: 1, esperada })).statusCode).toBe(404);
  const desativada = await post(alvo, { client_mutation_id: v7(), nome: "Cancha 2", codigo: "C2", ativa: 0, esperada }, diretor);
  expect(desativada.statusCode, desativada.body).toBe(200);
  expect((await post(alvo, { client_mutation_id: v7(), nome: "Cancha 3", codigo: "C2", ativa: 1, esperada })).json().erro).toMatch(/alterada por outra pessoa/);
  expect((await post(url, { client_mutation_id: v7(), nome: "Nova", codigo: "c2" })).json().erro).toMatch(/cancha desativada/);
  expect((await ler(url)).json().canchas.map(({ codigo }: { codigo: string }) => codigo)).not.toContain("C2");
  expect((await ler(`${url}?todas=1`)).json().canchas).toContainEqual({ id: cancha.id, nome: "Cancha 2", codigo: "C2", ativa: 0 });
  expect((await ler(`${url}?todas=1`, secretaria)).statusCode).toBe(403);

  const emUso = await post(`${url}/${c1}/editar`, { client_mutation_id: v7(), nome: "Cancha Principal", codigo: "C1", ativa: 0, esperada: { nome: "Cancha Principal", codigo: "C1", ativa: 1 } });
  expect(emUso.statusCode).toBe(409);
  expect(emUso.json().erro).toContain("Laço Dupla");
  expect((await auditoria(cancha.id)).map(({ acao, tenant_id, valor_anterior_json }) => [acao, tenant_id, valor_anterior_json === null])).toEqual([["CRIAR_CANCHA", tenantId, true], ["EDITAR_CANCHA", tenantId, false]]);
}, 40_000);

it("não deixa duas pessoas gravarem o mesmo código ao mesmo tempo nem devolve erro interno", async () => {
  const respostas = await Promise.all(["Norte", "Sul", "Leste"].map((nome) => post(`rodeios/${rodeioId}/canchas`, { client_mutation_id: v7(), nome, codigo: "C9" })));
  expect(respostas.map(({ statusCode }) => statusCode).filter((codigo) => codigo === 201)).toHaveLength(1);
  expect(respostas.every(({ statusCode }) => [201, 409, 503].includes(statusCode))).toBe(true);
  expect(await nuvem.db.select().from(canchas).where(and(eq(canchas.rodeio_id, rodeioId), eq(canchas.codigo, "C9")))).toHaveLength(1);
}, 40_000);

it("cria modalidades pelos modelos, com vínculos conferidos, versão e exclusão protegida", async () => {
  const url = `rodeios/${rascunhoId}/modalidades`;
  const modelos = await ler(`${url}/modelos`);
  expect(modelos.statusCode, modelos.body).toBe(200);
  expect(modelos.json()).toMatchObject({ fonte: { atualizado_em: "2026-04-12" }, modelos: { length: MODELOS_MODALIDADE.length } });
  expect((await ler(`${url}/modelos`, secretaria)).statusCode).toBe(403);
  expect((await ler(url, intruso)).statusCode).toBe(404);
  expect(await listar(rascunhoId)).toEqual([]);

  const guri = { ...modelo("LACO_GURI"), valor_online_centavos: 8000, valor_balcao_centavos: 9000 };
  const pedido = { client_mutation_id: v7(), modalidade: guri };
  expect((await post(url, pedido, secretaria)).statusCode).toBe(403);
  expect((await post(url, pedido, intruso)).statusCode).toBe(404);
  // Cancha de outro rodeio da mesma entidade não serve de padrão.
  const cruzada = await post(url, { client_mutation_id: v7(), modalidade: { ...guri, cancha_padrao_id: c1 } });
  expect(cruzada.statusCode).toBe(422);
  expect(cruzada.json().campos).toEqual([{ caminho: "modalidade.cancha_padrao_id", mensagem: "Escolha uma cancha ativa deste rodeio." }]);
  const incoerente = await post(url, { client_mutation_id: v7(), modalidade: { ...guri, regras: { ...guri.regras, desempate: "REDUCAO_RAIA", forcas: [{ nome: "A", min_armadas: 4, max_armadas: 9 }] } } });
  expect(incoerente.statusCode).toBe(422);
  expect(incoerente.json().campos.map(({ caminho }: { caminho: string }) => caminho)).toEqual(["modalidade.regras.desempate", "modalidade.regras.forcas.0.max_armadas"]);

  const criada = await post(url, pedido);
  expect(criada.statusCode, criada.body).toBe(201);
  const modalidade = modalidadeRodeioSchema.parse(criada.json().modalidade);
  expect(modalidade).toMatchObject({ nome: "Laço Guri", valor_online_centavos: 8000, inscricoes: 0, prefilas_ativas: 0, porteira_fechada_em: null, categorias: [{ nome: "Guri", genero: "M", idade_max: 14 }] });
  expect((await post(url, pedido)).json().modalidade).toEqual(modalidade);
  expect((await post(url, { client_mutation_id: v7(), modalidade: { ...guri, nome: "laço GURI" } })).json().erro).toBe("Já existe uma modalidade com este nome no rodeio.");
  expect(await listar(rascunhoId)).toEqual([modalidade]);
  const [linha] = await nuvem.db.select().from(modalidades).where(eq(modalidades.id, modalidade.id));
  expect(linha).toMatchObject({ modo_avaliacao: "ACUMULATIVO_FORCAS", tenant_id: tenantId, rodeio_id: rascunhoId });

  const [categoria] = modalidade.categorias;
  if (!categoria) throw new Error("Categoria ausente.");
  const trocada = await editar(modalidade, { nome: "Laço Guri Classe A", categorias: [{ ...categoria, idade_max: 13 }, { ...categoria, id: v7(), nome: "Intrusa" }] }, {}, rascunhoId);
  expect(trocada.json().campos).toEqual([{ caminho: "modalidade.categorias.1.id", mensagem: "Esta categoria não pertence à modalidade." }]);
  const { id: _id, ...semId } = categoria;
  const editada = await editar(modalidade, { nome: "Laço Guri Classe A", tamanho_equipe: 2, regras: { ...modalidade.regras, voltas_classificatorias: 2 }, categorias: [{ ...categoria, idade_max: 13 }, { ...semId, nome: "Guria", genero: "F" }] }, {}, rascunhoId);
  expect(editada.statusCode, editada.body).toBe(200);
  const nova = modalidadeRodeioSchema.parse(editada.json().modalidade);
  expect(nova.updated_at > modalidade.updated_at).toBe(true);
  expect(nova.categorias.map(({ id, nome, idade_max }) => [id === categoria.id, nome, idade_max])).toEqual([[true, "Guri", 13], [false, "Guria", 14]]);
  // Quem ficou com a tela antiga não sobrescreve a mudança.
  expect((await editar(modalidade, { nome: "Versão antiga" }, {}, rascunhoId)).statusCode).toBe(409);

  const excluir = (id: string, versao: string, rodeio = rascunhoId) => post(`rodeios/${rodeio}/modalidades/${id}/excluir`, { client_mutation_id: v7(), versao_esperada: versao, motivo });
  expect((await excluir(modalidade.id, modalidade.updated_at)).statusCode).toBe(409);
  expect((await excluir(modalidade.id, nova.updated_at)).json()).toEqual({ excluida: modalidade.id });
  expect(await listar(rascunhoId)).toEqual([]);
  expect(await nuvem.db.select().from(categorias).where(eq(categorias.modalidade_id, modalidade.id))).toEqual([]);
  const registros = await auditoria(modalidade.id);
  expect(registros.map(({ acao }) => acao)).toEqual(["CRIAR_MODALIDADE", "EDITAR_MODALIDADE", "EXCLUIR_MODALIDADE"]);
  expect(JSON.parse(registros[2]?.valor_anterior_json ?? "null")).toEqual(nova);

  const dupla = await obter(duplaId);
  const protegida = await excluir(dupla.id, dupla.updated_at, rodeioId);
  expect(protegida.statusCode).toBe(409);
  expect(protegida.json().erro).toMatch(/não pode ser excluída/);
  expect((await obter(duplaId)).inscricoes).toBe(20);
}, 40_000);

it("protege quem já se inscreveu quando a modalidade muda", async () => {
  const dupla = await obter(duplaId);
  expect(dupla).toMatchObject({ inscricoes: 20, prefilas_ativas: 1 });
  expect((await editar(dupla, { tamanho_equipe: 3, regras: { ...dupla.regras, forcas: [{ nome: "A", min_armadas: 10, max_armadas: 12 }] } }, { motivo })).json().erro).toMatch(/tamanho da equipe/);
  const semMotivo = await editar(dupla, { valor_balcao_centavos: 27000 });
  expect(semMotivo.statusCode).toBe(422);
  expect(semMotivo.json().campos).toEqual([{ caminho: "motivo", mensagem: "Já há inscritos: informe o motivo para mudar regras ou valores." }]);
  expect((await editar(dupla, { categorias: [{ nome: "Rapaz", idade_min: null, idade_max: 17, genero: "M", exige_responsavel_menor: 1, distancia_raia_metros: null, valor_override_centavos: null }] }, { motivo })).json().erro).toMatch(/inscrições sem categoria/);
  const reordenada = await editar(dupla, { ordem_exibicao: 9 });
  expect(reordenada.statusCode, reordenada.body).toBe(200);
  const comMotivo = await editar(modalidadeRodeioSchema.parse(reordenada.json().modalidade), { valor_balcao_centavos: 27000 }, { motivo });
  expect(comMotivo.statusCode, comMotivo.body).toBe(200);
  expect((await auditoria(duplaId)).at(-1)).toMatchObject({ acao: "EDITAR_MODALIDADE", motivo });
  // O preço novo vale para quem entrar depois; o que já foi cobrado não muda.
  const devidos = await nuvem.db.selectDistinct({ valor: inscricoes.valor_devido_centavos }).from(inscricoes).where(eq(inscricoes.modalidade_id, duplaId));
  expect(devidos).toEqual([{ valor: 24000 }]);

  const vaca = await obter(vacaId);
  const [categoria] = vaca.categorias;
  if (!categoria) throw new Error("Categoria ausente.");
  expect((await editar(vaca, { categorias: [] }, { motivo })).json().erro).toMatch(/não pode ser removida/);
  for (const aperto of [{ idade_max: 10 }, { idade_min: 5 }, { genero: "M" as const }]) {
    expect((await editar(vaca, { categorias: [{ ...categoria, ...aperto }] }, { motivo })).json().erro, JSON.stringify(aperto)).toMatch(/só podem ficar mais abertos/);
  }
  const aberta = await editar(vaca, { categorias: [{ ...categoria, nome: "Até 13 anos", idade_max: 13, distancia_raia_metros: 2 }] });
  expect(aberta.statusCode, aberta.body).toBe(200);
  expect(aberta.json().modalidade.categorias).toEqual([{ ...categoria, nome: "Até 13 anos", idade_max: 13, distancia_raia_metros: 2 }]);
  expect((await nuvem.db.select().from(inscricoes).where(eq(inscricoes.categoria_id, catVaca))).length).toBe(6);
}, 40_000);

it("leva o cadastro ao Hub, bloqueia a nuvem após o início e espelha a porteira", async () => {
  for (const { modalidade } of MODELOS_MODALIDADE.filter(({ codigo }) => codigo !== "LACO_DUPLA" && codigo !== "LACO_QUARTETO")) {
    const resposta = await post(`rodeios/${rodeioId}/modalidades`, { client_mutation_id: v7(), modalidade: { ...modalidade, cancha_padrao_id: c1 } });
    expect(resposta.statusCode, `${modalidade.nome}: ${resposta.body}`).toBe(201);
  }
  const guri = (await listar()).find(({ nome }) => nome === "Laço Guri");
  if (!guri?.categorias[0]) throw new Error("Modalidade criada pelo modelo não encontrada.");
  const [{ inicio } = { inicio: "" }] = await nuvem.db.select({ inicio: rodeios.data_inicio }).from(rodeios).where(eq(rodeios.id, rodeioId));
  const prefila = (idade: number, mudancas: object = {}) => cloud.inject({ method: "POST", url: "/api/v1/publico/rodeios/38-rodeio-santo-angelo/pre-fila", payload: {
    client_mutation_id: v7(), modalidade_id: guri.id, categoria_id: guri.categorias[0]?.id, termo_aceite_versao: "1",
    membros: [{ nome: "Laçador de teste", cpf: "52998224725", genero: "M", data_nascimento: `${Number(inicio.slice(0, 4)) - idade}-01-01`,
      consentimento: { responsavel_legal_nome: "Responsável de teste", responsavel_legal_cpf: "11144477735", consentimento_lgpd_em: new Date().toISOString(), consentimento_lgpd_versao: "1" }, ...mudancas }],
  } });
  // A categoria do modelo decide quem entra: guri de 13 sim, de 15 não, guria não.
  expect((await prefila(15)).statusCode).toBe(422);
  expect((await prefila(13, { genero: "F" })).statusCode).toBe(422);
  const aceita = await prefila(13);
  expect(aceita.statusCode, aceita.body).toBe(201);

  const porteira = (acao: "FECHAR" | "REABRIR", id = guri.id, token = patrao, api: Api = cloud) => post(`modalidades/${id}/porteira`, { client_mutation_id: v7(), device_id: "painel", acao, motivo }, token, api);
  expect((await porteira("FECHAR", guri.id, secretaria)).statusCode).toBe(403);
  expect((await porteira("FECHAR", guri.id, intruso)).statusCode).toBe(404);
  expect((await porteira("REABRIR")).statusCode).toBe(409);
  expect((await porteira("FECHAR")).statusCode).toBe(200);
  expect((await prefila(13)).json().erro).toBe("A porteira desta modalidade está fechada.");
  expect((await porteira("REABRIR")).json()).toMatchObject({ porteira_fechada_em: null });
  expect((await auditoria(guri.id)).map(({ acao }) => acao)).toEqual(["CRIAR_MODALIDADE", "FECHAR_PORTEIRA", "REABRIR_PORTEIRA"]);

  const inicioOperacao = await post(`rodeios/${rodeioId}/iniciar-operacao`, { client_mutation_id: v7() });
  expect(inicioOperacao.statusCode, inicioOperacao.body).toBe(200);
  const tardia = await post(`rodeios/${rodeioId}/canchas`, { client_mutation_id: v7(), nome: "Tarde demais", codigo: "C7" });
  expect(tardia.statusCode).toBe(409);
  expect(tardia.json().erro).toMatch(/já começou/);
  expect((await editar(await obter(guri.id), { ordem_exibicao: 1 })).statusCode).toBe(409);
  expect((await porteira("FECHAR")).json().erro).toMatch(/pelo Hub/);

  const endereco = await cloud.listen({ host: "127.0.0.1", port: 0 });
  hub = await criarApi({ ...opcoes, databaseUrl: hubUrl, servico: "HUB", cloudApiUrl: endereco, hubSyncToken: syncToken, hubDeviceId, portalUrl: "https://rodeio.example" });
  const bootstrap = await hub.inject({ method: "POST", url: `/api/v1/sync/bootstrap/${rodeioId}`, headers: cabecalho(syncToken), payload: { client_mutation_id: v7() } });
  expect(bootstrap.statusCode, bootstrap.body).toBe(200);
  local = await openDatabase({ url: hubUrl });
  const contas = await local.db.select().from(usuarios).where(eq(usuarios.tenant_id, tenantId));
  const noHub = (papel: string) => hub?.jwt.sign({ sub: contas.find(({ role }) => role === papel)?.id, tenant_id: tenantId, rodeio_id: rodeioId }) ?? "";
  expect(await listar(rodeioId, noHub("SECRETARIA"), hub)).toEqual(await listar());

  expect((await post(`rodeios/${rodeioId}/canchas`, { client_mutation_id: v7(), nome: "No Hub", codigo: "C7" }, noHub("DIRETOR_CAMPEIRO"), hub)).statusCode).toBe(404);
  expect((await porteira("FECHAR", duplaId, noHub("JUIZ"), hub)).statusCode).toBe(403);
  const pedido = { client_mutation_id: v7(), device_id: "painel", acao: "FECHAR", motivo };
  const fechar = () => post(`modalidades/${duplaId}/porteira`, pedido, noHub("DIRETOR_CAMPEIRO"), hub);
  const fechada = await fechar();
  expect(fechada.statusCode, fechada.body).toBe(200);
  expect((await fechar()).json()).toEqual(fechada.json());
  const [item, ...resto] = await local.db.select().from(local_event_store);
  if (!item) throw new Error("O Hub não registrou o evento da porteira.");
  expect(resto).toEqual([]);
  const evento = { seq: item.seq, client_mutation_id: item.client_mutation_id, device_id: item.device_id, tenant_id: item.tenant_id, rodeio_id: item.rodeio_id, actor_user_id: item.actor_user_id, event_type: item.event_type, occurred_at: item.occurred_at,
    payload: z.record(z.string(), z.unknown()).parse(JSON.parse(item.payload_json)) };
  const enviar = (dados: object) => cloud.inject({ method: "POST", url: "/api/v1/sync/events", headers: { ...cabecalho(syncToken), "x-hub-device-id": hubDeviceId }, payload: [dados] });
  expect((await enviar({ ...evento, payload: { ...evento.payload, porteira_fechada_em: null } })).statusCode).toBe(409);
  expect((await enviar({ ...evento, actor_user_id: contas.find(({ role }) => role === "JUIZ")?.id })).statusCode).toBe(409);
  expect((await obter(duplaId)).porteira_fechada_em).toBeNull();
  for (let i = 0; i < 2; i++) expect((await enviar(evento)).statusCode).toBe(200);
  expect(await listar(rodeioId, noHub("SECRETARIA"), hub)).toEqual(await listar());
  expect((await obter(duplaId)).porteira_fechada_em).toBe(item.occurred_at);
  expect(await nuvem.db.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, item.client_mutation_id))).toHaveLength(1);
  expect(await nuvem.db.select().from(pre_inscricoes_fila).where(eq(pre_inscricoes_fila.modalidade_id, guri.id))).toHaveLength(1);
}, 60_000);
