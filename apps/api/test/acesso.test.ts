import { and, eq } from "drizzle-orm";
import { equipeRodeioSchema, linkGeradoSchema } from "@gestao-campeira/contracts";
import { audit_logs, auditoria_entidades, links_acesso, openDatabase, tenants, usuarios } from "@gestao-campeira/db";
import { SMTPServer } from "smtp-server";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { lerEmail } from "../src/adapters/ambiente.js";
import { criarApi } from "../src/app.js";
import { liberarAdministrador } from "../src/plataforma/administrador.js";
import { prepararBancos } from "./apoio-bancos.js";

const segredo = "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin = "https://telas.exemplo.com.br";
const tenantId = "018f7f11-0000-7000-8000-000000000001", rodeioId = "018f7f11-0000-7000-8000-000000000002", senha = "chimarrão bem quente 7";
type Api = Awaited<ReturnType<typeof criarApi>>;
type Conta = typeof usuarios.$inferSelect & { email: string };
let modelo: Awaited<ReturnType<typeof prepararBancos>>, copia: Awaited<ReturnType<typeof modelo.copiar>>, api: Api, banco: Awaited<ReturnType<typeof openDatabase>>, patrao: Conta, secretaria: Conta;
let correio: SMTPServer | undefined, recebidas: { para: string[]; de: string; texto: string }[];

beforeAll(async () => { modelo = await prepararBancos("camp-acesso", { "cloud.db": "demonstracao" }); }, 40_000);
afterAll(() => modelo.apagar());
beforeEach(async () => {
  copia = await modelo.copiar(); recebidas = []; correio = undefined;
  banco = await openDatabase({ url: copia.url("cloud.db") });
  const conta = async (papel: string) => {
    const [linha] = await banco.db.select().from(usuarios).where(and(eq(usuarios.tenant_id, tenantId), eq(usuarios.role, papel)));
    if (!linha) throw new Error(`Conta ausente: ${papel}`);
    const email = linha.email ?? `${papel.toLowerCase()}@exemplo.com.br`;
    if (!linha.email) await banco.db.update(usuarios).set({ email }).where(eq(usuarios.id, linha.id));
    return { ...linha, email };
  };
  patrao = await conta("PATRAO"); secretaria = await conta("SECRETARIA");
}, 40_000);
afterEach(async () => { banco.client.close(); await api.close(); const servidor = correio; if (servidor) await new Promise<void>((pronto) => servidor.close(() => pronto())); await copia.apagar(); });

async function subir(comEmail: boolean): Promise<void> {
  let email: ReturnType<typeof lerEmail>;
  if (comEmail) {
    const servidor = new SMTPServer({ disabledCommands: ["STARTTLS", "AUTH"], onData(fluxo, sessao, pronto) {
      const partes: Buffer[] = [];
      fluxo.on("data", (parte: Buffer) => partes.push(parte));
      fluxo.on("end", () => {
        const { mailFrom, rcptTo } = sessao.envelope;
        recebidas.push({ de: mailFrom ? mailFrom.address : "", para: rcptTo.map(({ address }) => address), texto: Buffer.concat(partes).toString("utf8") });
        pronto();
      });
    } });
    correio = servidor;
    await new Promise<void>((pronto) => { servidor.listen(0, "127.0.0.1", () => pronto()); });
    const endereco = servidor.server.address();
    if (!endereco || typeof endereco === "string") throw new Error("Servidor de e-mail sem porta.");
    email = lerEmail({ SMTP_URL: `smtp://127.0.0.1:${endereco.port}`, EMAIL_FROM: "GestãoCampeira <nao-responda@exemplo.com.br>" });
  }
  api = await criarApi({ jwtSecret: segredo, webOrigin, databaseUrl: copia.url("cloud.db"), email });
}
let endereco = 1;
/** Cada chamada sai de um aparelho diferente, para o limite por endereço não atrapalhar o que o teste mede. */
const livre = (caminho: string, corpo: object) => api.inject({ method: "POST", url: `/api/v1/${caminho}`, payload: corpo, remoteAddress: `10.0.${Math.floor(endereco / 250)}.${endereco++ % 250}` });
const comToken = (method: "GET" | "POST", caminho: string, token: string, corpo?: object) => api.inject({ method, url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${token}` }, ...(corpo ? { payload: { client_mutation_id: v7(), ...corpo } } : {}) });
const sessao = (conta: Conta, iat?: number) => api.jwt.sign({ sub: conta.id, tenant_id: conta.tenant_id, ...(iat ? { iat } : {}) });
const codigoDe = (texto: string) => {
  // O corpo chega em quoted-printable: as quebras de linha com "=" não fazem parte do endereço.
  const achado = /https:\/\/telas\.exemplo\.com\.br\/acesso#([\w.-]+)/.exec(texto.replaceAll("=\r\n", "").replaceAll("=3D", "="));
  if (!achado?.[1]) throw new Error("Link ausente na mensagem.");
  return achado[1];
};
async function esperar(condicao: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condicao(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(condicao()).toBe(true);
}

it("manda o link por e-mail só para quem tem conta, sem contar a ninguém quem tem", async () => {
  await subir(true);
  const respostas = [];
  for (const email of [patrao.email.toUpperCase(), "ninguem@exemplo.com.br"]) respostas.push(await livre("acesso/esqueci", { client_mutation_id: v7(), email }));
  expect(respostas.map((resposta) => [resposta.statusCode, resposta.body])).toEqual([[200, '{"envio":true}'], [200, '{"envio":true}']]);
  await esperar(() => recebidas.length === 1);
  expect(recebidas[0]).toMatchObject({ para: [patrao.email.toLowerCase()], de: "nao-responda@exemplo.com.br" });
  const codigo = codigoDe(recebidas[0]?.texto ?? "");
  const antiga = sessao(patrao, Math.floor(Date.now() / 1000) - 60);
  // Entrou com a senha antiga no mesmo segundo da troca: o horário da sessão não denuncia, a senha sim.
  const comSenhaAntiga = await livre("auth/login", { email: patrao.email, senha: "campeira123" }), mesmoSegundo = api.jwt.sign({ ...api.jwt.decode<object>(comSenhaAntiga.json().token), iat: Math.floor(Date.now() / 1000) + 5 });
  for (const token of [antiga, mesmoSegundo]) expect((await comToken("GET", "rodeios", token)).statusCode).toBe(200);
  expect((await livre("acesso/usar", { client_mutation_id: v7(), codigo, senha })).statusCode).toBe(200);
  // Quem redefiniu pode ter perdido o aparelho: a sessão de antes cai e a entrada nova funciona no mesmo segundo.
  expect((await comToken("GET", "rodeios", antiga)).statusCode).toBe(401);
  expect((await comToken("GET", "rodeios", mesmoSegundo)).statusCode).toBe(401);
  const entrada = await livre("auth/login", { email: patrao.email, senha });
  expect((await comToken("GET", "rodeios", entrada.json().token)).statusCode).toBe(200);

  // Três pedidos por hora: depois disso a resposta é igual, mas nada sai.
  for (let i = 0; i < 4; i++) expect((await livre("acesso/esqueci", { client_mutation_id: v7(), email: patrao.email })).body).toBe('{"envio":true}');
  await esperar(() => recebidas.length === 3);
  // Repetir a mesma solicitação não manda outra mensagem.
  const repetida = { client_mutation_id: v7(), email: secretaria.email };
  await livre("acesso/esqueci", repetida);
  await esperar(() => recebidas.length === 4);
  await livre("acesso/esqueci", repetida);
  await banco.db.update(tenants).set({ ativo: 0 }).where(eq(tenants.id, tenantId));
  await livre("acesso/esqueci", { client_mutation_id: v7(), email: secretaria.email });
  await api.close();
  expect(recebidas).toHaveLength(4);
  expect(await banco.db.select().from(links_acesso).where(eq(links_acesso.usuario_id, patrao.id))).toHaveLength(3);
  await subir(false);
});

it("avisa quando não há envio de e-mail e segue respondendo se o servidor de e-mail cair", async () => {
  await subir(false);
  expect((await livre("acesso/esqueci", { client_mutation_id: v7(), email: patrao.email })).body).toBe('{"envio":false}');
  expect(await banco.db.select().from(links_acesso)).toHaveLength(0);
  await api.close();
  await subir(true);
  const servidor = correio; correio = undefined;
  if (servidor) await new Promise<void>((pronto) => servidor.close(() => pronto()));
  expect((await livre("acesso/esqueci", { client_mutation_id: v7(), email: patrao.email })).body).toBe('{"envio":true}');
  expect((await livre("acesso/esqueci", { client_mutation_id: v7(), email: "sem arroba" })).statusCode).toBe(422);
  expect(() => lerEmail({ SMTP_URL: "smtp://localhost" })).toThrow("EMAIL_FROM");
  expect(lerEmail({ EMAIL_FROM: "a@b.com" })).toBeUndefined();
  for (const errado of [{ smtpUrl: "http://exemplo.com", remetente: "a@b.com" }, { smtpUrl: "smtp://exemplo.com", remetente: "a@b.com\r\nBcc: c@d.com" }]) {
    await expect(criarApi({ jwtSecret: segredo, webOrigin, databaseUrl: copia.url("cloud.db"), email: errado })).rejects.toThrow();
  }
});

it("o link da equipe serve uma vez só, dentro do prazo, e só para quem foi feito", async () => {
  await subir(false);
  const dono = sessao(patrao), rota = `rodeios/${rodeioId}/equipe/${secretaria.id}/link`, client_mutation_id = v7();
  expect((await comToken("POST", rota, sessao(secretaria), {})).statusCode).toBe(403);
  const gerado = await comToken("POST", rota, dono, { client_mutation_id });
  expect(gerado.statusCode, gerado.body).toBe(201);
  const { link } = linkGeradoSchema.parse(gerado.json()), codigo = link.caminho.slice("/acesso#".length);
  expect((await comToken("POST", rota, dono, { client_mutation_id })).json()).toEqual(gerado.json());
  const [registro] = await banco.db.select().from(audit_logs).where(and(eq(audit_logs.registro_id, secretaria.id), eq(audit_logs.acao, "GERAR_LINK_ACESSO")));
  expect(registro).toMatchObject({ usuario_id: patrao.id, rodeio_id: rodeioId });
  expect(JSON.stringify(registro)).not.toContain(codigo.split(".")[1]);

  // Código cortado, de outro link ou assinado com outro segredo não abre nada.
  const [id, assinatura = ""] = codigo.split(".");
  for (const falso of [`${id}.${assinatura.slice(0, -4)}`, `${v7()}.${assinatura}`, `${id}`, `${id}.`, "nada", `${codigo}.x`]) {
    expect((await livre("acesso/consultar", { codigo: falso })).statusCode, falso).toBe(404);
    expect((await livre("acesso/usar", { client_mutation_id: v7(), codigo: falso, senha })).statusCode, falso).toBe(404);
  }
  const uso = { client_mutation_id: v7(), codigo, senha };
  // Dois toques ao mesmo tempo: um grava, o outro encontra o link usado.
  const [a, b] = await Promise.all([livre("acesso/usar", uso), livre("acesso/usar", { ...uso, client_mutation_id: v7(), senha: "outra senha diferente" })]);
  expect([a.statusCode, b.statusCode].sort()).toEqual([200, 410]);
  const vencedora = a.statusCode === 200 ? uso.senha : "outra senha diferente";
  if (a.statusCode === 200) {
    expect((await livre("acesso/usar", uso)).json()).toEqual(a.json());
    expect((await livre("acesso/usar", { ...uso, senha: "mais uma senha aqui" })).statusCode).toBe(409);
  }
  expect((await livre("auth/login", { email: secretaria.email, senha: vencedora })).statusCode).toBe(200);
  expect((await livre("acesso/consultar", { codigo })).json().erro).toContain("já foi usado");
  expect(await banco.db.select().from(auditoria_entidades).where(eq(auditoria_entidades.registro_id, secretaria.id))).toMatchObject([{ acao: "USAR_LINK_ACESSO", origem: "PROPRIA_PESSOA", usuario_id: null }]);

  const agora = Date.now(), vencido = v7();
  await banco.db.insert(links_acesso).values({ id: vencido, tenant_id: tenantId, usuario_id: secretaria.id, tipo: "REDEFINIR_SENHA", expira_em: new Date(agora - 1000).toISOString(), created_at: new Date(agora - 3_600_000).toISOString() });
  const { apresentarLink } = await import("../src/acesso/links.js");
  const antigo = apresentarLink(segredo, { link_id: vencido, tipo: "REDEFINIR_SENHA", expira_em: new Date(agora - 1000).toISOString() }).caminho.slice("/acesso#".length);
  expect((await livre("acesso/usar", { client_mutation_id: v7(), codigo: antigo, senha })).json().erro).toContain("venceu");
  // Trocar o e-mail ou tirar o acesso da pessoa derruba o link que estava com ela.
  const outro = linkGeradoSchema.parse((await comToken("POST", rota, dono, {})).json()).link;
  const equipe = equipeRodeioSchema.parse((await comToken("GET", `rodeios/${rodeioId}/equipe`, dono)).json()).equipe.find((membro) => membro.id === secretaria.id);
  if (!equipe) throw new Error("Secretaria ausente na equipe.");
  const editada = await comToken("POST", `rodeios/${rodeioId}/equipe/${secretaria.id}/editar`, dono, { membro: { nome: equipe.nome, email: "nova@exemplo.com.br", papel: equipe.papel, ativo: 1 }, versao_esperada: equipe.versao });
  expect(editada.statusCode, editada.body).toBe(200);
  expect((await livre("acesso/consultar", { codigo: outro.caminho.slice("/acesso#".length) })).statusCode).toBe(410);
});

it("a linha de comando cria a administração, recupera o acesso dela e não toma conta de CTG", async () => {
  await subir(false);
  const pedido = { nome: "Quem Administra", email: "Admin@Exemplo.com.br", segredo, webOrigin };
  const primeira = await liberarAdministrador(banco.db, pedido), segunda = await liberarAdministrador(banco.db, pedido);
  expect([primeira.nova, segunda.nova]).toEqual([true, false]);
  const codigos = [primeira, segunda].map((item) => item.endereco.split("#")[1]);
  expect((await livre("acesso/consultar", { codigo: codigos[0] })).statusCode).toBe(410);
  expect((await livre("acesso/consultar", { codigo: codigos[1] })).json()).toMatchObject({ tipo: "CONVITE", papel: "SUPER_ADMIN" });
  expect((await livre("acesso/usar", { client_mutation_id: v7(), codigo: codigos[1], senha })).json()).toEqual({ email: "admin@exemplo.com.br", papel: "SUPER_ADMIN" });
  const entrada = await livre("auth/login", { email: "admin@exemplo.com.br", senha });
  expect((await comToken("GET", "plataforma/entidades", entrada.json().token)).statusCode).toBe(200);
  await expect(liberarAdministrador(banco.db, { ...pedido, email: patrao.email })).rejects.toThrow("e-mail próprio");
  expect(await banco.db.select().from(usuarios).where(eq(usuarios.role, "SUPER_ADMIN"))).toHaveLength(1);
});
