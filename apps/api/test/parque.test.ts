import { createPublicKey, sign, verify, X509Certificate } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { computadorConfiguradoSchema, computadoresSchema, rodeiosDoComputadorSchema } from "@gestao-campeira/contracts";
import type { Computadores } from "@gestao-campeira/contracts";
import { auditoria_entidades, codigos_instalacao, computadores_parque, hub_authorities, mutation_receipts, openDatabase, rodeios, tenants, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { lerInstalacao } from "../src/adapters/ambiente.js";
import { criarApi } from "../src/app.js";
import { numeroAutoridade } from "../src/parque/autoridade.js";
import { instalacaoSchema, prepararInstalacao } from "../src/parque/instalacao.js";
import { criarSegredos } from "../src/parque/segredos.js";
import { prepararBancos } from "./apoio-bancos.js";
import { RODEIO, TENANT } from "./apoio-operacao.js";
import { API_PUBLICA, gerarCertificados, prepararPacote, SEGREDO_INSTALACAO } from "./apoio-parque.js";

const webOrigin = "https://rodeio.example", MOTIVO = "O notebook foi vendido pela patronagem", ENDERECO = "https://192.168.43.10";
const CONFERENCIA = [{ item: "REDE", situacao: "OK", detalhe: "Rede 192.168.43.10" }, { item: "IMPRESSORA", situacao: "ATENCAO", detalhe: "Nenhuma impressora configurada." }];
let modelo: Awaited<ReturnType<typeof prepararBancos>>, pacote: Awaited<ReturnType<typeof prepararPacote>>, certificados: Awaited<ReturnType<typeof gerarCertificados>>;
beforeAll(async () => { [modelo, pacote, certificados] = [await prepararBancos("camp-parque", { "cloud.db": "demonstracao" }), await prepararPacote(), await gerarCertificados()]; }, 40_000);
afterAll(async () => { await modelo.apagar(); await pacote.apagar(); });
const fechar: (() => Promise<unknown>)[] = [];
afterEach(async () => { vi.useRealTimers(); while (fechar.length) await fechar.pop()?.(); });

type Papel = "PATRAO" | "DIRETOR_CAMPEIRO" | "SECRETARIA";
async function abrir(comInstalacao = true) {
  const copia = await modelo.copiar(), url = copia.url("cloud.db"), banco = await openDatabase({ url });
  const cloud = await criarApi({ databaseUrl: url, jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin, ...(comInstalacao ? { instalacao: pacote.config } : {}) });
  fechar.push(async () => { banco.client.close(); await cloud.close(); await copia.apagar(); });
  const contas = await banco.db.select().from(usuarios).where(eq(usuarios.tenant_id, TENANT));
  const sessao = (papel: Papel, tenant_id = TENANT, sub = contas.find(({ role }) => role === papel)?.id) => ({ authorization: `Bearer ${cloud.jwt.sign({ sub, tenant_id })}` });
  let vez = 0;
  const remoteAddress = () => `10.9.${Math.floor(++vez / 250)}.${vez % 250}`;
  const pedir = (method: "GET" | "POST", caminho: string, headers: Record<string, string>, payload?: object) => cloud.inject({ method, url: caminho, remoteAddress: remoteAddress(), headers, ...(payload ? { payload } : {}) });
  const ver = async (headers = sessao("PATRAO")): Promise<Computadores> => {
    const resposta = await pedir("GET", "/api/v1/entidade/computadores", headers);
    expect(resposta.statusCode, resposta.body).toBe(200);
    return computadoresSchema.parse(resposta.json());
  };
  const mudar = (acao: string, corpo: object, headers = sessao("PATRAO")) => pedir("POST", `/api/v1/entidade/computadores/${acao}`, headers, { client_mutation_id: v7(), ...corpo });
  async function gerar(nome = "Notebook da secretaria", extra: object = {}, headers = sessao("PATRAO")) {
    const resposta = await mudar("codigo", { nome, ...extra }, headers);
    expect(resposta.statusCode, resposta.body).toBe(200);
    const codigo = computadoresSchema.parse(resposta.json()).codigos.find((item) => item.nome === nome);
    if (!codigo) throw new Error("Código ausente.");
    return codigo;
  }
  const instalar = (codigo: string, extra: object = {}) => pedir("POST", "/api/v1/instalacao", {}, { client_mutation_id: v7(), codigo, maquina: "secretaria-01", versao: "teste-1", ...extra });
  async function instalado(nome = "Notebook da secretaria") {
    const resposta = await instalar((await gerar(nome)).codigo);
    expect(resposta.statusCode, resposta.body).toBe(200);
    const configurado = computadorConfiguradoSchema.parse(resposta.json());
    return { ...configurado, headers: { authorization: `Bearer ${configurado.token}` } };
  }
  const contar = (headers: Record<string, string>, extra: object = {}) => pedir("POST", "/api/v1/instalacao/situacao", headers, { client_mutation_id: v7(), maquina: "secretaria-01", versao: "teste-2", endereco: ENDERECO, certificado_pem: certificados.raiz, conferencia: CONFERENCIA, ...extra });
  const listar = async (headers: Record<string, string>) => {
    const resposta = await pedir("GET", "/api/v1/sync/rodeios", headers);
    expect(resposta.statusCode, resposta.body).toBe(200);
    return rodeiosDoComputadorSchema.parse(resposta.json());
  };
  /** Outro CTG completo, com patrão próprio, para provar o isolamento. */
  async function outroCtg() {
    const [modeloTenant] = await banco.db.select().from(tenants).where(eq(tenants.id, TENANT)), patrao = contas.find(({ role }) => role === "PATRAO");
    if (!modeloTenant || !patrao) throw new Error("Demonstração incompleta.");
    const id = v7(), dono = v7();
    await banco.db.insert(tenants).values({ ...modeloTenant, id, slug: "outro-ctg", nome_entidade: "CTG Vizinho", cnpj: null, gateway_subaccount_id: null });
    await banco.db.insert(usuarios).values({ ...patrao, id: dono, tenant_id: id, email: "patrao@vizinho.example" });
    return { id, headers: sessao("PATRAO", id, dono) };
  }
  return { cloud, banco, sessao, pedir, ver, mudar, gerar, instalar, instalado, contar, listar, outroCtg };
}

describe("configuração da nuvem", () => {
  it("só liga a instalação completa, com endereço seguro e pacote inteiro", async () => {
    expect(lerInstalacao({ PUBLIC_API_URL: API_PUBLICA })).toBeUndefined();
    const { segredo, pacoteDir } = pacote.config;
    expect(lerInstalacao({ HUB_INSTALL_SECRET: segredo, PARQUE_PACOTE_DIR: pacoteDir, PUBLIC_API_URL: API_PUBLICA })).toEqual(pacote.config);
    for (const metade of [{ HUB_INSTALL_SECRET: segredo }, { PARQUE_PACOTE_DIR: pacoteDir }, { HUB_INSTALL_SECRET: segredo, PARQUE_PACOTE_DIR: pacoteDir }]) expect(() => lerInstalacao(metade)).toThrow("HUB_INSTALL_SECRET, PARQUE_PACOTE_DIR e PUBLIC_API_URL");
    for (const errado of [{ segredo: "curto" }, { apiPublica: "http://api.rodeio.example" }, { apiPublica: `${API_PUBLICA}/` }, { apiPublica: `${API_PUBLICA}/api` }, { apiPublica: "https://a:b@api.rodeio.example" }, { apiPublica: "javascript:alert(1)" }]) expect(instalacaoSchema.safeParse({ ...pacote.config, ...errado }).success, JSON.stringify(errado)).toBe(false);
    expect(instalacaoSchema.safeParse({ ...pacote.config, apiPublica: "http://127.0.0.1:3333" }).success).toBe(true);
    await expect(prepararInstalacao({ ...pacote.config, pacoteDir: `${pacoteDir}/nada` })).rejects.toThrow("manifesto.json");
    try {
      await pacote.escrever({ ...pacote.manifesto, bytes: 3 });
      await expect(prepararInstalacao(pacote.config)).rejects.toThrow("o manifesto diz 3");
      await pacote.escrever({ ...pacote.manifesto, arquivo: "../fora.tar.gz" });
      await expect(prepararInstalacao(pacote.config)).rejects.toThrow();
    } finally { await pacote.escrever(pacote.manifesto); }
  });

  it("sem a instalação, mostra a lista e recusa gerar código; as rotas do computador nem existem", async () => {
    const { ver, mudar, pedir, instalar } = await abrir(false);
    expect(await ver()).toEqual({ disponivel: false, codigos: [], computadores: [] });
    const resposta = await mudar("codigo", { nome: "Notebook" });
    expect([resposta.statusCode, resposta.json().erro]).toEqual([409, "Esta nuvem não está preparada para instalar com código."]);
    expect((await instalar("K7PM-0X1Z-9QRS")).statusCode).toBe(404);
    for (const rota of ["/instalar", "/api/v1/parque/pacote", "/api/v1/sync/rodeios"]) expect((await pedir("GET", rota, {})).statusCode, rota).toBe(404);
  });

  it("dá aos computadores do CTG a mesma autoridade de certificados, até a direção retirar um", () => {
    const segredos = criarSegredos(SEGREDO_INSTALACAO), chave = segredos.autoridade(TENANT, 0), publica = createPublicKey(chave);
    expect(criarSegredos(SEGREDO_INSTALACAO).autoridade(TENANT, 0)).toBe(chave);
    expect(new Set([chave, segredos.autoridade(TENANT, 1), segredos.autoridade(v7(), 0), criarSegredos(`${SEGREDO_INSTALACAO}!`).autoridade(TENANT, 0)]).size).toBe(4);
    expect(publica.asymmetricKeyDetails).toMatchObject({ namedCurve: "prime256v1" });
    expect(verify("sha256", Buffer.from("parque"), publica, sign("sha256", Buffer.from("parque"), chave))).toBe(true);
  });

  it("dá a cada computador uma senha própria e muda a chave das sessões quando a direção retira um", () => {
    const segredos = criarSegredos(SEGREDO_INSTALACAO), a = v7(), b = v7();
    expect(new Set([segredos.token(TENANT, a), segredos.token(TENANT, b), segredos.token(b, a), criarSegredos(`${SEGREDO_INSTALACAO}!`).token(TENANT, a)]).size).toBe(4);
    expect(segredos.sessao(TENANT, 0)).toBe(segredos.sessao(TENANT, 0));
    expect(new Set([segredos.sessao(TENANT, 0), segredos.sessao(TENANT, 1), segredos.sessao(a, 0)]).size).toBe(3);
    const senha = `Bearer ${segredos.token(TENANT, a)}`;
    expect(segredos.declarado(senha)).toBe(a);
    expect([segredos.confere(senha, TENANT, a), segredos.confere(senha, TENANT, b), segredos.confere(senha, b, a), segredos.confere(undefined, TENANT, a)]).toEqual([true, false, false, false]);
    for (const errada of [undefined, "Bearer ", senha.slice(7), `Bearer x.${a}.y`, `Bearer gch1.${a}`, "Bearer gch1.qualquer.y"]) expect(segredos.declarado(errada), errada).toBeNull();
  });
});

describe("código de instalação", () => {
  it("só a direção gera, com nome próprio, e o banco não guarda o código", async () => {
    const { banco, sessao, ver, mudar, gerar } = await abrir();
    expect((await mudar("codigo", { nome: "Notebook" }, sessao("SECRETARIA"))).statusCode).toBe(403);
    const curto = await mudar("codigo", { nome: "ab" });
    expect([curto.statusCode, JSON.stringify(curto.json())]).toEqual([422, expect.stringContaining("nome")]);
    const codigo = await gerar("Notebook da secretaria", {}, sessao("DIRETOR_CAMPEIRO"));
    expect(codigo.comando).toBe(`wget -qO- ${API_PUBLICA}/instalar | sudo bash -s -- ${codigo.codigo}`);
    expect(Date.parse(codigo.expira_em) - Date.now()).toBeGreaterThan(23 * 3_600_000);
    expect((await ver()).codigos).toEqual([codigo]);
    const repetido = await mudar("codigo", { nome: "NOTEBOOK DA SECRETARIA" });
    expect([repetido.statusCode, JSON.stringify(repetido.json())]).toEqual([422, expect.stringContaining("Já existe um computador com este nome")]);
    const tudo = JSON.stringify([await banco.db.select().from(codigos_instalacao), await banco.db.select().from(auditoria_entidades), await banco.db.select().from(mutation_receipts)]);
    expect(tudo).not.toContain(codigo.codigo);
    expect(tudo).not.toContain(codigo.codigo.replaceAll("-", ""));
    expect(await banco.db.select({ acao: auditoria_entidades.acao }).from(auditoria_entidades).where(eq(auditoria_entidades.registro_id, codigo.id))).toEqual([{ acao: "GERAR_CODIGO_INSTALACAO" }]);
  });

  it("vale uma vez, e a repetição da mesma solicitação devolve a mesma senha", async () => {
    const { banco, gerar, instalar, ver } = await abrir(), { codigo, device_id } = await gerar();
    const client_mutation_id = v7(), digitado = codigo.toLowerCase().replaceAll("-", " ");
    const [primeira, segunda] = [await instalar(digitado, { client_mutation_id }), await instalar(codigo, { client_mutation_id })];
    expect([primeira.statusCode, segunda.statusCode]).toEqual([200, 200]);
    expect(segunda.json()).toEqual(primeira.json());
    expect(primeira.headers["cache-control"]).toBe("no-store");
    expect(computadorConfiguradoSchema.parse(primeira.json())).toMatchObject({ device_id, nome: "Notebook da secretaria", portal_url: webOrigin });
    const outra = await instalar(codigo);
    expect([outra.statusCode, outra.json().erro]).toEqual([409, "Este código já instalou um computador. Gere outro no painel, em Computadores do parque."]);
    const outraMaquina = await instalar(codigo, { client_mutation_id, maquina: "outra-maquina" });
    expect(outraMaquina.statusCode).toBe(409);
    const recibos = JSON.stringify(await banco.db.select().from(mutation_receipts));
    expect(recibos).not.toContain(primeira.json().token);
    expect(recibos).not.toContain(primeira.json().jwt_secret);
    expect(recibos).not.toContain("PRIVATE KEY");
    expect(await ver()).toMatchObject({ codigos: [], computadores: [{ device_id, maquina: "secretaria-01", versao: "teste-1", situacao: "PRONTO", conferencia: null, endereco: null, certificado: null }] });
    expect(await banco.db.select({ acao: auditoria_entidades.acao, origem: auditoria_entidades.origem }).from(auditoria_entidades).where(eq(auditoria_entidades.registro_id, device_id))).toEqual([{ acao: "INSTALAR_COMPUTADOR", origem: "ENTIDADE" }]);
  });

  it("recusa código desconhecido, cancelado e vencido, dizendo o que fazer", async () => {
    const { gerar, instalar, mudar, ver } = await abrir();
    const recusa = async (codigo: string) => { const resposta = await instalar(codigo); return [resposta.statusCode, resposta.json().erro]; };
    expect(await recusa("K7PM-0X1Z-9QRS")).toEqual([404, expect.stringContaining("Código não encontrado")]);
    expect(await recusa("K7PM")).toEqual([422, "Confira o código: são 12 letras e números, como aparecem no painel."]);
    const cancelado = await gerar("Cancelado");
    expect((await mudar("cancelar-codigo", { codigo_id: cancelado.id })).statusCode).toBe(200);
    expect(await recusa(cancelado.codigo)).toEqual([410, expect.stringContaining("foi cancelado")]);
    expect((await mudar("cancelar-codigo", { codigo_id: cancelado.id })).statusCode).toBe(409);
    const vencido = await gerar("Vencido");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * 3_600_000 });
    expect(await recusa(vencido.codigo)).toEqual([410, expect.stringContaining("venceu")]);
  });

  it("mantém cada CTG no que é dele", async () => {
    const { outroCtg, gerar, mudar, ver, instalado, contar, pedir } = await abrir(), vizinho = await outroCtg();
    const { id } = await gerar("Só nosso"), nosso = await instalado("Notebook do parque");
    expect(await ver(vizinho.headers)).toEqual({ disponivel: true, codigos: [], computadores: [] });
    expect((await mudar("cancelar-codigo", { codigo_id: id }, vizinho.headers)).statusCode).toBe(404);
    expect((await mudar("retirar", { device_id: nosso.device_id, motivo: MOTIVO }, vizinho.headers)).statusCode).toBe(404);
    // O mesmo nome em outro CTG não atrapalha, e a senha de um computador não vale para o rodeio do outro.
    const deles = await gerar("Notebook do parque", {}, vizinho.headers);
    const resposta = await pedir("POST", "/api/v1/instalacao", {}, { client_mutation_id: v7(), codigo: deles.codigo, maquina: "m", versao: "1" });
    const vizinhoInstalado = computadorConfiguradoSchema.parse(resposta.json());
    expect(vizinhoInstalado.entidade).toBe("CTG Vizinho");
    expect(vizinhoInstalado.jwt_secret).not.toBe(nosso.jwt_secret);
    const intruso = { authorization: `Bearer ${vizinhoInstalado.token}` };
    expect((await contar(intruso)).statusCode).toBe(204);
    expect((await ver()).computadores[0]).toMatchObject({ device_id: nosso.device_id, conferencia: null });
    expect((await pedir("POST", `/api/v1/sync/claim/${RODEIO}`, { ...intruso, "x-hub-device-id": vizinhoInstalado.device_id }, { client_mutation_id: v7(), device_id: vizinhoInstalado.device_id })).statusCode).not.toBe(200);
  });
});

describe("o computador instalado", () => {
  it("conta como está, e o certificado público sai do jeito que o aparelho instala", async () => {
    const { instalado, contar, ver, pedir } = await abrir(), { headers, device_id } = await instalado(), rota = `/api/v1/parque/${device_id}/certificado`;
    expect((await pedir("GET", rota, {})).statusCode).toBe(404);
    expect((await contar({ authorization: `${headers.authorization}0` })).statusCode).toBe(403);
    for (const certificado_pem of [certificados.chave, certificados.raiz + certificados.chave, certificados.raiz + certificados.outra, certificados.folha, "nada"]) expect((await contar(headers, { certificado_pem })).statusCode, certificado_pem.slice(0, 40)).toBe(422);
    expect((await contar(headers, { endereco: "https://ctg.example" })).statusCode).toBe(422);
    expect((await ver()).computadores[0]).toMatchObject({ conferencia: null, certificado: null });
    expect((await contar(headers)).statusCode).toBe(204);
    expect((await ver()).computadores[0]).toMatchObject({ versao: "teste-2", endereco: ENDERECO, certificado: numeroAutoridade(new X509Certificate(certificados.raiz).publicKey), conferencia: CONFERENCIA });
    const certificado = await pedir("GET", rota, {});
    expect(certificado.headers).toMatchObject({ "content-type": "application/x-x509-ca-cert", "content-disposition": 'attachment; filename="gestao-campeira.crt"' });
    expect(new X509Certificate(certificado.rawPayload).fingerprint256).toBe(new X509Certificate(certificados.raiz).fingerprint256);
  });

  it("deixa a tela do parque falar com a nuvem só pelo endereço registrado, e enquanto o computador estiver ativo", async () => {
    const { instalado, contar, mudar, pedir } = await abrir(), { headers, device_id } = await instalado();
    const liberada = async (origin: string) => (await pedir("GET", "/health", { origin })).headers["access-control-allow-origin"];
    expect(await liberada(webOrigin)).toBe(webOrigin);
    expect(await liberada(ENDERECO)).toBeUndefined();
    expect((await contar(headers)).statusCode).toBe(204);
    expect(await liberada(ENDERECO)).toBe(ENDERECO);
    for (const outra of ["https://192.168.43.11", "http://192.168.43.10", "https://mal.example", "null"]) expect(await liberada(outra), outra).toBeUndefined();
    expect((await mudar("retirar", { device_id, motivo: MOTIVO })).statusCode).toBe(200);
    expect(await liberada(ENDERECO)).toBeUndefined();
  });

  it("sabe quais rodeios são dele", async () => {
    const { banco, instalado, listar } = await abrir(), a = await instalado("Principal"), b = await instalado("Reserva");
    const acao = async (computador: typeof a) => (await listar(computador.headers)).rodeios.find(({ id }) => id === RODEIO)?.acao;
    expect(await listar(a.headers)).toMatchObject({ computador: "Principal", rodeios: [{ id: RODEIO, acao: "AGUARDAR" }, { acao: "AGUARDAR" }] });
    await banco.db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, RODEIO));
    expect([await acao(a), await acao(b)]).toEqual(["CARREGAR", "CARREGAR"]);
    await banco.db.insert(hub_authorities).values({ rodeio_id: RODEIO, tenant_id: TENANT, device_id: a.device_id, claimed_at: new Date().toISOString() });
    expect([await acao(a), await acao(b)]).toEqual(["CARREGAR", "OUTRO"]);
    await banco.db.update(rodeios).set({ status: "ENCERRADO" }).where(eq(rodeios.id, RODEIO));
    expect([await acao(a), await acao(b)]).toEqual([undefined, undefined]);
  });

  it("perde o acesso quando a direção o retira, menos enquanto comanda um rodeio", async () => {
    const { banco, instalado, instalar, mudar, contar, ver, gerar, sessao } = await abrir(), a = await instalado(), retirar = (extra: object = {}, headers = sessao("PATRAO")) => mudar("retirar", { device_id: a.device_id, motivo: MOTIVO, ...extra }, headers);
    expect((await retirar({}, sessao("SECRETARIA"))).statusCode).toBe(403);
    expect((await retirar({ motivo: "" })).statusCode).toBe(422);
    await banco.db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, RODEIO));
    await banco.db.insert(hub_authorities).values({ rodeio_id: RODEIO, tenant_id: TENANT, device_id: a.device_id, claimed_at: new Date().toISOString() });
    const preso = await retirar();
    expect([preso.statusCode, preso.json().erro]).toEqual([409, expect.stringContaining("ainda comanda")]);
    expect((await ver()).computadores[0]).toMatchObject({ situacao: "OPERANDO" });
    await banco.db.update(rodeios).set({ status: "ENCERRADO" }).where(eq(rodeios.id, RODEIO));
    expect((await retirar()).statusCode).toBe(200);
    expect((await ver()).computadores[0]).toMatchObject({ situacao: "RETIRADO" });
    const recusado = await contar(a.headers);
    expect([recusado.statusCode, recusado.json().erro]).toEqual([401, expect.stringContaining("retirado pela direção")]);
    expect((await retirar()).statusCode).toBe(409);
    // O nome volta a ficar livre, e o próximo recebe outra chave de sessão.
    const { codigo } = await gerar(), novo = computadorConfiguradoSchema.parse((await instalar(codigo)).json());
    expect(novo.jwt_secret).not.toBe(a.jwt_secret);
    expect(novo.autoridade_pem).not.toBe(a.autoridade_pem);
    expect(await banco.db.select({ acao: auditoria_entidades.acao, motivo: auditoria_entidades.motivo }).from(auditoria_entidades).where(and(eq(auditoria_entidades.registro_id, a.device_id), eq(auditoria_entidades.acao, "RETIRAR_COMPUTADOR")))).toEqual([{ acao: "RETIRAR_COMPUTADOR", motivo: MOTIVO }]);
  });

  it("não devolve a senha de novo depois de retirado, nem com a mesma solicitação", async () => {
    const { gerar, instalar, mudar } = await abrir(), { codigo, device_id } = await gerar(), client_mutation_id = v7();
    expect((await instalar(codigo, { client_mutation_id })).statusCode).toBe(200);
    expect((await mudar("retirar", { device_id, motivo: MOTIVO })).statusCode).toBe(200);
    const resposta = await instalar(codigo, { client_mutation_id });
    expect([resposta.statusCode, resposta.body.includes("token")]).toEqual([410, false]);
  });
});

describe("programa do parque", () => {
  it("entrega o roteiro com o endereço da nuvem e o pacote inteiro, também em partes", async () => {
    const { pedir } = await abrir(), roteiro = await pedir("GET", "/instalar", {}), rota = `/api/v1/parque/pacote/${pacote.manifesto.arquivo}`;
    expect(roteiro.headers["content-type"]).toContain("text/x-shellscript");
    expect(roteiro.body.startsWith("#!/usr/bin/env bash")).toBe(true);
    expect(roteiro.body).toContain(API_PUBLICA);
    expect(roteiro.body).not.toContain("__NUVEM__");
    expect((await pedir("GET", "/api/v1/parque/pacote", {})).json()).toEqual(pacote.manifesto);
    const inteiro = await pedir("GET", rota, {});
    expect([inteiro.statusCode, inteiro.rawPayload.equals(pacote.conteudo)]).toEqual([200, true]);
    const resto = await pedir("GET", rota, { range: "bytes=1000-" });
    expect([resto.statusCode, resto.headers["content-range"], resto.rawPayload.equals(pacote.conteudo.subarray(1000))]).toEqual([206, `bytes 1000-${pacote.manifesto.bytes - 1}/${pacote.manifesto.bytes}`, true]);
    for (const fora of ["manifesto.json", "outro.tar.gz", "..%2Fmanifesto.json", "%2e%2e%2fpackage.json"]) expect((await pedir("GET", `/api/v1/parque/pacote/${fora}`, {})).statusCode, fora).toBe(404);
  });

  it("explica quando o computador da máquina foi configurado à mão", async () => {
    const copia = await modelo.copiar(), token = "credencial-escrita-a-mao-no-ambiente-da-nuvem";
    const cloud = await criarApi({ databaseUrl: copia.url("cloud.db"), jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin, instalacao: pacote.config, hubSyncCredentials: [{ tenantId: TENANT, token }] });
    fechar.push(async () => { await cloud.close(); await copia.apagar(); });
    const resposta = await cloud.inject({ method: "GET", url: "/api/v1/sync/rodeios", headers: { authorization: `Bearer ${token}` } });
    expect([resposta.statusCode, resposta.json().erro]).toEqual([409, "Este computador foi configurado à mão, sem código de instalação."]);
  });
});

it("não registra computador sem código usado, nem por fora das rotas", async () => {
  const { banco } = await abrir();
  await expect(banco.db.insert(computadores_parque).values({ device_id: v7(), tenant_id: TENANT, codigo_id: v7(), nome: "Fantasma", maquina: "x", versao: "1", instalado_em: new Date().toISOString() })).rejects.toThrow();
});
