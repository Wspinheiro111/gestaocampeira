import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, tenants } from "@gestao-campeira/db";
import { lerNuvem } from "../src/nuvem/ambiente.js";
import type { Nuvem } from "../src/nuvem/ambiente.js";
import { garantirCofre, listarCofre } from "../src/nuvem/cofre.js";
import { atualizarParaEstaVersao, copiar, ensaiar, lerEstadoCopias, restaurar, voltarBanco } from "../src/nuvem/copia.js";
import { FOLGA_DO_DIARIO } from "../src/nuvem/restauro.js";
import { prepararBancos } from "./apoio-bancos.js";

const segredo = "senha-das-copias-com-mais-de-32-caracteres", CTG = "018f7f11-0000-7000-8000-000000000001";
const temRestic = (() => { try { return execFileSync("restic", ["version"], { encoding: "utf8" }).startsWith("restic 0."); } catch { return false; } })();
let modelo: Awaited<ReturnType<typeof prepararBancos>>, copiaDoModelo: Awaited<ReturnType<typeof modelo.copiar>>, pasta: string, nuvem: Nuvem;
beforeAll(async () => { modelo = await prepararBancos("camp-copias", { "nuvem.db": "demonstracao" }); }, 40_000);
afterAll(() => modelo.apagar());
beforeEach(async () => {
  copiaDoModelo = await modelo.copiar(); pasta = await mkdtemp(join(tmpdir(), "camp-copias-"));
  await writeFile(join(pasta, "nuvem.env"), "JWT_SECRET=abc\nASAAS_API_KEY=$aact_abc\n");
  // O cofre de fora é uma segunda pasta: o restic trata igual, e a conversa com um S3 de verdade é provada no teste da nuvem em Docker.
  const lida = lerNuvem({ DATABASE_URL: copiaDoModelo.url("nuvem.db"), COPIA_DIR: join(pasta, "copias"), COPIA_SENHA: segredo, WEB_ORIGIN: "https://campeira.exemplo.com.br", PUBLIC_API_URL: "https://campeira.exemplo.com.br", NUVEM_ENV: join(pasta, "nuvem.env"), VERSAO: "teste" });
  nuvem = { ...lida, externo: { ...lida.local, nome: "EXTERNO", repositorio: join(pasta, "fora") } };
});
afterEach(async () => { await copiaDoModelo.apagar(); await rm(pasta, { recursive: true, force: true }); });

const noBanco = async <T>(fazer: (aberto: Awaited<ReturnType<typeof openDatabase>>) => Promise<T>): Promise<T> => { const aberto = await openDatabase({ url: pathToFileURL(nuvem.banco).href }); try { return await fazer(aberto); } finally { aberto.client.close(); } };
const renomear = (nome: string) => noBanco(({ db }) => db.update(tenants).set({ nome_entidade: nome }).where(eq(tenants.id, CTG)));
const nome = () => noBanco(async ({ db }) => (await db.select({ nome: tenants.nome_entidade }).from(tenants).where(eq(tenants.id, CTG)))[0]?.nome);

/** O mesmo comando que o servidor usa. Ele não conhece o segundo cofre deste teste, que não é um S3. */
const porForaDaqui = async (...comando: string[]): Promise<string> => (await promisify(execFile)(process.execPath, ["--import", "tsx", "src/nuvem/index.ts", ...comando], {
  cwd: fileURLToPath(new URL("../", import.meta.url)), env: { PATH: process.env.PATH, DATABASE_URL: pathToFileURL(nuvem.banco).href, COPIA_DIR: nuvem.copias, COPIA_SENHA: segredo, WEB_ORIGIN: nuvem.portal, PUBLIC_API_URL: nuvem.api, NUVEM_ENV: nuvem.configuracao ?? "" },
})).stdout;

it("a configuração errada é explicada antes de qualquer cópia", () => {
  const base = { DATABASE_URL: "file:/dados/nuvem.db", COPIA_DIR: "/copias", COPIA_SENHA: segredo, WEB_ORIGIN: "https://a.com.br", PUBLIC_API_URL: "https://a.com.br" };
  expect(() => lerNuvem({ ...base, DATABASE_URL: "libsql://banco" })).toThrow(/banco em arquivo/);
  expect(() => lerNuvem({ ...base, COPIA_SENHA: "curta" })).toThrow(/32 caracteres/);
  expect(() => lerNuvem({ ...base, COPIA_EXTERNA: "s3:balde" })).toThrow(/s3:https:\/\/servidor\/balde/);
  expect(() => lerNuvem({ ...base, COPIA_EXTERNA: "s3:https://servidor/balde" })).toThrow(/COPIA_CHAVE e COPIA_SEGREDO/);
  expect(lerNuvem({ ...base, COPIA_EXTERNA: "s3:https://servidor/balde", COPIA_CHAVE: "chave", COPIA_SEGREDO: "segredo" }).externo).toMatchObject({ repositorio: "s3:https://servidor/balde", chave: "chave" });
});

it("chave recusada e balde que não existe são contados em segundos, sem a insistência do restic", async () => {
  let codigo = "";
  const guarda = createServer((_pedido, resposta) => { resposta.writeHead(codigo === "NoSuchBucket" ? 404 : 403, { "content-type": "application/xml" }).end(`<?xml version="1.0"?><Error><Code>${codigo}</Code><Message>${codigo === "NoSuchBucket" ? "The specified bucket does not exist." : "The request signature we calculated does not match the signature you provided."}</Message></Error>`); });
  await new Promise<void>((pronto) => { guarda.listen(0, "127.0.0.1", pronto); });
  const endereco = guarda.address();
  if (!endereco || typeof endereco === "string") throw new Error("Porta ausente.");
  const pasta = await mkdtemp(join(tmpdir(), "campeira-cofre-")), cofre = { nome: "EXTERNO", repositorio: `s3:http://127.0.0.1:${endereco.port}/copias`, senha: "s".repeat(40), cache: join(pasta, "cache"), chave: "chave", segredo: "errado" } as const;
  try {
    codigo = "SignatureDoesNotMatch"; await expect(garantirCofre(cofre, pasta)).rejects.toThrow("Não foi possível abrir as cópias fora do servidor: a chave não foi aceita. Confira COPIA_CHAVE e COPIA_SEGREDO");
    codigo = "NoSuchBucket"; await expect(listarCofre(cofre, pasta)).rejects.toThrow("o balde não existe. Crie com esse nome no painel de quem guarda as cópias");
  } finally { guarda.closeAllConnections(); await new Promise((pronto) => { guarda.close(pronto); }); await rm(pasta, { recursive: true, force: true }); }
}, 90_000);

it("atualizar o banco guarda uma foto antes, e ela volta se a versão nova não ligar", async () => {
  await renomear("CTG de Antes");
  const foto = await atualizarParaEstaVersao(nuvem);
  if (!foto) throw new Error("Foto ausente.");
  await renomear("CTG Estragado");
  const estragado = await voltarBanco(nuvem, foto);
  expect(await nome()).toBe("CTG de Antes");
  if (!estragado) throw new Error("O banco trocado sumiu.");
  expect((await stat(estragado)).size).toBeGreaterThan(0);
  // Ficam as três fotos de publicação mais novas. O banco trocado na volta não é foto de publicação, e fica.
  const guardados = join(dirname(nuvem.banco), "guardados");
  for (const dia of ["01", "02", "03"]) await mkdir(join(guardados, `2020-01-${dia}T00-00-00-publicacao`));
  await atualizarParaEstaVersao(nuvem);
  const ficaram = await readdir(guardados);
  expect(ficaram.filter((item) => item.endsWith("-publicacao"))).toHaveLength(3);
  expect(ficaram).toContain(basename(dirname(estragado)));
  // Num servidor novo não há nada para guardar.
  await rm(nuvem.banco);
  expect(await atualizarParaEstaVersao(nuvem)).toBeNull();
  expect(await noBanco(({ db }) => db.$count(tenants))).toBe(0);
});

describe.skipIf(!temRestic && !process.env.CI)("com o restic", () => {
  it("guarda nos dois cofres, ensaia a volta e restaura sem apagar o que estava no lugar", async () => {
    await renomear("CTG da Primeira Cópia");
    expect(await copiar(nuvem)).toEqual([{ cofre: "LOCAL", erro: null }, { cofre: "EXTERNO", erro: null }]);
    await renomear("CTG da Segunda Cópia");
    // Quem copia é outro programa, como no servidor. Alguém gravando naquele instante não atrapalha e não é atrapalhado.
    await noBanco(async ({ client }) => { const escrita = await client.transaction("write"); try { await escrita.execute("UPDATE tenants SET nome_entidade = 'pela metade'"); expect(await porForaDaqui("copiar")).toContain("Cópia guardada neste servidor."); } finally { await escrita.rollback(); } });
    const [segunda, primeira, ...outras] = await listarCofre(nuvem.local, nuvem.trabalho);
    if (!segunda || !primeira) throw new Error("Cópias ausentes.");
    expect(outras).toEqual([]);
    expect(await porForaDaqui("copias")).toContain(`Guardadas neste servidor: 2\n  ${segunda.id.slice(0, 8)}  `);
    await copiar(nuvem);
    expect(await listarCofre(nuvem.externo ?? nuvem.local, nuvem.trabalho)).toHaveLength(2);
    // Fora daqui ninguém lê nada: nem o nome do CTG nem a configuração.
    for (const item of await readdir(join(pasta, "fora"), { recursive: true, withFileTypes: true })) if (item.isFile()) {
      const conteudo = (await readFile(join(item.parentPath, item.name))).toString("latin1");
      expect(conteudo.includes("aact_") || conteudo.includes("CREATE TABLE")).toBe(false);
    }
    await ensaiar(nuvem);
    const estado = await lerEstadoCopias(nuvem);
    expect(estado).toMatchObject({ LOCAL: { erro: null }, EXTERNO: { erro: null }, ensaio: { cofre: "EXTERNO", erro: null } });
    expect([estado.LOCAL.arrumado_em, estado.EXTERNO.arrumado_em, estado.ensaio.foto_em === estado.EXTERNO.ultima_em]).toEqual([expect.any(String), expect.any(String), true]);
    expect(await readdir(nuvem.trabalho)).toEqual([]);

    await renomear("CTG Depois de Tudo");
    const { guardado } = await restaurar(nuvem, { qual: "ultima" });
    expect(await nome()).toBe("CTG da Segunda Cópia");
    expect((await noBanco(({ client }) => client.execute("SELECT seq FROM sqlite_sequence WHERE name = 'entradas_hub'"))).rows[0]?.seq).toBe(FOLGA_DO_DIARIO);
    if (!guardado) throw new Error("O banco trocado sumiu.");
    const antigo = await openDatabase({ url: pathToFileURL(guardado).href });
    try { expect((await antigo.db.select({ nome: tenants.nome_entidade }).from(tenants).where(eq(tenants.id, CTG)))[0]?.nome).toBe("CTG Depois de Tudo"); } finally { antigo.client.close(); }
    await restaurar(nuvem, { qual: primeira.id.slice(0, 8) });
    expect(await nome()).toBe("CTG da Primeira Cópia");
    await expect(restaurar(nuvem, { qual: "deadbeef00" })).rejects.toThrow(/Não encontrei a cópia/);

    // Servidor novo: só o cofre de fora existe, e a configuração volta junto.
    const novo: Nuvem = { ...nuvem, banco: join(pasta, "outro-servidor/nuvem.db"), configuracao: null, local: { ...nuvem.local, repositorio: join(pasta, "vazio") } };
    await expect(restaurar({ ...novo, externo: null }, { qual: "ultima" })).rejects.toThrow(/Não há nenhuma cópia guardada/);
    const volta = await restaurar(novo, { qual: "ultima", de: "EXTERNO", configuracaoEm: join(pasta, "recuperada.env") });
    expect([volta.cofre, volta.guardado, (await stat(novo.banco)).size > 0]).toEqual(["EXTERNO", null, true]);
    expect(await readFile(join(pasta, "recuperada.env"), "utf8")).toBe(await readFile(join(pasta, "nuvem.env"), "utf8"));
  }, 120_000);

  it("duas cópias pedidas ao mesmo tempo esperam a vez, mesmo com o cofre ainda por criar", async () => {
    // É o que acontece quando alguém liga a cópia de fora: o vigia recomeça e copia, e o comando copia também.
    const daVez = [{ cofre: "LOCAL", erro: null }, { cofre: "EXTERNO", erro: null }];
    expect(await Promise.all([copiar(nuvem), copiar(nuvem), copiar(nuvem)])).toEqual([daVez, daVez, daVez]);
    // Uma chave só em cada cofre. Com duas, a que não é a do cofre pode ser tentada primeiro, e ele não abre mais.
    for (const cofre of ["fora", "copias/cofre"]) expect(await readdir(join(pasta, cofre, "keys"))).toHaveLength(1);
    expect(await listarCofre(nuvem.externo ?? nuvem.local, nuvem.trabalho)).toHaveLength(3);
    await ensaiar(nuvem);
  }, 120_000);

  it("um cofre com defeito não impede o outro, e o motivo fica anotado", async () => {
    await copiar(nuvem);
    const outraSenha: Nuvem = { ...nuvem, externo: { ...nuvem.local, nome: "EXTERNO", repositorio: join(pasta, "fora"), senha: "uma-senha-bem-diferente-daquela-que-fechou" } };
    const [local, externo] = await copiar(outraSenha);
    expect([local?.erro, externo?.erro]).toEqual([null, expect.stringMatching(/A senha não abre as cópias guardadas fora do servidor/)]);
    const estado = await lerEstadoCopias(nuvem);
    expect([estado.LOCAL.erro, estado.EXTERNO.erro, Date.parse(estado.LOCAL.ultima_em ?? "") > Date.parse(estado.EXTERNO.ultima_em ?? "")]).toEqual([null, externo?.erro, true]);
    // Cópia que perdeu um pedaço lá fora: a lista ainda a mostra, e só o ensaio percebe.
    await rm(join(pasta, "fora/data"), { recursive: true });
    expect(await listarCofre(nuvem.externo ?? nuvem.local, nuvem.trabalho)).toHaveLength(1);
    await expect(ensaiar(nuvem)).rejects.toThrow(/Não foi possível/);
    expect((await lerEstadoCopias(nuvem)).ensaio.erro).toMatch(/Não foi possível/);
  }, 120_000);
});
