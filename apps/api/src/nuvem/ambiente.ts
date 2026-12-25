import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { databaseUrl } from "@gestao-campeira/db";
import { lerEmail } from "../adapters/ambiente.js";
import type { Cofre } from "./cofre.js";

/** Falha que a pessoa entende e resolve. Qualquer outra é defeito, e sai com o registro técnico. */
export class ErroNuvem extends Error {}

const texto = z.string().trim().optional().transform((valor) => valor || undefined);
const ambienteSchema = z.object({
  DATABASE_URL: z.string().startsWith("file:", "A cópia de segurança cuida do banco em arquivo: DATABASE_URL começa com file:"),
  COPIA_DIR: z.string().startsWith("/", "COPIA_DIR é a pasta das cópias neste servidor, com o caminho inteiro."),
  COPIA_SENHA: z.string().min(32, "COPIA_SENHA fecha as cópias e tem 32 caracteres ou mais."),
  COPIA_EXTERNA: texto.refine((valor) => valor === undefined || /^s3:https?:\/\/[^\s/]+\/[^\s/]+(\/\S*)?$/.test(valor), "COPIA_EXTERNA tem o formato s3:https://servidor/balde."),
  COPIA_CHAVE: texto, COPIA_SEGREDO: texto,
  NUVEM_ENV: texto, VERSAO: texto,
  WEB_ORIGIN: z.url(), PUBLIC_API_URL: z.url(),
  VIGIA_EMAIL: texto.refine((valor) => valor === undefined || z.email().safeParse(valor).success, "VIGIA_EMAIL é o e-mail de quem cuida do sistema."),
  VIGIA_SINAL_URL: texto.refine((valor) => valor === undefined || z.url({ protocol: /^https?$/ }).safeParse(valor).success, "VIGIA_SINAL_URL é um endereço https."),
});

/** O que a cópia e o vigia precisam saber, lido das mesmas variáveis da API. */
export function lerNuvem(env: Readonly<Record<string, string | undefined>>) {
  const lido = ambienteSchema.safeParse(env);
  if (!lido.success) throw new ErroNuvem(lido.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("\n"));
  const dados = lido.data, cache = join(dados.COPIA_DIR, "cache");
  const local: Cofre = { nome: "LOCAL", repositorio: join(dados.COPIA_DIR, "cofre"), senha: dados.COPIA_SENHA, cache };
  let externo: Cofre | null = null;
  if (dados.COPIA_EXTERNA) {
    if (!dados.COPIA_CHAVE || !dados.COPIA_SEGREDO) throw new ErroNuvem("Defina COPIA_CHAVE e COPIA_SEGREDO junto com COPIA_EXTERNA.");
    externo = { nome: "EXTERNO", repositorio: dados.COPIA_EXTERNA, senha: dados.COPIA_SENHA, cache, chave: dados.COPIA_CHAVE, segredo: dados.COPIA_SEGREDO };
  }
  return {
    banco: fileURLToPath(new URL(databaseUrl(dados.DATABASE_URL))), configuracao: dados.NUVEM_ENV ?? null, versao: dados.VERSAO ?? "desenvolvimento",
    copias: dados.COPIA_DIR, trabalho: join(dados.COPIA_DIR, "trabalho"), estado: join(dados.COPIA_DIR, "estado"), local, externo,
    portal: new URL(dados.WEB_ORIGIN).origin, api: new URL(dados.PUBLIC_API_URL).origin,
    email: lerEmail(env) ?? null, avisarPara: dados.VIGIA_EMAIL ?? null, sinal: dados.VIGIA_SINAL_URL ?? null,
  };
}
export type Nuvem = ReturnType<typeof lerNuvem>;
