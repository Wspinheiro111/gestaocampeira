import { copyFile, mkdir, mkdtemp, open, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { openDatabase } from "@gestao-campeira/db";
import { ErroNuvem } from "./ambiente.js";
import type { Nuvem } from "./ambiente.js";
import { gravar, lerSeExiste, semArquivo } from "./arquivos.js";
import { arrumarCofre, garantirCofre, guardarNoCofre, listarCofre, trazerDoCofre } from "./cofre.js";
import type { Cofre, Guardada } from "./cofre.js";
import { BANCO, CONFIGURACAO, conferirBanco, conferirFoto, fecharInteiro, fotografar, limparDiario } from "./foto.js";
import type { Manifesto } from "./foto.js";
import { migracaoDoPrograma, migrar } from "./migracoes.js";
import { adiantarDiario } from "./restauro.js";
import { umaPorVez } from "./trava.js";

const instante = z.iso.datetime();
const cofreSchema = z.object({ ultima_em: instante.nullable(), arrumado_em: instante.nullable(), erro: z.string().nullable() });
const VAZIO: z.infer<typeof cofreSchema> = { ultima_em: null, arrumado_em: null, erro: null };
const estadoSchema = z.object({
  desde: instante, LOCAL: cofreSchema, EXTERNO: cofreSchema,
  ensaio: z.object({ em: instante.nullable(), foto_em: instante.nullable(), cofre: z.enum(["LOCAL", "EXTERNO"]).nullable(), erro: z.string().nullable() }),
});
export type EstadoCopias = z.infer<typeof estadoSchema>;

const arquivoDoEstado = (nuvem: Nuvem): string => join(nuvem.estado, "copias.json");
export async function lerEstadoCopias(nuvem: Nuvem): Promise<EstadoCopias> {
  const texto = await lerSeExiste(arquivoDoEstado(nuvem));
  return texto === null ? { desde: new Date().toISOString(), LOCAL: VAZIO, EXTERNO: VAZIO, ensaio: { em: null, foto_em: null, cofre: null, erro: null } } : estadoSchema.parse(JSON.parse(texto));
}
async function anotar(nuvem: Nuvem, mudar: (estado: EstadoCopias) => EstadoCopias): Promise<void> {
  await gravar(arquivoDoEstado(nuvem), `${JSON.stringify(mudar(await lerEstadoCopias(nuvem)), null, 2)}\n`);
}
export const cofresDa = (nuvem: Nuvem): Cofre[] => nuvem.externo ? [nuvem.local, nuvem.externo] : [nuvem.local];
const contar = (erro: unknown): string => (erro instanceof Error ? erro.message : String(erro)).slice(0, 500);

/** Pasta de uso único, dentro da área de trabalho. O que uma execução interrompida deixou para trás é apagado depois de um dia. */
async function comPasta<T>(nuvem: Nuvem, nome: string, fazer: (pasta: string) => Promise<T>): Promise<T> {
  await mkdir(nuvem.trabalho, { recursive: true });
  for (const item of await readdir(nuvem.trabalho)) {
    const caminho = join(nuvem.trabalho, item);
    if (/^(foto|ensaio|volta)-/.test(item) && Date.now() - (await stat(caminho)).mtimeMs > 86_400_000) await rm(caminho, { recursive: true, force: true });
  }
  const pasta = await mkdtemp(join(nuvem.trabalho, `${nome}-`));
  try { return await fazer(pasta); } finally { await rm(pasta, { recursive: true, force: true }); }
}

/**
 * O vigia e quem usa o comando mexem nos mesmos cofres. Dois que abrissem juntos um cofre ainda por criar poriam duas chaves nele, e ele não abriria mais.
 * Uma cópia que demora, a primeira para fora, pode levar horas numa internet lenta.
 */
const naVez = <T>(nuvem: Nuvem, fazer: () => Promise<T>): Promise<T> => umaPorVez(join(nuvem.estado, ".trava"), 3 * 3600, fazer);

/** Fotografa a nuvem uma vez e guarda a mesma foto em cada cofre. Um cofre que falha não impede o outro. */
export const copiar = (nuvem: Nuvem): Promise<{ cofre: Cofre["nome"]; erro: string | null }[]> => naVez(nuvem, () =>
  comPasta(nuvem, "foto", async (pasta) => {
    const cofres = cofresDa(nuvem);
    let foto: Manifesto;
    try { foto = await fotografar(nuvem, pasta); }
    catch (erro) {
      const motivo = contar(erro);
      await anotar(nuvem, (estado) => ({ ...estado, ...Object.fromEntries(cofres.map(({ nome }) => [nome, { ...estado[nome], erro: motivo }])) }));
      throw erro;
    }
    const feitos: { cofre: Cofre["nome"]; erro: string | null }[] = [];
    for (const cofre of cofres) {
      let erro: string | null = null, arrumado = false;
      try {
        await garantirCofre(cofre, nuvem.trabalho);
        await guardarNoCofre(cofre, pasta, nuvem.trabalho);
        await anotar(nuvem, (estado) => ({ ...estado, [cofre.nome]: { ...estado[cofre.nome], ultima_em: foto.criada_em, erro: null } }));
        const { arrumado_em } = (await lerEstadoCopias(nuvem))[cofre.nome];
        if (arrumado_em === null || Date.now() - Date.parse(arrumado_em) > 86_400_000) { await arrumarCofre(cofre, nuvem.trabalho); arrumado = true; }
      } catch (falha) { erro = contar(falha); }
      await anotar(nuvem, (estado) => ({ ...estado, [cofre.nome]: { ...estado[cofre.nome], erro, ...(arrumado ? { arrumado_em: new Date().toISOString() } : {}) } }));
      feitos.push({ cofre: cofre.nome, erro });
    }
    return feitos;
  }));

/** Uma cópia só vale depois que alguém a abriu. Todo dia a mais nova é trazida de volta, do cofre de fora quando há um, e conferida inteira. */
export const ensaiar = (nuvem: Nuvem): Promise<Manifesto> => naVez(nuvem, async () => {
  const cofre = nuvem.externo ?? nuvem.local;
  try {
    return await comPasta(nuvem, "ensaio", async (pasta) => {
      const [ultima] = await listarCofre(cofre, nuvem.trabalho);
      if (!ultima) throw new ErroNuvem("Ainda não há cópia para ensaiar a volta.");
      await trazerDoCofre(cofre, ultima, pasta, nuvem.trabalho);
      const foto = await conferirFoto(pasta);
      await anotar(nuvem, (estado) => ({ ...estado, ensaio: { em: new Date().toISOString(), foto_em: foto.criada_em, cofre: cofre.nome, erro: null } }));
      return foto;
    });
  } catch (erro) {
    await anotar(nuvem, (estado) => ({ ...estado, ensaio: { ...estado.ensaio, cofre: cofre.nome, erro: contar(erro) } }));
    throw erro;
  }
});

/** Uma pasta por vez que algo é guardado, com a hora no nome. */
async function novaGuardada(nuvem: Nuvem, sufixo = ""): Promise<string> {
  const guardados = join(dirname(nuvem.banco), "guardados"), pasta = join(guardados, `${new Date().toISOString().replaceAll(/[:.]/g, "-").slice(0, 23)}${sufixo}`);
  await mkdir(guardados, { recursive: true }); await mkdir(pasta);
  return pasta;
}
async function gravarNoDisco(caminho: string): Promise<void> { const aberto = await open(caminho, "r"); try { await aberto.sync(); } finally { await aberto.close(); } }
/** Troca o banco no lugar e guarda o que estava lá, com os arquivos do diário dele. A nuvem precisa estar parada. Devolve onde o antigo ficou. */
async function trocarBanco(nuvem: Nuvem, novo: string): Promise<string | null> {
  let guardado: string | null = null;
  for (const sufixo of ["", "-wal", "-shm"]) {
    try { await stat(`${nuvem.banco}${sufixo}`); } catch (erro) { if (semArquivo(erro)) continue; throw erro; }
    guardado ??= await novaGuardada(nuvem);
    await rename(`${nuvem.banco}${sufixo}`, join(guardado, `${basename(nuvem.banco)}${sufixo}`));
  }
  await limparDiario(novo);
  await rename(novo, nuvem.banco);
  await gravarNoDisco(dirname(nuvem.banco));
  return guardado && join(guardado, basename(nuvem.banco));
}
/** Traz o arquivo para o disco do banco, para a troca final ser um movimento só. */
async function prepararNovo(nuvem: Nuvem, origem: string): Promise<string> {
  await mkdir(dirname(nuvem.banco), { recursive: true });
  const novo = `${nuvem.banco}.novo`;
  await rm(novo, { force: true }); await limparDiario(novo);
  await copyFile(origem, novo);
  return novo;
}
async function atualizarBanco(caminho: string, antes: (cliente: Awaited<ReturnType<typeof openDatabase>>["client"]) => Promise<void> = async () => undefined): Promise<void> {
  const { client, db } = await openDatabase({ url: pathToFileURL(caminho).href });
  try { await antes(client); await migrar(db); } catch (erro) { client.close(); throw erro; }
  if (await conferirBanco(caminho) !== await migracaoDoPrograma()) { client.close(); throw new ErroNuvem("O banco não ficou na versão deste programa."); }
  await fecharInteiro(client, caminho);
  await gravarNoDisco(caminho);
}

export type Volta = { foto: Manifesto; cofre: Cofre["nome"]; guardado: string | null };
/**
 * Põe a nuvem de volta como estava numa cópia. Tudo é conferido e atualizado ao lado, e só então trocado. O banco que estava no lugar não é apagado.
 * `configuracaoEm` serve ao servidor novo, que ainda não tem a configuração antiga.
 */
export async function restaurar(nuvem: Nuvem, { qual, de, configuracaoEm }: { qual: string; de?: Cofre["nome"]; configuracaoEm?: string }): Promise<Volta> {
  const cofres = cofresDa(nuvem).filter(({ nome }) => !de || nome === de);
  if (!cofres.length) throw new ErroNuvem("Não há cópia guardada fora deste servidor. Defina COPIA_EXTERNA, COPIA_CHAVE e COPIA_SEGREDO.");
  let achada: { cofre: Cofre; foto: Guardada } | null = null;
  for (const cofre of cofres) {
    const lista = await listarCofre(cofre, nuvem.trabalho), foto = qual === "ultima" ? lista[0] : lista.find(({ id }) => qual.length >= 8 && id.startsWith(qual));
    if (foto) { achada = { cofre, foto }; break; }
  }
  if (!achada) throw new ErroNuvem(qual === "ultima" ? "Não há nenhuma cópia guardada." : `Não encontrei a cópia ${qual}. Veja a lista com: sudo nuvem copias`);
  const { cofre, foto: guardada } = achada;
  return comPasta(nuvem, "volta", async (pasta) => {
    await trazerDoCofre(cofre, guardada, pasta, nuvem.trabalho);
    const foto = await conferirFoto(pasta);
    if (foto.migracao > await migracaoDoPrograma()) throw new ErroNuvem(`Esta cópia é da versão ${foto.versao}, mais nova que a instalada. Publique aquela versão primeiro.`);
    const novo = await prepararNovo(nuvem, join(pasta, BANCO));
    await atualizarBanco(novo, adiantarDiario);
    if (configuracaoEm) {
      const configuracao = await lerSeExiste(join(pasta, CONFIGURACAO));
      if (configuracao === null) throw new ErroNuvem("Esta cópia não tem a configuração da nuvem.");
      await gravar(configuracaoEm, configuracao);
    }
    return { foto, cofre: cofre.nome, guardado: await trocarBanco(nuvem, novo) };
  });
}

/** Leva o banco à versão deste programa. Antes guarda uma foto ao lado, que `voltarBanco` põe no lugar se a versão nova não ligar. Ficam as três últimas. */
export async function atualizarParaEstaVersao(nuvem: Nuvem): Promise<string | null> {
  let antes: string | null = null;
  if (await existeBanco(nuvem.banco)) {
    const pasta = await novaGuardada(nuvem, "-publicacao"), guardados = dirname(pasta);
    for (const antiga of (await readdir(guardados)).filter((nome) => nome.endsWith("-publicacao")).sort().slice(0, -3)) await rm(join(guardados, antiga), { recursive: true, force: true });
    await fotografar({ banco: nuvem.banco, configuracao: null, versao: nuvem.versao }, pasta);
    antes = join(pasta, BANCO);
  }
  await atualizarBanco(nuvem.banco);
  return antes;
}
const existeBanco = (caminho: string): Promise<boolean> => stat(caminho).then(({ size }) => size > 0, (erro: unknown) => { if (semArquivo(erro)) return false; throw erro; });

/** Desfaz a atualização do banco com a foto tirada antes dela. */
export async function voltarBanco(nuvem: Nuvem, foto: string): Promise<string | null> {
  await conferirBanco(foto);
  return trocarBanco(nuvem, await prepararNovo(nuvem, foto));
}
