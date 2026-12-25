import { execFile } from "node:child_process";
import { chmod, chown, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** Onde cada coisa mora no computador do parque. */
export const CONFIG = "/etc/campeira", DADOS = "/var/lib/campeira", PROGRAMAS = "/opt/campeira", ATUAL = `${PROGRAMAS}/atual`;
export const USUARIO = "campeira", PORTA_HUB = 3444, PORTA_TELAS = 3445;

/** Falha que a pessoa entende e resolve. Qualquer outra é defeito, e sai com o registro técnico. */
export class ErroParque extends Error {}

export type Execucao = { codigo: number; saida: string; erro: string };
/** Roda um programa do sistema e devolve o que ele disse, tenha dado certo ou não. Programa que não existe volta com o código 127, como no terminal. */
export function tentar(programa: string, argumentos: string[], { limiteMs = 30_000, entrada }: { limiteMs?: number; entrada?: string } = {}): Promise<Execucao> {
  return new Promise((resolver) => {
    const processo = execFile(programa, argumentos, { timeout: limiteMs, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } }, (falha, saida, erro) => {
      resolver({ codigo: falha === null ? 0 : falha.code === "ENOENT" ? 127 : processo.exitCode ?? 1, saida, erro });
    });
    if (entrada !== undefined) processo.stdin?.end(entrada);
  });
}
export async function rodar(programa: string, argumentos: string[], opcoes?: { limiteMs?: number; entrada?: string }): Promise<string> {
  const { codigo, saida, erro } = await tentar(programa, argumentos, opcoes);
  if (codigo !== 0) throw new Error(`${programa} ${argumentos.join(" ")} terminou com ${codigo}: ${(erro || saida).trim().slice(-600)}`);
  return saida;
}

export async function lerSeExiste(caminho: string): Promise<string | null> {
  try { return await readFile(caminho, "utf8"); }
  catch (erro) { if (erro instanceof Error && "code" in erro && erro.code === "ENOENT") return null; throw erro; }
}
export type Dono = { uid: number; gid: number };
export const ROOT: Dono = { uid: 0, gid: 0 };
export async function pasta(caminho: string, modo: number, dono: Dono = ROOT): Promise<void> {
  await mkdir(caminho, { recursive: true }); await chmod(caminho, modo); await chown(caminho, dono.uid, dono.gid);
}
/**
 * Troca o arquivo inteiro de uma vez: se a luz cair no meio, fica o antigo ou o novo, nunca a metade. Devolve se algo mudou,
 * para só reiniciar o programa que precisa.
 */
export async function gravar(caminho: string, conteudo: string | Uint8Array, modo = 0o644, dono: Dono = ROOT): Promise<boolean> {
  const novo = Buffer.from(conteudo);
  let igual = false;
  try { igual = (await readFile(caminho)).equals(novo); } catch (erro) { if (!(erro instanceof Error && "code" in erro && erro.code === "ENOENT")) throw erro; }
  if (igual) { await chmod(caminho, modo); await chown(caminho, dono.uid, dono.gid); return false; }
  await mkdir(dirname(caminho), { recursive: true });
  const provisorio = join(dirname(caminho), `.${basename(caminho)}.${process.pid}`), arquivo = await open(provisorio, "w", 0o600);
  try { await arquivo.writeFile(novo); await arquivo.chmod(modo); await arquivo.chown(dono.uid, dono.gid); await arquivo.sync(); } catch (erro) { await rm(provisorio, { force: true }); throw erro; } finally { await arquivo.close(); }
  await rename(provisorio, caminho);
  return true;
}
export async function donoCampeira(): Promise<Dono> {
  const [uid, gid] = await Promise.all([rodar("id", ["-u", USUARIO]), rodar("id", ["-g", USUARIO])]);
  return { uid: Number(uid), gid: Number(gid) };
}
export const esperar = (ms: number): Promise<void> => new Promise((resolver) => { setTimeout(resolver, ms); });

const TRAVA = "/run/campeira.trava";
/** Uma coisa por vez: o vigia passa a cada minuto e não pode mexer na rede no meio de uma instalação. Devolve nulo quando desistiu de esperar. */
export async function comTrava<T>(esperaMs: number, fazer: () => Promise<T>): Promise<{ resultado: T } | null> {
  for (const limite = Date.now() + esperaMs; ;) {
    try { await writeFile(TRAVA, String(process.pid), { flag: "wx" }); break; }
    catch (erro) {
      if (!(erro instanceof Error && "code" in erro && erro.code === "EEXIST")) throw erro;
      const dono = Number(await lerSeExiste(TRAVA));
      // Quem travou morreu no caminho: a trava é de ninguém. Vazia, quem travou ainda está escrevendo.
      if (dono && await lerSeExiste(`/proc/${dono}/cmdline`) === null) { await rm(TRAVA, { force: true }); continue; }
      if (Date.now() >= limite) return null;
      await esperar(500);
    }
  }
  try { return { resultado: await fazer() }; } finally { await rm(TRAVA, { force: true }); }
}
