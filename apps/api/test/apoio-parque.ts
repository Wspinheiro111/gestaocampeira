import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { codigos_instalacao, computadores_parque, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { criarSegredos } from "../src/parque/segredos.js";
import type { Banco } from "./apoio-operacao.js";

export const SEGREDO_INSTALACAO = "segredo-de-instalacao-exclusivo-para-teste-automatizado", API_PUBLICA = "https://api.rodeio.example";

/** Pasta com um pacote pequeno e o manifesto dele, no formato que a montagem de verdade gera. */
export async function prepararPacote() {
  const pacoteDir = await mkdtemp(join(tmpdir(), "camp-pacote-")), conteudo = Buffer.from("pacote do parque ".repeat(4_000));
  const manifesto = { versao: "teste-1", sistema: "linux-x64", arquivo: "campeira-parque-teste-1.tar.gz", bytes: conteudo.length, sha256: createHash("sha256").update(conteudo).digest("hex") };
  await writeFile(join(pacoteDir, manifesto.arquivo), conteudo);
  const escrever = (dados: object) => writeFile(join(pacoteDir, "manifesto.json"), JSON.stringify(dados));
  await escrever(manifesto);
  return { config: { segredo: SEGREDO_INSTALACAO, apiPublica: API_PUBLICA, pacoteDir }, manifesto, conteudo, escrever, apagar: () => rm(pacoteDir, { recursive: true, force: true }) };
}

/** Certificados de verdade, feitos com openssl: a raiz do parque, um que não é autoridade e a chave, que nunca pode ser aceita. */
export async function gerarCertificados() {
  const pasta = await mkdtemp(join(tmpdir(), "camp-certificado-"));
  try {
    const gerar = async (nome: string, dias: string, ca: "TRUE" | "FALSE") => {
      execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(pasta, `${nome}.key`), "-out", join(pasta, `${nome}.crt`), "-days", dias, "-subj", `/CN=${nome}`, "-addext", `basicConstraints=critical,CA:${ca}`], { stdio: "pipe" });
      return readFile(join(pasta, `${nome}.crt`), "utf8");
    };
    return { raiz: await gerar("raiz", "30", "TRUE"), outra: await gerar("outra", "30", "TRUE"), folha: await gerar("folha", "30", "FALSE"), chave: await readFile(join(pasta, "raiz.key"), "utf8") };
  } finally { await rm(pasta, { recursive: true, force: true }); }
}

/** Computador já instalado com código, direto no banco: para os testes do que vem depois da instalação. */
export async function cadastrarComputador(db: Banco["db"], tenant_id: string, nome = "Notebook da secretaria") {
  const [patrao] = await db.select({ id: usuarios.id }).from(usuarios).where(and(eq(usuarios.tenant_id, tenant_id), eq(usuarios.role, "PATRAO")));
  if (!patrao) throw new Error("Patrão ausente.");
  const segredos = criarSegredos(SEGREDO_INSTALACAO), codigo_id = v7(), device = v7(), agora = new Date().toISOString();
  await db.insert(codigos_instalacao).values({ id: codigo_id, tenant_id, nome, device_id: device, codigo_hash: segredos.impressao(segredos.codigo(codigo_id)), criado_por: patrao.id, expira_em: new Date(Date.now() + 3_600_000).toISOString(), created_at: agora });
  await db.update(codigos_instalacao).set({ usado_em: agora }).where(eq(codigos_instalacao.id, codigo_id));
  await db.insert(computadores_parque).values({ device_id: device, tenant_id, codigo_id, nome, maquina: "maquina-de-teste", versao: "teste-1", instalado_em: agora });
  return { device, token: segredos.token(tenant_id, device) };
}
