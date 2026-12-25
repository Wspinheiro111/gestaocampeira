import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { z } from "zod";
import { ErroNuvem } from "./ambiente.js";

/*
 * As cópias ficam em cofres do restic: cada uma vai cifrada antes de sair daqui, só o que mudou ocupa espaço, e uma senha só abre tudo. Um cofre mora
 * neste servidor, para voltar depressa. O outro mora fora, para quando o servidor se perder.
 */
export type Cofre = { nome: "LOCAL" | "EXTERNO"; repositorio: string; senha: string; cache: string; chave?: string; segredo?: string };
export type Guardada = { id: string; em: string; pasta: string };

const MAQUINA = "campeira-nuvem", MINUTO = 60_000;
/** Quinze em quinze minutos nas últimas 6 horas, uma por hora em 2 dias e uma por dia em 35. */
const PRAZOS = ["--keep-within", "6h", "--keep-within-hourly", "2d", "--keep-within-daily", "35d"];
const SEM_COFRE = 10, OCUPADO = 11, SENHA_ERRADA = 12;

type Execucao = { codigo: number; saida: string; erro: string };
/** Senha e chave vão pelo ambiente do restic, que só recebe o necessário, e nunca na linha de comando, que qualquer programa do servidor enxerga. */
function restic(cofre: Cofre, argumentos: string[], limiteMs: number, trabalho: string): Promise<Execucao> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: trabalho, TMPDIR: trabalho, RESTIC_REPOSITORY: cofre.repositorio, RESTIC_PASSWORD: cofre.senha, RESTIC_CACHE_DIR: cofre.cache };
  if (cofre.chave && cofre.segredo) { env.AWS_ACCESS_KEY_ID = cofre.chave; env.AWS_SECRET_ACCESS_KEY = cofre.segredo; }
  if (process.env.RESTIC_CACERT) env.RESTIC_CACERT = process.env.RESTIC_CACERT;
  return new Promise((resolver, rejeitar) => {
    const processo = execFile("restic", ["--retry-lock", "5m", ...argumentos], { env, timeout: limiteMs, maxBuffer: 64 * 1024 * 1024 }, (falha, saida, erro) => {
      if (falha?.code === "ENOENT") { rejeitar(new ErroNuvem("O programa restic, que guarda as cópias, não está instalado.")); return; }
      resolver({ codigo: falha === null ? 0 : processo.exitCode ?? 1, saida, erro: falha?.killed ? `passou de ${Math.round(limiteMs / MINUTO)} minutos` : erro });
    });
  });
}
const ONDE = { LOCAL: "neste servidor", EXTERNO: "fora do servidor" } as const;
function recusar(cofre: Cofre, fazendo: string, { codigo, erro, saida }: Execucao): never {
  const lugar = ONDE[cofre.nome];
  if (codigo === SENHA_ERRADA) throw new ErroNuvem(`A senha não abre as cópias guardadas ${lugar}. COPIA_SENHA tem de ser a mesma de quando elas começaram.`);
  if (codigo === OCUPADO) throw new ErroNuvem(`As cópias guardadas ${lugar} estão ocupadas por outra tarefa.`);
  // O restic conta a falha de rede e de permissão em inglês, na última linha.
  throw new ErroNuvem(`Não foi possível ${fazendo} ${lugar}: ${(erro || saida).trim().split("\n").at(-1)?.slice(0, 300) || `código ${codigo}`}`);
}

/** Abre o cofre. Na primeira vez ele ainda não existe e é criado. */
export async function garantirCofre(cofre: Cofre, trabalho: string): Promise<void> {
  await mkdir(trabalho, { recursive: true }); await mkdir(cofre.cache, { recursive: true });
  const aberto = await restic(cofre, ["cat", "config"], 5 * MINUTO, trabalho);
  if (aberto.codigo === 0) return;
  if (aberto.codigo !== SEM_COFRE) recusar(cofre, "abrir as cópias", aberto);
  const criado = await restic(cofre, ["init"], 5 * MINUTO, trabalho);
  if (criado.codigo !== 0) recusar(cofre, "começar a guardar cópias", criado);
}
export async function guardarNoCofre(cofre: Cofre, pasta: string, trabalho: string): Promise<string> {
  const feito = await restic(cofre, ["backup", "--json", "--quiet", "--host", MAQUINA, "--group-by", "host", pasta], 60 * MINUTO, trabalho);
  if (feito.codigo !== 0) recusar(cofre, "guardar a cópia", feito);
  for (const linha of feito.saida.trim().split("\n").reverse()) {
    const resumo = z.object({ message_type: z.literal("summary"), snapshot_id: z.string().min(8) }).safeParse(JSON.parse(linha));
    if (resumo.success) return resumo.data.snapshot_id;
  }
  throw new Error("O restic não informou a cópia que guardou.");
}
/** As cópias do cofre, da mais nova para a mais antiga. */
export async function listarCofre(cofre: Cofre, trabalho: string): Promise<Guardada[]> {
  const lista = await restic(cofre, ["snapshots", "--json", "--no-lock", "--host", MAQUINA], 5 * MINUTO, trabalho);
  if (lista.codigo === SEM_COFRE) return [];
  if (lista.codigo !== 0) recusar(cofre, "listar as cópias", lista);
  return z.array(z.object({ id: z.string(), time: z.string(), paths: z.tuple([z.string()]) })).parse(JSON.parse(lista.saida))
    .map(({ id, time, paths: [pasta] }) => ({ id, em: new Date(time).toISOString(), pasta })).sort((a, b) => b.em.localeCompare(a.em));
}
export async function trazerDoCofre(cofre: Cofre, { id, pasta }: Guardada, destino: string, trabalho: string): Promise<void> {
  const feito = await restic(cofre, ["restore", "--quiet", "--no-lock", `${id}:${pasta}`, "--target", destino], 60 * MINUTO, trabalho);
  if (feito.codigo !== 0) recusar(cofre, "trazer a cópia guardada", feito);
}
/** Uma vez por dia: tira do cofre as cópias que passaram do prazo e confere se o que ficou está inteiro. */
export async function arrumarCofre(cofre: Cofre, trabalho: string): Promise<void> {
  // Uma cópia cortada no meio deixa a trava dela para trás. Só sai a trava de quem já não existe.
  const destravado = await restic(cofre, ["unlock", "--quiet"], 5 * MINUTO, trabalho);
  if (destravado.codigo !== 0) recusar(cofre, "destravar as cópias", destravado);
  const limpo = await restic(cofre, ["forget", "--quiet", "--host", MAQUINA, "--group-by", "host", ...PRAZOS, "--prune"], 60 * MINUTO, trabalho);
  if (limpo.codigo !== 0) recusar(cofre, "arrumar as cópias", limpo);
  const conferido = await restic(cofre, ["check", "--quiet"], 60 * MINUTO, trabalho);
  if (conferido.codigo !== 0) recusar(cofre, "conferir as cópias", conferido);
}
