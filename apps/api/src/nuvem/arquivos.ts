import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export const semArquivo = (erro: unknown): boolean => erro instanceof Error && "code" in erro && erro.code === "ENOENT";
export async function lerSeExiste(caminho: string): Promise<string | null> {
  try { return await readFile(caminho, "utf8"); } catch (erro) { if (semArquivo(erro)) return null; throw erro; }
}
/** Troca o arquivo inteiro de uma vez: se o servidor cair no meio, fica o antigo ou o novo, nunca a metade. */
export async function gravar(caminho: string, conteudo: string | Uint8Array): Promise<void> {
  await mkdir(dirname(caminho), { recursive: true });
  const provisorio = join(dirname(caminho), `.${basename(caminho)}.${process.pid}`), arquivo = await open(provisorio, "w", 0o600);
  try { await arquivo.writeFile(conteudo); await arquivo.sync(); } catch (erro) { await rm(provisorio, { force: true }); throw erro; } finally { await arquivo.close(); }
  await rename(provisorio, caminho);
}
export async function somar(caminho: string): Promise<string> {
  const soma = createHash("sha256");
  for await (const parte of createReadStream(caminho)) soma.update(parte);
  return soma.digest("hex");
}
