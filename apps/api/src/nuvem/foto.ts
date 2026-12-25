import { copyFile, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { openDatabase } from "@gestao-campeira/db";
import { ErroNuvem } from "./ambiente.js";
import { semArquivo, somar } from "./arquivos.js";
import { migracaoDoBanco } from "./migracoes.js";

/** Cada cópia é uma pasta com o banco inteiro, a configuração da nuvem e este papel, que diz o que tem de estar lá dentro. */
const manifestoSchema = z.strictObject({
  formato: z.literal(1), criada_em: z.iso.datetime(), versao: z.string(), migracao: z.number().int(),
  banco: z.strictObject({ sha256: z.string().length(64), bytes: z.number().int().positive() }), configuracao: z.boolean(),
});
export type Manifesto = z.infer<typeof manifestoSchema>;
export const BANCO = "nuvem.db", CONFIGURACAO = "nuvem.env", MANIFESTO = "manifesto.json";

/**
 * Passa para o arquivo do banco tudo o que ainda estava no diário dele, para o arquivo sozinho valer por inteiro. Fechar a conexão não faz isso: o que
 * foi gravado por último ficaria no arquivo ao lado, e se perderia ao mover só o banco.
 */
export async function fecharInteiro(client: Awaited<ReturnType<typeof openDatabase>>["client"], caminho: string): Promise<void> {
  try {
    const { rows: [resultado] } = await client.execute("PRAGMA wal_checkpoint(TRUNCATE)");
    if (Number(resultado?.[0]) !== 0) throw new Error("O banco está em uso e não pode ser fechado por inteiro.");
  } finally { client.close(); }
  if ((await stat(`${caminho}-wal`).catch((erro: unknown) => { if (semArquivo(erro)) return null; throw erro; }))?.size) throw new Error("O diário do banco não foi esvaziado.");
}
/** Os arquivos ao lado, já vazios, de um banco que ninguém mais tem aberto. Nunca no banco da nuvem no ar. */
export async function limparDiario(caminho: string): Promise<void> { for (const sufixo of ["-wal", "-shm"]) await rm(`${caminho}${sufixo}`, { force: true }); }

/** Abre o banco e pergunta ao SQLite se ele está inteiro. Banco quebrado ou vazio não serve de cópia nem volta para o ar. */
export async function conferirBanco(caminho: string): Promise<number> {
  await stat(caminho);
  const { client } = await openDatabase({ url: pathToFileURL(caminho).href });
  try {
    const { rows: inteiro } = await client.execute("PRAGMA integrity_check");
    if (inteiro.length !== 1 || inteiro[0]?.[0] !== "ok") throw new ErroNuvem(`O banco está danificado: ${String(inteiro[0]?.[0]).slice(0, 200)}`);
    const { rows: [solta] } = await client.execute("PRAGMA foreign_key_check");
    if (solta) throw new ErroNuvem(`O banco tem registro sem par na tabela ${String(solta[0])}.`);
    const migracao = await migracaoDoBanco(client);
    if (migracao === null) throw new ErroNuvem("O banco está vazio.");
    return migracao;
  } finally { client.close(); }
}

/** Fotografa o banco com a nuvem no ar. O SQLite escreve um arquivo novo com um instante só, sem parar quem está gravando. */
export async function fotografar({ banco, configuracao, versao }: { banco: string; configuracao: string | null; versao: string }, pasta: string): Promise<Manifesto> {
  const destino = join(pasta, BANCO), criada_em = new Date().toISOString();
  await stat(banco);
  const { client } = await openDatabase({ url: pathToFileURL(banco).href });
  try { await client.execute({ sql: "VACUUM INTO ?", args: [destino] }); } finally { client.close(); }
  const migracao = await conferirBanco(destino), conferido = await openDatabase({ url: pathToFileURL(destino).href });
  await fecharInteiro(conferido.client, destino); await limparDiario(destino);
  if (configuracao) await copyFile(configuracao, join(pasta, CONFIGURACAO));
  const manifesto: Manifesto = { formato: 1, criada_em, versao, migracao, banco: { sha256: await somar(destino), bytes: (await stat(destino)).size }, configuracao: configuracao !== null };
  await writeFile(join(pasta, MANIFESTO), `${JSON.stringify(manifesto, null, 2)}\n`);
  return manifesto;
}

/** Confere uma cópia trazida do cofre: o que saiu de lá é, byte por byte, o que entrou, e abre como banco inteiro. */
export async function conferirFoto(pasta: string): Promise<Manifesto> {
  const lido = manifestoSchema.safeParse(JSON.parse(await readFile(join(pasta, MANIFESTO), "utf8"))), banco = join(pasta, BANCO);
  if (!lido.success) throw new ErroNuvem("Esta cópia não é da nuvem do Gestão Campeira, ou é de uma versão que este programa não conhece.");
  const { data: manifesto } = lido;
  if (await somar(banco) !== manifesto.banco.sha256) throw new ErroNuvem("O banco desta cópia não é o mesmo que foi guardado.");
  if (manifesto.configuracao) await stat(join(pasta, CONFIGURACAO));
  if (await conferirBanco(banco) !== manifesto.migracao) throw new ErroNuvem("O banco desta cópia não é da versão anotada nela.");
  return manifesto;
}
