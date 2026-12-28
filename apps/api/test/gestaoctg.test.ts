import { and, asc, eq, inArray } from "drizzle-orm";
import { ctgsEncontradosSchema, entidadeDetalheSchema, minhaEntidadeSchema } from "@gestao-campeira/contracts";
import { auditoria_entidades, competidores, inscricao_membros, lacadores_entidade, ligacoes_gestaoctg, mutation_receipts, openDatabase, rodeios, tenants, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { lerGestaoCtg } from "../src/adapters/ambiente.js";
import { criarGestaoCtg, gestaoctgConfigSchema } from "../src/adapters/gestaoctg.js";
import { criarApi } from "../src/app.js";
import { precisaBuscar } from "../src/gestaoctg/lacadores.js";
import { apagarSemAutorizacao, lerLigacao } from "../src/gestaoctg/ligacao.js";
import { liberarAdministrador } from "../src/plataforma/administrador.js";
import { prepararBancos } from "./apoio-bancos.js";
import { SEGREDO_CTG, subirGestaoCtg } from "./apoio-gestaoctg.js";
import type { GestaoCtgLocal } from "./apoio-gestaoctg.js";
import { INDIVIDUAL, iniciarOperacao, RODEIO, TENANT } from "./apoio-operacao.js";
import type { Banco, Operacao } from "./apoio-operacao.js";

const ROTA_CTGS = "/api/integracoes/campeira/ctgs", CNPJ = "11222333000181";
const PORTEIRA = { id: 41, nome: "  CTG  Porteira do Pago ", cnpj: "11.222.333/0001-81", cidade: "Vacaria", uf: "rs", autorizado: true, patroes: [{ nome: "Seu Antenor", email: "Antenor@Porteira.com.br" }] };
const SEM_CNPJ = { id: 42, nome: "CTG Sem CNPJ", cnpj: null, cidade: null, uf: null, autorizado: true, patroes: [{ nome: "Dona Iara", email: "iara@semcnpj.com.br" }] };
const ANA = { cpf: "52998224725", nome: "Ana Laçadora", data_nascimento: "1990-05-10", genero: "F" as const }, BENTO = { cpf: "11144477735", nome: "Bento Vaqueano", data_nascimento: "1988-08-20", genero: null };
const deLa = [{ id: 1, ...ANA, cpf: "529.982.247-25" }, { id: 2, ...BENTO }, { id: 3, nome: "Sem CPF", cpf: null, data_nascimento: null, genero: null }];
/** Nascimento de um jeito no cadastro de laçador e de outro no de sócio: o GestãoCTG só conta. */
const DIVERGENTE = { id: 4, nome: "Dirceu das Duas Datas", cpf: "39053344705", data_nascimento: "1990-01-15", genero: null };
const segredo = "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin = "http://localhost:3000", motivo = "O CTG já usa o GestãoCTG";

let ctg: GestaoCtgLocal;
beforeAll(async () => { ctg = await subirGestaoCtg(); });
afterAll(() => ctg.fechar());
beforeEach(() => { Object.assign(ctg.estado, { ctgs: [PORTEIRA, SEM_CNPJ], lacadores: new Map([["41", deLa]]), senhas: [SEGREDO_CTG], pedidos: [], responder: null, esperar: null }); });

describe("consulta ao outro sistema", () => {
  it("só liga com endereço e senha juntos, e nunca por HTTP fora desta máquina", () => {
    expect(lerGestaoCtg({})).toBeUndefined();
    expect(lerGestaoCtg({ GESTAOCTG_URL: " https://ctg.example ", GESTAOCTG_SECRET: SEGREDO_CTG })).toEqual({ url: "https://ctg.example", segredo: SEGREDO_CTG });
    for (const metade of [{ GESTAOCTG_URL: "https://ctg.example" }, { GESTAOCTG_SECRET: SEGREDO_CTG }]) expect(() => lerGestaoCtg(metade)).toThrow("GESTAOCTG_URL e GESTAOCTG_SECRET");
    for (const url of ["http://ctg.example", "https://ctg.example/", "https://ctg.example/api", "https://a:b@ctg.example", "ctg.example", "ftp://localhost"]) expect(gestaoctgConfigSchema.safeParse({ url, segredo: SEGREDO_CTG }).success, url).toBe(false);
    expect(gestaoctgConfigSchema.safeParse({ url: "https://ctg.example", segredo: "curta" }).success).toBe(false);
    // Comprida, mas adivinhável: a mesma regra do outro lado, com 10 caracteres diferentes no mínimo.
    expect(["a".repeat(64), "abcabcabc".repeat(8), "0123456789abcdef".repeat(2)].map((senha) => gestaoctgConfigSchema.safeParse({ url: "https://ctg.example", segredo: senha }).success)).toEqual([false, false, true]);
  });

  it("arruma o que foi digitado lá e deixa em branco o que não serve", async () => {
    const adaptador = criarGestaoCtg(ctg.config);
    expect(await adaptador.procurar({ cnpj: CNPJ })).toEqual([{ id: "41", nome: "CTG Porteira do Pago", cnpj: CNPJ, cidade: "Vacaria", uf: "RS", autorizado: true, patroes: [{ nome: "Seu Antenor", email: "antenor@porteira.com.br" }] }]);
    ctg.estado.ctgs = [{ id: "x-1", nome: "CTG Bagunçado", cnpj: "11.111.111/1111-11", cidade: "  ", uf: "Rio Grande", autorizado: true, patroes: [{ nome: "Patrão", email: "sem arroba" }] }];
    expect(await adaptador.procurar({ id: "x-1" })).toEqual([{ id: "x-1", nome: "CTG Bagunçado", cnpj: null, cidade: null, uf: null, autorizado: true, patroes: [{ nome: "Patrão", email: null }] }]);
    ctg.estado.lacadores.set("41", [...deLa, { id: 4, nome: "Ana Repetida", cpf: ANA.cpf, data_nascimento: null, genero: null }, { id: 5, nome: "CPF Errado", cpf: "11111111111", data_nascimento: null, genero: null }, { id: 6, nome: "Gênero Errado", cpf: "39053344705", data_nascimento: "1990-12-31", genero: "X" }]);
    ctg.estado.ctgs = [PORTEIRA];
    expect(await adaptador.lacadores("41")).toEqual({ lacadores: [BENTO, { cpf: "39053344705", nome: "Gênero Errado", data_nascimento: "1990-12-31", genero: null }], sem_cpf: 2, sem_maioridade: 1 });
    expect(ctg.estado.pedidos.filter(({ caminho }) => caminho !== ROTA_CTGS).map(({ corpo }) => corpo)).toEqual([null, "2", "4"].map((depois) => ({ ctg_id: "41", depois })));
  });

  it("confere os 18 anos também deste lado: quem vier sem data válida ou menor não entra, só é contado", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-28T02:30:00.000Z") }); // Ainda 27 de dezembro em Brasília.
    try {
      const pessoa = (id: number, cpf: string, data_nascimento: unknown) => ({ id, nome: `Pessoa ${id}`, cpf, data_nascimento, genero: null });
      ctg.estado.lacadores.set("41", [
        pessoa(1, "52998224725", "2008-12-27"), pessoa(2, "11144477735", "2008-12-28"), pessoa(3, "39053344705", "2016-03-01"), pessoa(4, "12345678909", null),
        pessoa(5, "98765432100", "31/12/1990"), pessoa(6, "15350946056", "2030-01-01"), pessoa(7, "86288366757", ""), pessoa(8, "71428793860", 1990),
      ]);
      expect(await criarGestaoCtg(ctg.config).lacadores("41")).toEqual({ lacadores: [{ cpf: "52998224725", nome: "Pessoa 1", data_nascimento: "2008-12-27", genero: null }], sem_cpf: 0, sem_maioridade: 7 });
      // O mesmo CPF com duas datas não confirma nada, em qualquer ordem e mesmo em páginas diferentes.
      for (const datas of [["1990-01-01", "2012-01-01"], ["2012-01-01", "1990-01-01"], ["1990-01-01", "1991-01-01"], ["1990-01-01", null]]) {
        ctg.estado.lacadores.set("41", [pessoa(1, ANA.cpf, datas[0]), { id: 2, ...BENTO }, pessoa(3, ANA.cpf, datas[1])]);
        expect(await criarGestaoCtg(ctg.config).lacadores("41"), String(datas)).toEqual({ lacadores: [BENTO], sem_cpf: 0, sem_maioridade: 1 });
      }
      ctg.estado.lacadores.set("41", [pessoa(1, ANA.cpf, ANA.data_nascimento), pessoa(2, ANA.cpf, ANA.data_nascimento)]);
      expect(await criarGestaoCtg(ctg.config).lacadores("41")).toMatchObject({ lacadores: [{ nome: "Pessoa 1" }], sem_maioridade: 0 });
    } finally { vi.useRealTimers(); }
  });

  it("sem a autorização do patrão, acha o CTG, não usa patrão nenhum e sabe que a recusa é por isso", async () => {
    ctg.estado.ctgs = [{ ...PORTEIRA, autorizado: false }];
    const adaptador = criarGestaoCtg(ctg.config);
    expect(await adaptador.procurar({ email: "antenor@porteira.com.br" })).toMatchObject([{ id: "41", autorizado: false, patroes: [] }]);
    // Mesmo que venha patrão junto com autorizado: false, ele não é usado.
    ctg.estado.responder = () => ({ status: 200, corpo: JSON.stringify({ ctgs: [{ ...PORTEIRA, autorizado: false }] }) });
    expect(await adaptador.procurar({ id: "41" })).toMatchObject([{ autorizado: false, patroes: [] }]);
    // Versão de lá que ainda não diz se está autorizado não é tomada como autorizada.
    ctg.estado.responder = () => ({ status: 200, corpo: JSON.stringify({ ctgs: [{ ...PORTEIRA, autorizado: undefined }] }) });
    await expect(adaptador.procurar({ id: "41" })).rejects.toThrow("não entende");
    ctg.estado.responder = null;
    await expect(adaptador.lacadores("41")).rejects.toMatchObject({ semAutorizacao: true, message: "O patrão do CTG ainda não autorizou o Gestão Campeira no GestãoCTG." });
    ctg.estado.responder = () => ({ status: 401 });
    await expect(adaptador.lacadores("41")).rejects.toMatchObject({ semAutorizacao: false });
  });

  it("segue até a última página, também quando vem página vazia, e soma quem ficou para preencher à mão", async () => {
    const paginas = [{ lacadores: [], proximo: "500", omitidos_sem_maioridade: 3 }, { lacadores: [{ id: 1, ...ANA }], proximo: "900", omitidos_sem_maioridade: 1 }, { lacadores: [], proximo: "1400", omitidos_sem_maioridade: 0 }, { lacadores: [{ id: 2, ...BENTO }], proximo: null, omitidos_sem_maioridade: 2 }];
    let vez = 0; ctg.estado.responder = () => ({ status: 200, corpo: JSON.stringify(paginas[vez++]) });
    expect(await criarGestaoCtg(ctg.config).lacadores("41")).toEqual({ lacadores: [ANA, BENTO], sem_cpf: 0, sem_maioridade: 6 });
    expect(ctg.estado.pedidos.map(({ corpo }) => corpo)).toEqual([null, "500", "900", "1400"].map((depois) => ({ ctg_id: "41", depois })));
    // Mais de dez mil cadastros não param no meio.
    vez = 0; ctg.estado.responder = () => ({ status: 200, corpo: JSON.stringify({ lacadores: [], proximo: ++vez < 60 ? String(vez) : null, omitidos_sem_maioridade: 1 }) });
    expect(await criarGestaoCtg(ctg.config).lacadores("41")).toMatchObject({ sem_maioridade: 60 });
  });

  it("com a senha recusada, para de perguntar: um minuto na recusa e, no bloqueio, o tempo que o GestãoCTG pedir", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-25T12:00:00.000Z") });
    try {
      for (const [status, pedida, texto, segundos] of [
        [401, undefined, "recusou a consulta", 60], [401, "5", "recusou a consulta", 60],
        [429, "754", "Espere 13 minutos", 754], [429, "30", "Espere um minuto", 30], [429, new Date(Date.parse("2026-12-25T18:00:00.000Z")).toUTCString(), "Espere 60 minutos", 3_600], [429, "86400", "Espere 60 minutos", 3_600],
        // Sem dizer quanto, ou dizendo o que não se entende, valem os 15 minutos da regra de lá.
        [429, undefined, "Espere 15 minutos", 900], [429, "0", "Espere 15 minutos", 900], [429, "logo mais", "Espere 15 minutos", 900],
      ] as const) {
        const adaptador = criarGestaoCtg(ctg.config); ctg.estado.pedidos = []; ctg.estado.responder = () => ({ status, ...(pedida && { cabecalhos: { "retry-after": pedida } }) });
        for (let vez = 0; vez < 30; vez++) await expect(vez % 2 ? adaptador.lacadores("41") : adaptador.procurar({ id: "41" })).rejects.toThrow(texto);
        expect(ctg.estado.pedidos).toHaveLength(1);
        ctg.estado.responder = null; vi.setSystemTime(Date.now() + segundos * 1000 - 1);
        // O recado diz quanto ainda falta, não quanto faltava no começo.
        await expect(adaptador.procurar({ id: "41" })).rejects.toThrow(status === 401 ? texto : "Espere um minuto");
        vi.setSystemTime(Date.now() + 1);
        expect(await adaptador.procurar({ id: "41" })).toHaveLength(1);
        expect(ctg.estado.pedidos).toHaveLength(2);
      }
    } finally { vi.useRealTimers(); }
  });

  it("explica a falha sem repassar endereço nem resposta do outro sistema", async () => {
    const semFim = JSON.stringify({ lacadores: [], proximo: "igual", omitidos_sem_maioridade: 0 });
    for (const [resposta, esperado] of [
      ["DERRUBA", "Não foi possível falar com o GestãoCTG"], [{ status: 302, cabecalhos: { location: "/outro" } }, "Não foi possível falar com o GestãoCTG"], [{ status: 200, corpo: "<html>" }, "Não foi possível falar com o GestãoCTG"],
      [{ status: 400, corpo: "segredo interno" }, "formato do pedido"], [{ status: 401, corpo: "segredo interno" }, "a senha da ligação está errada ou ainda não foi configurada lá"], [{ status: 403, corpo: "segredo interno" }, "ainda não autorizou"], [{ status: 429, corpo: "segredo interno" }, "Espere 15 minutos"], [{ status: 404 }, "não está na versão"], [{ status: 410 }, "não está mais ativo"], [{ status: 500, corpo: "segredo interno" }, "HTTP 500"], [{ status: 200, corpo: "{}" }, "não entende"], [{ status: 200, corpo: semFim }, "não terminou de chegar"],
    ] as const) {
      ctg.estado.responder = () => resposta;
      const erro: unknown = await criarGestaoCtg(ctg.config).lacadores("41").catch((falha: unknown) => falha);
      expect(String(erro), JSON.stringify(resposta)).toContain(esperado);
      expect(String(erro)).not.toMatch(/segredo interno|127\.0\.0\.1/);
    }
    ctg.estado.responder = null;
    await expect(criarGestaoCtg({ ...ctg.config, segredo: "outra-senha-que-tambem-tem-mais-de-32-letras" }).procurar({ id: "41" })).rejects.toThrow("a senha da ligação está errada");
  });

  it("busca já o que foi pedido, renova uma vez por dia e insiste de hora em hora quando falha", () => {
    const agora = Date.parse("2026-12-25T12:00:00.000Z"), ha = (horas: number) => new Date(agora - horas * 3_600_000).toISOString();
    const linha = (lacadores_pedido_em: string | null, lacadores_tentado_em: string | null, lacadores_em: string | null, lacadores_recusado_em: string | null = null) => precisaBuscar({ lacadores_pedido_em, lacadores_tentado_em, lacadores_em, lacadores_recusado_em }, agora);
    expect([linha(ha(0), null, null), linha(ha(1), ha(2), ha(2)), linha(ha(30), ha(24), ha(24)), linha(ha(30), ha(1), ha(26))]).toEqual([true, true, true, true]);
    expect([linha(ha(5), ha(5), ha(5)), linha(ha(30), ha(23), ha(23)), linha(ha(30), ha(0.5), ha(26))]).toEqual([false, false, false]);
    // Sem a autorização do lado de lá, o tempo não faz perguntar de novo: só o patrão, com um pedido novo.
    expect([linha(ha(900), ha(900), null, ha(900)), linha(ha(1), ha(900), null, ha(900))]).toEqual([false, true]);
  });
});

describe("na nuvem", () => {
  type Api = Awaited<ReturnType<typeof criarApi>>;
  let modelo: Awaited<ReturnType<typeof prepararBancos>>, copia: Awaited<ReturnType<typeof modelo.copiar>>, api: Api, semLigacao: Api, banco: Banco, admin: string, patraoDemo: string;
  beforeAll(async () => { modelo = await prepararBancos("camp-gestaoctg", { "cloud.db": "demonstracao" }); }, 40_000);
  afterAll(() => modelo.apagar());
  beforeEach(async () => {
    copia = await modelo.copiar();
    const databaseUrl = copia.url("cloud.db");
    banco = await openDatabase({ url: databaseUrl });
    api = await criarApi({ jwtSecret: segredo, webOrigin, databaseUrl, gestaoctg: ctg.config });
    semLigacao = await criarApi({ jwtSecret: segredo, webOrigin, databaseUrl });
    await liberarAdministrador(banco.db, { nome: "Administração", email: "admin@exemplo.com.br", segredo, webOrigin });
    const contas = await banco.db.select().from(usuarios).where(inArray(usuarios.role, ["SUPER_ADMIN", "PATRAO"]));
    const token = (papel: string) => { const conta = contas.find(({ role }) => role === papel); if (!conta) throw new Error(`Conta ausente: ${papel}`); return api.jwt.sign({ sub: conta.id, tenant_id: conta.tenant_id }); };
    admin = token("SUPER_ADMIN"); patraoDemo = token("PATRAO");
  }, 40_000);
  afterEach(async () => { banco.client.close(); await Promise.all([api.close(), semLigacao.close()]); await copia.apagar(); });

  const post = (caminho: string, corpo: object, token = admin, em = api) => em.inject({ method: "POST", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${token}` }, payload: corpo });
  const mutar = (caminho: string, corpo: object = {}, token = admin, em = api) => post(caminho, { client_mutation_id: v7(), ...corpo }, token, em);
  const get = (caminho: string, token = admin, em = api) => em.inject({ method: "GET", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${token}` } });
  const nova = (mudancas: object = {}) => ({ nome_entidade: "CTG Porteira do Pago", slug: "porteira-do-pago", cnpj: CNPJ, regiao_tradicionalista: null, cidade: "Vacaria", uf: "RS", modelo_cobranca_padrao: "PACOTE_EVENTO", piso_minimo_rodeio_centavos: 60000, taxa_split_padrao_bps: 350, repassar_taxa_competidor: 0, ...mudancas });
  const patrao = { nome: "Seu Antenor", email: "antenor@porteira.com.br" };
  const detalhe = async (id: string) => entidadeDetalheSchema.parse((await get(`plataforma/entidades/${id}`)).json());
  const meuCtg = async (em = api) => minhaEntidadeSchema.parse((await get("entidade", patraoDemo, em)).json()).gestaoctg;
  const copiados = () => banco.db.select().from(lacadores_entidade).orderBy(asc(lacadores_entidade.nome));
  const ligarDemo = async () => { const resposta = await mutar(`plataforma/entidades/${TENANT}/gestaoctg/ligar`, { gestaoctg_id: "41", motivo }); expect(resposta.statusCode, resposta.body).toBe(200); };
  const trazer = async () => { const resposta = await mutar("entidade/lacadores/trazer", {}, patraoDemo); expect(resposta.statusCode, resposta.body).toBe(200); return resposta; };
  const terminar = () => vi.waitFor(async () => { const { ligacao } = await meuCtg(); expect(ligacao?.lacadores).toMatchObject({ buscando: false }); return ligacao?.lacadores; }, { timeout: 5_000, interval: 20 });

  it("procura o CTG pelo CNPJ ou pelo e-mail do patrão, só para a administração", async () => {
    const achado = await post("plataforma/gestaoctg/busca", { cnpj: "11.222.333/0001-81" });
    expect(achado.headers["cache-control"]).toBe("no-store");
    expect(ctgsEncontradosSchema.parse(achado.json()).ctgs).toEqual([{ id: "41", nome: "CTG Porteira do Pago", cnpj: CNPJ, cidade: "Vacaria", uf: "RS", autorizado: true, patroes: [{ nome: "Seu Antenor", email: "antenor@porteira.com.br" }], ligado_a: null }]);
    expect((await post("plataforma/gestaoctg/busca", { email: " IARA@semcnpj.com.br " })).json().ctgs).toMatchObject([{ id: "42", cnpj: null, ligado_a: null }]);
    expect((await post("plataforma/gestaoctg/busca", { email: "ninguem@exemplo.com.br" })).json()).toEqual({ ctgs: [] });
    for (const errado of [{}, { cnpj: "123" }, { email: "sem arroba" }, { id: "41" }, { cnpj: CNPJ, email: "iara@semcnpj.com.br" }]) expect((await post("plataforma/gestaoctg/busca", errado)).statusCode, JSON.stringify(errado)).toBe(422);
    expect((await post("plataforma/gestaoctg/busca", { cnpj: CNPJ }, patraoDemo)).statusCode).toBe(403);
    ctg.estado.responder = () => "DERRUBA";
    const falha = await post("plataforma/gestaoctg/busca", { cnpj: CNPJ });
    expect([falha.statusCode, falha.json().erro]).toEqual([424, "Não foi possível falar com o GestãoCTG. Tente de novo em alguns minutos."]);
    expect((await post("plataforma/gestaoctg/busca", { cnpj: CNPJ }, admin, semLigacao)).statusCode).toBe(409);
    expect([(await get("plataforma/entidades")).json().gestaoctg, (await get("plataforma/entidades", admin, semLigacao)).json().gestaoctg]).toEqual([true, false]);
  });

  it("cadastra o CTG já ligado, repete o pedido sem depender do outro sistema e não deixa nada pela metade", async () => {
    const corpo = { client_mutation_id: v7(), entidade: nova(), patrao, gestaoctg_id: "41" }, criado = await post("plataforma/entidades", corpo);
    expect(criado.statusCode, criado.body).toBe(201);
    const id: string = criado.json().entidade.id;
    ctg.estado.responder = () => "DERRUBA";
    expect((await post("plataforma/entidades", corpo)).json()).toEqual(criado.json());
    const { gestaoctg, historico } = await detalhe(id);
    expect(gestaoctg).toMatchObject({ disponivel: true, ligacao: { ctg: "CTG Porteira do Pago", lacadores: null } });
    expect(historico.map(({ acao }) => acao).sort()).toEqual(["CRIAR_ENTIDADE", "GERAR_LINK_ACESSO", "INCLUIR_PATRAO", "LIGAR_GESTAOCTG"]);
    // Cadastrar não traz laçador nenhum: isso é decisão do patrão.
    expect(ctg.estado.pedidos.every(({ caminho }) => caminho === ROTA_CTGS)).toBe(true);

    const entidades = async () => (await banco.db.select({ id: tenants.id }).from(tenants)).length, antes = await entidades();
    const outro = { entidade: nova({ slug: "outro", cnpj: null }), patrao: { nome: "Outro", email: "outro@exemplo.com.br" } };
    expect((await mutar("plataforma/entidades", { ...outro, gestaoctg_id: "42" })).statusCode).toBe(424);
    ctg.estado.responder = null;
    expect((await mutar("plataforma/entidades", { ...outro, gestaoctg_id: "41" })).json().erro).toBe("Este CTG do GestãoCTG já está ligado a CTG Porteira do Pago.");
    expect((await mutar("plataforma/entidades", { ...outro, gestaoctg_id: "99" })).json().erro).toContain("não foi mais encontrado");
    expect((await mutar("plataforma/entidades", { ...outro, gestaoctg_id: "42" }, admin, semLigacao)).statusCode).toBe(409);
    ctg.estado.ctgs = [{ ...PORTEIRA, id: 43, cnpj: "12ABC34501DE35" }];
    expect((await mutar("plataforma/entidades", { ...outro, entidade: nova({ slug: "outro", cnpj: "04.252.011/0001-10" }), gestaoctg_id: "43" })).json().erro).toContain("O CNPJ deste CTG no GestãoCTG é outro");
    expect(await entidades()).toBe(antes);
    expect(await banco.db.select().from(ligacoes_gestaoctg)).toHaveLength(1);
    expect((await post("plataforma/gestaoctg/busca", { cnpj: "12.ABC.345/01DE-35" })).json().ctgs).toMatchObject([{ id: "43", ligado_a: null }]);
    ctg.estado.ctgs = [PORTEIRA];
    expect((await post("plataforma/gestaoctg/busca", { cnpj: CNPJ })).json().ctgs).toMatchObject([{ id: "41", ligado_a: "CTG Porteira do Pago" }]);
  });

  it("liga e desliga pela ficha, com motivo e registro, e só a administração mexe", async () => {
    const ligar = `plataforma/entidades/${TENANT}/gestaoctg/ligar`, desligar = `plataforma/entidades/${TENANT}/gestaoctg/desligar`;
    expect((await mutar(ligar, { gestaoctg_id: "41" })).json().campos).toMatchObject([{ caminho: "motivo" }]);
    expect((await mutar(ligar, { gestaoctg_id: "41", motivo }, patraoDemo)).statusCode).toBe(403);
    expect((await mutar(desligar, { motivo })).statusCode).toBe(409);
    expect((await mutar(`plataforma/entidades/${v7()}/gestaoctg/ligar`, { gestaoctg_id: "41", motivo })).statusCode).toBe(404);
    await ligarDemo();
    expect((await mutar(ligar, { gestaoctg_id: "42", motivo })).json().erro).toContain("já está ligado");
    await trazer(); await terminar();
    expect(await copiados()).toHaveLength(2);
    // Desligar funciona mesmo depois que a instalação deixou de falar com o outro sistema.
    const fora = await mutar(desligar, { motivo: "Ligado ao CTG errado" }, admin, semLigacao);
    expect(fora.json(), fora.body).toEqual({ gestaoctg: { disponivel: false, ligacao: null } });
    expect(await copiados()).toEqual([]);
    const { historico } = await detalhe(TENANT);
    expect(historico.filter(({ acao }) => acao.includes("GESTAOCTG")).map(({ acao, motivo: porque, por }) => [acao, porque, por])).toEqual([["DESLIGAR_GESTAOCTG", "Ligado ao CTG errado", "Administração"], ["LIGAR_GESTAOCTG", motivo, "Administração"]]);
  });

  it("traz os laçadores só quando o patrão pede, mantém a lista na falha e apaga tudo quando ele manda parar", async () => {
    expect(await meuCtg()).toEqual({ disponivel: true, ligacao: null });
    expect((await mutar("entidade/lacadores/trazer", {}, patraoDemo)).json().erro).toContain("ainda não está ligado");
    await ligarDemo();
    expect((await mutar("entidade/lacadores/parar", { motivo }, patraoDemo)).statusCode).toBe(409);
    expect((await get("entidade")).statusCode).toBe(403);
    expect((await mutar("entidade/lacadores/trazer")).statusCode).toBe(403);
    for (const conta of await banco.db.select().from(usuarios).where(eq(usuarios.tenant_id, TENANT))) if (conta.role !== "PATRAO") expect((await mutar("entidade/lacadores/trazer", {}, api.jwt.sign({ sub: conta.id, tenant_id: TENANT }))).statusCode, conta.role).toBe(403);
    expect(ctg.estado.pedidos.every(({ caminho }) => caminho === ROTA_CTGS)).toBe(true);

    expect((await trazer()).json().gestaoctg.ligacao.lacadores).toEqual({ buscando: true, atualizado_em: null, total: 0, sem_cpf: 0, sem_maioridade: 0, sem_autorizacao_desde: null, falha: null });
    expect(await terminar()).toMatchObject({ total: 2, sem_cpf: 1, falha: null });
    expect(await copiados()).toEqual([ANA, BENTO].map((pessoa) => ({ tenant_id: TENANT, ...pessoa })));

    // Falha do outro lado: a lista anterior continua valendo, e a tela diz por quê.
    ctg.estado.responder = () => ({ status: 500 });
    await trazer();
    expect(await terminar()).toMatchObject({ total: 2, falha: "O GestãoCTG não conseguiu responder (HTTP 500). Tente de novo em alguns minutos." });
    expect(await copiados()).toHaveLength(2);
    // Quem saiu do quadro social sai daqui na atualização seguinte.
    ctg.estado.responder = null; ctg.estado.lacadores.set("41", [deLa[1] ?? {}]);
    await trazer();
    expect(await terminar()).toMatchObject({ total: 1, sem_cpf: 0, falha: null });
    expect(await copiados()).toMatchObject([BENTO]);

    const parar = await mutar("entidade/lacadores/parar", { motivo: "A patronagem decidiu digitar" }, patraoDemo);
    expect(parar.json().gestaoctg.ligacao.lacadores).toBeNull();
    expect(await copiados()).toEqual([]);
    // Nem a auditoria nem o recibo guardam nome ou CPF de laçador.
    const registros = await banco.db.select().from(auditoria_entidades).where(eq(auditoria_entidades.tenant_id, TENANT));
    expect(registros.filter(({ origem }) => origem === "ENTIDADE").map(({ acao }) => acao)).toEqual(["TRAZER_LACADORES", "PARAR_LACADORES"]);
    expect(JSON.stringify([registros, await banco.db.select().from(mutation_receipts)])).not.toMatch(/Ana Laçadora|Bento|52998224725|11144477735/);
  });

  it("espera a autorização do patrão no GestãoCTG, não insiste sozinha e apaga a cópia quando ele a retira", async () => {
    ctg.estado.ctgs = [{ ...PORTEIRA, autorizado: false }]; ctg.estado.lacadores.set("41", [...deLa, { ...DIVERGENTE, so_na_conta: true }]);
    // Sem a autorização de lá, o CTG se liga do mesmo jeito: a busca só avisa.
    expect((await post("plataforma/gestaoctg/busca", { cnpj: CNPJ })).json().ctgs).toMatchObject([{ id: "41", autorizado: false, patroes: [] }]);
    await ligarDemo(); await trazer();
    const esperando = await terminar();
    expect(esperando).toMatchObject({ buscando: false, atualizado_em: null, total: 0, sem_cpf: 0, sem_maioridade: 0, falha: null });
    expect(esperando?.sem_autorizacao_desde).toEqual(expect.any(String));
    const lacadores = () => ctg.estado.pedidos.filter(({ caminho }) => caminho !== ROTA_CTGS).length, depoisDaRecusa = lacadores();
    expect(depoisDaRecusa).toBe(1);
    // Religar o serviço passa por todas as ligações, e esta fica quieta.
    const outra = await criarApi({ jwtSecret: segredo, webOrigin, databaseUrl: copia.url("cloud.db"), gestaoctg: ctg.config });
    try { await outra.ready(); await new Promise((pronto) => { setTimeout(pronto, 300); }); } finally { await outra.close(); }
    expect(lacadores()).toBe(depoisDaRecusa);
    // Uma queda no pedido seguinte não apaga da tela o que falta fazer.
    ctg.estado.responder = () => ({ status: 500 }); await trazer();
    expect(await terminar()).toMatchObject({ sem_autorizacao_desde: esperando?.sem_autorizacao_desde, falha: expect.stringContaining("HTTP 500") });
    ctg.estado.responder = null;

    ctg.estado.ctgs = [PORTEIRA]; await trazer();
    expect(await terminar()).toMatchObject({ total: 2, sem_cpf: 1, sem_maioridade: 1, sem_autorizacao_desde: null, falha: null });
    expect(await copiados()).toHaveLength(2);

    ctg.estado.ctgs = [{ ...PORTEIRA, autorizado: false }]; await trazer();
    expect(await terminar()).toMatchObject({ atualizado_em: null, total: 0, sem_cpf: 0, sem_maioridade: 0, sem_autorizacao_desde: expect.any(String) });
    expect(await copiados()).toEqual([]);
    // Só a retirada que apagou alguma coisa vira registro, sem nome nem CPF.
    const { historico } = await detalhe(TENANT);
    expect(historico.filter(({ origem }) => origem === "PROVEDOR")).toMatchObject([{ acao: "LACADORES_SEM_AUTORIZACAO", titulo: "Laçadores apagados: sem autorização no GestãoCTG", por: null, mudancas: [{ campo: "lacadores", de: "2", para: "0" }] }]);
    // O banco não aceita cópia enquanto durar a recusa, e o patrão ainda pode parar de vez.
    await expect(banco.db.insert(lacadores_entidade).values({ tenant_id: TENANT, ...ANA })).rejects.toThrow();
    expect((await mutar("entidade/lacadores/parar", { motivo }, patraoDemo)).json().gestaoctg.ligacao.lacadores).toBeNull();
    expect(await banco.db.select().from(ligacoes_gestaoctg)).toMatchObject([{ lacadores_autorizado_em: null, lacadores_recusado_em: null, lacadores_sem_maioridade: 0 }]);
  });

  it("apaga a cópia quando a autorização é retirada entre uma página e outra, sem guardar a parte que já tinha vindo", async () => {
    await ligarDemo(); await trazer(); await terminar();
    expect(await copiados()).toHaveLength(2);
    ctg.estado.lacadores.set("41", [{ ...ANA, id: 1, nome: "Ana Nome Novo" }, { id: 2, ...BENTO }, { id: 3, nome: "Clarice da Página Dois", cpf: "39053344705", data_nascimento: "1980-01-01", genero: "F" }]);
    let paginas = 0; ctg.estado.responder = (caminho) => caminho !== ROTA_CTGS && ++paginas === 2 ? { status: 403 } : null;
    await trazer();
    expect(await terminar()).toMatchObject({ atualizado_em: null, total: 0, sem_autorizacao_desde: expect.any(String), falha: null });
    expect(paginas).toBe(2);
    expect(await copiados()).toEqual([]);
  });

  it("CTG que não existe mais lá: a busca não acha, e a lista que já veio continua com o aviso", async () => {
    await ligarDemo(); await trazer(); await terminar();
    ctg.estado.ctgs = [{ ...PORTEIRA, ativo: false }];
    expect((await post("plataforma/gestaoctg/busca", { cnpj: CNPJ })).json()).toEqual({ ctgs: [] });
    await trazer();
    expect(await terminar()).toMatchObject({ total: 2, sem_autorizacao_desde: null, falha: "Este CTG não está mais ativo no GestãoCTG." });
    expect(await copiados()).toHaveLength(2);
  });

  it("laçador com datas diferentes entre os dois cadastros de lá fica para preencher à mão, e não é erro", async () => {
    await ligarDemo(); ctg.estado.lacadores.set("41", [...deLa, { ...DIVERGENTE, so_na_conta: true }]); await trazer();
    expect(await terminar()).toMatchObject({ total: 2, sem_cpf: 1, sem_maioridade: 1, sem_autorizacao_desde: null, falha: null });
    expect((await copiados()).map(({ nome }) => nome)).not.toContain(DIVERGENTE.nome);
    // Corrigida a data lá, ele vem na atualização seguinte e sai da conta.
    ctg.estado.lacadores.set("41", [...deLa, DIVERGENTE]); await trazer();
    expect(await terminar()).toMatchObject({ total: 3, sem_maioridade: 0, falha: null });
    expect((await copiados()).map(({ nome }) => nome)).toContain(DIVERGENTE.nome);
  });

  it("troca a senha sem parar: enquanto as duas valem, a nuvem lê com a antiga e depois com a nova", async () => {
    const nova = "outra-senha-da-ligacao-feita-so-para-este-teste", com = (senha: string) => criarGestaoCtg({ ...ctg.config, segredo: senha }).lacadores("41"), aceita = expect.objectContaining({ sem_cpf: 1 });
    ctg.estado.senhas = [nova, SEGREDO_CTG];
    await expect(com(SEGREDO_CTG)).resolves.toEqual(aceita);
    await expect(com(nova)).resolves.toEqual(aceita);
    ctg.estado.senhas = [nova];
    await expect(com(nova)).resolves.toEqual(aceita);
    await expect(com(SEGREDO_CTG)).rejects.toThrow("a senha da ligação está errada");
    // Sem a senha principal lá, ninguém entra, nem com a certa.
    ctg.estado.senhas = [];
    await expect(com(nova)).rejects.toThrow("ainda não foi configurada lá");
  });

  it("bloqueada por senha errada, a nuvem diz quanto falta e mantém a lista", async () => {
    await ligarDemo(); await trazer(); await terminar();
    ctg.estado.responder = () => ({ status: 429, cabecalhos: { "retry-after": "600" } }); await trazer();
    expect(await terminar()).toMatchObject({ total: 2, falha: "O GestãoCTG bloqueou as consultas por causa de senha errada repetida. Espere 10 minutos e tente de novo." });
    const pedidos = ctg.estado.pedidos.length;
    ctg.estado.responder = null; await trazer(); await terminar();
    expect((await post("plataforma/gestaoctg/busca", { cnpj: CNPJ })).json().erro).toContain("Espere 10 minutos");
    expect(ctg.estado.pedidos).toHaveLength(pedidos);
    expect(await copiados()).toHaveLength(2);
  });

  it("descarta a resposta que chega depois de o patrão retirar a autorização", async () => {
    await ligarDemo();
    let liberar = () => {};
    ctg.estado.esperar = new Promise((pronto) => { liberar = pronto; });
    const antes = ctg.estado.pedidos.length;
    await trazer();
    await vi.waitFor(() => { expect(ctg.estado.pedidos.length).toBeGreaterThan(antes); }, { timeout: 5_000, interval: 20 });
    expect((await mutar("entidade/lacadores/parar", { motivo }, patraoDemo)).statusCode).toBe(200);
    liberar(); ctg.estado.esperar = null;
    // A lista tem duas páginas. Depois da segunda, a gravação levaria milissegundos.
    await vi.waitFor(() => { expect(ctg.estado.pedidos.length).toBe(antes + 2); }, { timeout: 5_000, interval: 20 });
    await new Promise((pronto) => { setTimeout(pronto, 400); });
    expect(await copiados()).toEqual([]);
    expect(await banco.db.select().from(ligacoes_gestaoctg)).toMatchObject([{ lacadores_autorizado_em: null, lacadores_em: null, lacadores_total: 0 }]);
  });

  it("retoma ao ligar o serviço o pedido que ficou sem resposta", async () => {
    await ligarDemo();
    expect((await mutar("entidade/lacadores/trazer", {}, patraoDemo, semLigacao)).statusCode).toBe(409);
    ctg.estado.responder = () => "DERRUBA"; await trazer(); await terminar();
    const futuro = new Date(Date.now() + 1_000).toISOString();
    await banco.db.update(ligacoes_gestaoctg).set({ lacadores_pedido_em: futuro });
    ctg.estado.responder = null;
    const outra = await criarApi({ jwtSecret: segredo, webOrigin, databaseUrl: copia.url("cloud.db"), gestaoctg: ctg.config });
    try { await outra.ready(); await vi.waitFor(async () => { expect(await copiados()).toHaveLength(2); }, { timeout: 5_000, interval: 20 }); } finally { await outra.close(); }
  });

  it("o banco recusa ligação sem administração, autorização de fora e cópia sem ligação", async () => {
    const agora = new Date().toISOString(), [patraoDaqui] = await banco.db.select().from(usuarios).where(and(eq(usuarios.tenant_id, TENANT), eq(usuarios.role, "PATRAO"))), [daAdministracao] = await banco.db.select().from(usuarios).where(eq(usuarios.role, "SUPER_ADMIN"));
    if (!patraoDaqui || !daAdministracao) throw new Error("Contas ausentes.");
    const linha = { tenant_id: TENANT, ctg_id: "41", ctg_nome: "CTG", ligado_por: daAdministracao.id, ligado_em: agora };
    await expect(banco.db.insert(ligacoes_gestaoctg).values({ ...linha, ligado_por: patraoDaqui.id })).rejects.toThrow();
    await expect(banco.db.insert(ligacoes_gestaoctg).values({ ...linha, tenant_id: daAdministracao.tenant_id })).rejects.toThrow();
    await banco.db.insert(ligacoes_gestaoctg).values(linha);
    await expect(banco.db.update(ligacoes_gestaoctg).set({ ctg_id: "42" })).rejects.toThrow();
    await expect(banco.db.update(ligacoes_gestaoctg).set({ lacadores_autorizado_por: daAdministracao.id, lacadores_autorizado_em: agora, lacadores_pedido_em: agora })).rejects.toThrow();
    await banco.db.update(ligacoes_gestaoctg).set({ lacadores_autorizado_por: patraoDaqui.id, lacadores_autorizado_em: agora, lacadores_pedido_em: agora });
    await banco.db.insert(lacadores_entidade).values({ tenant_id: TENANT, ...ANA });
    await expect(banco.db.delete(ligacoes_gestaoctg)).rejects.toThrow();
    await expect(banco.db.update(ligacoes_gestaoctg).set({ lacadores_autorizado_por: null, lacadores_autorizado_em: null, lacadores_pedido_em: null })).rejects.toThrow();
  });
});

describe("no computador do parque", () => {
  let modelo: Awaited<ReturnType<typeof prepararBancos>>, operacao: Operacao | undefined;
  beforeAll(async () => { modelo = await prepararBancos("camp-gestaoctg-hub", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
  afterEach(async () => { await operacao?.encerrar(); operacao = undefined; });
  afterAll(() => modelo.apagar());

  /** CTG ligado e com a cópia do quadro social autorizada pelo patrão, dos dois lados. */
  async function liberarQuadro(db: Banco["db"]): Promise<void> {
    await liberarAdministrador(db, { nome: "Administração", email: "admin@exemplo.com.br", segredo, webOrigin });
    const agora = new Date().toISOString(), [administracao] = await db.select().from(usuarios).where(eq(usuarios.role, "SUPER_ADMIN")), [patrao] = await db.select().from(usuarios).where(and(eq(usuarios.tenant_id, TENANT), eq(usuarios.role, "PATRAO")));
    if (!administracao || !patrao) throw new Error("Contas ausentes.");
    await db.insert(ligacoes_gestaoctg).values({ tenant_id: TENANT, ctg_id: "41", ctg_nome: "CTG", ligado_por: administracao.id, ligado_em: agora });
    await db.update(ligacoes_gestaoctg).set({ lacadores_autorizado_por: patrao.id, lacadores_autorizado_em: agora, lacadores_pedido_em: agora });
  }

  it("apaga a cópia do computador do parque quando a autorização acaba no meio do rodeio, sem mexer em quem já foi inscrito", async () => {
    const { local, nuvem, post, abrirCaixa, sincronizar, receber } = operacao = await iniciarOperacao(modelo, async (db) => {
      await liberarQuadro(db);
      await db.insert(lacadores_entidade).values([ANA, BENTO].map((pessoa) => ({ tenant_id: TENANT, ...pessoa })));
    });
    const copia = () => local.db.select({ nome: lacadores_entidade.nome }).from(lacadores_entidade);
    await receber();
    expect(await copia()).toHaveLength(2);
    const inscricao = await post(`rodeios/${RODEIO}/inscricoes/turbo`, "SECRETARIA", { client_mutation_id: v7(), sessao_caixa_id: await abrirCaixa(), device_id: "balcao", metodo: "DINHEIRO", modalidade_id: INDIVIDUAL, membros: [ANA] });
    expect(inscricao.statusCode, inscricao.body).toBe(201);
    await sincronizar();

    // Retirada no GestãoCTG: a nuvem apagou a dela, e o Hub sabe na leitura seguinte.
    await nuvem.db.transaction((tx) => lerLigacao(tx, TENANT).then((ligacao) => { if (!ligacao) throw new Error("Ligação ausente."); const agora = new Date().toISOString(); return apagarSemAutorizacao(tx, ligacao, agora, agora); }));
    expect(await copia()).toHaveLength(2);
    await receber();
    expect(await copia()).toEqual([]);
    expect(await local.db.select().from(competidores).where(eq(competidores.cpf, ANA.cpf))).toMatchObject([{ nome: ANA.nome }]);
    expect(await local.db.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricao.json().inscricao_id))).toHaveLength(1);
    // Repetir a leitura não muda nada.
    await receber();
    expect(await copia()).toEqual([]);
  }, 30_000);

  it("leva o quadro social só deste CTG, completa a inscrição no balcão e apaga a cópia no encerramento", async () => {
    const alheio = v7();
    const { local, nuvem, get, post, abrirCaixa, sincronizar } = operacao = await iniciarOperacao(modelo, async (db) => {
      const agora = new Date().toISOString(), [molde] = await db.select().from(tenants).where(eq(tenants.id, TENANT));
      if (!molde) throw new Error("Entidade ausente.");
      await db.insert(tenants).values({ ...molde, id: alheio, slug: "alheio", nome_entidade: "CTG Alheio", cnpj: null, created_at: agora, updated_at: agora });
      await liberarQuadro(db);
      await db.insert(lacadores_entidade).values([{ tenant_id: TENANT, ...ANA }, { tenant_id: TENANT, ...BENTO }, { tenant_id: alheio, cpf: "39053344705", nome: "Ana de Outro CTG" }]);
    });
    const copia = () => local.db.select().from(lacadores_entidade).orderBy(asc(lacadores_entidade.nome));
    expect(await copia()).toEqual([ANA, BENTO].map((pessoa) => ({ tenant_id: TENANT, ...pessoa })));
    const consultar = async (rota: string, corpo: object) => { const resposta = await post(`rodeios/${RODEIO}/competidores/${rota}`, "SECRETARIA", corpo); expect(resposta.statusCode, resposta.body).toBe(200); return resposta.json(); };
    const buscar = async (busca: string) => (await consultar("busca", { busca })).encontrados, abrir = async (corpo: object) => (await consultar("cadastro", corpo)).competidor;
    const doQuadro = { ...ANA, entidade_padrao_id: null, responsavel_registrado: false, do_quadro_social: true }, achada = { nome: ANA.nome, cpf_parcial: ANA.cpf.slice(3, 9) };
    expect(await buscar("ana lacadora")).toEqual([{ ...achada, do_quadro_social: true }]);
    expect(await abrir(achada)).toEqual(doQuadro);
    expect(await abrir({ cpf: "52998224725" })).toEqual(doQuadro);
    expect(await abrir({ cpf: "39053344705" })).toBeNull();

    // Só vira cadastro daqui quando a secretaria inscreve. Daí em diante vale o que foi conferido no balcão.
    expect(await local.db.select().from(competidores).where(eq(competidores.cpf, ANA.cpf))).toEqual([]);
    const inscricao = await post(`rodeios/${RODEIO}/inscricoes/turbo`, "SECRETARIA", { client_mutation_id: v7(), sessao_caixa_id: await abrirCaixa(), device_id: "balcao", metodo: "DINHEIRO", modalidade_id: INDIVIDUAL, membros: [{ ...ANA, nome: "Ana Maria Laçadora" }] });
    expect(inscricao.statusCode, inscricao.body).toBe(201);
    expect(await abrir({ cpf: ANA.cpf })).toMatchObject({ nome: "Ana Maria Laçadora", do_quadro_social: false });
    expect(await abrir(achada)).toBeNull();
    // Uma vez só na lista, com o nome conferido no balcão.
    expect(await buscar("lacadora")).toEqual([{ ...achada, nome: "Ana Maria Laçadora", do_quadro_social: false }]);
    await sincronizar();

    const consulta = await get(`rodeios/${RODEIO}/encerrar-operacao`, "PATRAO");
    const fim = await post(`rodeios/${RODEIO}/encerrar-operacao`, "PATRAO", { client_mutation_id: v7(), device_id: "balcao", motivo: "Rodeio terminou no domingo", versao_previa: consulta.json().versao });
    expect(fim.statusCode, fim.body).toBe(200);
    expect(await copia()).toEqual([]);
    // A inscrição e o cadastro que ela criou continuam, aqui e na nuvem.
    await sincronizar();
    for (const { db } of [local, nuvem]) {
      expect(await db.select().from(competidores).where(eq(competidores.cpf, ANA.cpf))).toMatchObject([{ nome: "Ana Maria Laçadora" }]);
      expect(await db.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricao.json().inscricao_id))).toHaveLength(1);
      expect(await db.select({ status: rodeios.status }).from(rodeios).where(eq(rodeios.id, RODEIO))).toEqual([{ status: "ENCERRADO" }]);
    }
    expect(await nuvem.db.select().from(lacadores_entidade)).toHaveLength(3);
  }, 30_000);
});
