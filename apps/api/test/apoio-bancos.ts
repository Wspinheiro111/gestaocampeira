import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

type Modelo = { copiar(): Promise<{ url(arquivo: string): string; apagar(): Promise<void> }>; apagar(): Promise<void> };

/** Migrações e seed reais rodam uma vez; cada teste recebe a própria cópia dos bancos já fechados. */
export async function prepararBancos(prefixo: string, bancos: Readonly<Record<string, "vazio" | "demonstracao">>): Promise<Modelo> {
  const origem = await mkdtemp(join(tmpdir(), `${prefixo}-modelo-`));
  const cwd = fileURLToPath(new URL("../../../packages/db/", import.meta.url));
  const rodar = (tarefa: string, arquivo: string) => execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], { cwd, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: pathToFileURL(join(origem, arquivo)).href } });
  for (const [arquivo, conteudo] of Object.entries(bancos)) {
    rodar("migrate", arquivo);
    if (conteudo === "demonstracao") rodar("seed", arquivo);
  }
  return {
    async copiar() {
      const pasta = await mkdtemp(join(tmpdir(), `${prefixo}-`));
      for (const arquivo of await readdir(origem)) await copyFile(join(origem, arquivo), join(pasta, arquivo));
      return { url: (arquivo) => pathToFileURL(join(pasta, arquivo)).href, apagar: () => rm(pasta, { recursive: true, force: true }) };
    },
    apagar: () => rm(origem, { recursive: true, force: true }),
  };
}
