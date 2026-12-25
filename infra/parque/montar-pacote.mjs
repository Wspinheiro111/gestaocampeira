/*
 * Monta o pacote que a nuvem entrega ao computador do parque: os programas do rodeio, as telas, o Node e o Caddy, em um arquivo só.
 * No parque a internet pode ser um celular, então nada é baixado nem compilado lá: a máquina só abre este arquivo e liga.
 *
 *   NEXT_PUBLIC_CLOUD_API_URL=https://api... NEXT_PUBLIC_PORTAL_URL=https://... pnpm pacote:parque [--saida pasta] [--refazer]
 *
 * A pasta de saída é a que vai em PARQUE_PACOTE_DIR na nuvem.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
/** Versões fixadas com a conta que o próprio projeto publica. Trocar uma versão é trocar as duas coisas juntas. */
const NODE = { nome: "node-v22.24.0-linux-x64", url: "https://nodejs.org/dist/v22.24.0/node-v22.24.0-linux-x64.tar.gz", conta: "sha256", valor: "041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463" };
const CADDY = { nome: "caddy-2.11.9", url: "https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_linux_amd64.tar.gz", conta: "sha512", valor: "0e85544340290a16ce4bfb76fe7d65e9de1bf3a6e67f5ccfff30b30d27ea4c73e078077b7bf3e58ae60b6b12e44327705287059c775bca5782e8ee85ea7edd75" };
/** O que o programa do rodeio usa. As telas vão compiladas, à parte. */
const DO_PROGRAMA = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json", "patches/", "apps/hub-lan/", "apps/api/", "packages/"];
const FORA = [/(^|\/)teste?\//, /(^|\/)vitest\.config\./, /^docs\//, /^validation\//, /^\.github\//, /\.md$/];

class Aviso extends Error {}
const { values: opcoes } = parseArgs({ options: { saida: { type: "string" }, refazer: { type: "boolean" } } });
const passo = (texto) => { console.log(`> ${texto}`); };

function rodar(programa, argumentos, { em = REPO, ambiente = {}, capturar = false } = {}) {
  const { status, error, stdout } = spawnSync(programa, argumentos, { cwd: em, env: { ...process.env, ...ambiente }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", capturar ? "pipe" : "inherit", "inherit"] });
  if (error || status !== 0) throw new Error(`${programa} ${argumentos.slice(0, 3).join(" ")} terminou com ${error?.message ?? status}.`);
  return stdout ?? "";
}
async function conta(caminho, tipo) {
  const soma = createHash(tipo);
  for await (const parte of createReadStream(caminho)) soma.update(parte);
  return soma.digest("hex");
}
/** Uma origem pública, como ela será escrita dentro das telas. Endereço errado aqui só apareceria no dia do rodeio. */
function origem(nome) {
  const valor = process.env[nome];
  if (!valor) throw new Aviso(`Falta ${nome}: as telas do parque são compiladas com esse endereço.`);
  const url = new URL(valor), local = ["localhost", "127.0.0.1"].includes(url.hostname);
  if (valor !== url.origin || (url.protocol !== "https:" && !(local && url.protocol === "http:"))) throw new Aviso(`${nome} precisa ser um endereço https, sem nada depois do domínio.`);
  return valor;
}
async function baixar({ nome, url, conta: tipo, valor }) {
  const guardados = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "campeira-parque"), caminho = join(guardados, `${nome}.tar.gz`);
  await mkdir(guardados, { recursive: true });
  if (await conta(caminho, tipo).catch(() => null) !== valor) {
    const parte = `${caminho}.${process.pid}`;
    try {
      rodar("curl", ["-fsSL", "--retry", "4", "--retry-all-errors", "-o", parte, url]);
      const veio = await conta(parte, tipo);
      if (veio !== valor) throw new Error(`${url} não é o arquivo esperado: a conta ${tipo} deu ${veio}.`);
      await rename(parte, caminho);
    } finally { await rm(parte, { force: true }); }
  }
  return caminho;
}
async function copiar(arquivos, destino) {
  for (const arquivo of arquivos) { const alvo = join(destino, arquivo); await mkdir(dirname(alvo), { recursive: true }); await copyFile(join(REPO, arquivo), alvo); }
}

async function montar() {
  if (process.platform !== "linux" || process.arch !== "x64") throw new Aviso("O pacote do parque é montado em Linux de 64 bits, igual ao computador que vai recebê-lo.");
  const telas = { NEXT_PUBLIC_CLOUD_API_URL: origem("NEXT_PUBLIC_CLOUD_API_URL"), NEXT_PUBLIC_PORTAL_URL: origem("NEXT_PUBLIC_PORTAL_URL") }, saida = resolve(REPO, opcoes.saida ?? "dist/parque");

  // Só o que está no repositório ou pronto para entrar nele: senha em .env, banco de teste e sobra de compilação ficam de fora por construção.
  const existe = (arquivo) => stat(join(REPO, arquivo)).then((item) => item.isFile(), () => false);
  const listados = [...new Set(rodar("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { capturar: true }).split("\0"))].filter((arquivo) => arquivo && !FORA.some((regra) => regra.test(arquivo))).sort();
  const arquivos = []; for (const arquivo of listados) if (await existe(arquivo)) arquivos.push(arquivo);
  const soma = createHash("sha256").update(JSON.stringify([telas, NODE.valor, CADDY.valor]));
  for (const arquivo of arquivos) soma.update(`\0${arquivo}\0`).update(await readFile(join(REPO, arquivo)));
  const data = rodar("git", ["show", "-s", "--format=%cd", "--date=format:%Y.%m.%d", "HEAD"], { capturar: true }).trim(), versao = `${data}-${soma.digest("hex").slice(0, 10)}`;
  const arquivo = `campeira-parque-${versao}.tar.gz`, manifesto = join(saida, "manifesto.json");

  const pronto = await readFile(manifesto, "utf8").then(JSON.parse, () => null);
  if (!opcoes.refazer && pronto?.versao === versao && await conta(join(saida, arquivo), "sha256").catch(() => null) === pronto.sha256) { console.log(`O pacote ${versao} já está pronto em ${saida}.`); return; }

  const oficina = await mkdtemp(join(tmpdir(), "campeira-pacote-"));
  try {
    const obra = join(oficina, "obra"), pacote = join(oficina, "pacote"), app = join(pacote, "app");
    passo(`Compilando as telas da versão ${versao}`);
    await copiar(arquivos, obra);
    rodar("pnpm", ["install", "--frozen-lockfile", "--filter", "@gestao-campeira/web..."], { em: obra, ambiente: { CI: "true", NODE_ENV: "development" } });
    rodar("pnpm", ["--filter", "@gestao-campeira/web", "build"], { em: obra, ambiente: { ...telas, NODE_ENV: "production", NEXT_PUBLIC_HUB_API_URL: "mesma-origem", TELAS_EM_PACOTE: "1", NEXT_TELEMETRY_DISABLED: "1" } });
    const web = join(obra, "apps/web");
    // O Next deixa de fora o que normalmente ficaria em outro servidor. No parque não há outro.
    await cp(join(web, ".next/standalone"), join(pacote, "telas"), { recursive: true, verbatimSymlinks: true });
    await cp(join(web, ".next/static"), join(pacote, "telas/apps/web/.next/static"), { recursive: true });
    await cp(join(web, "public"), join(pacote, "telas/apps/web/public"), { recursive: true });

    passo("Juntando o programa do rodeio");
    await copiar(arquivos.filter((item) => DO_PROGRAMA.some((inicio) => item === inicio || (inicio.endsWith("/") && item.startsWith(inicio)))), app);
    rodar("pnpm", ["install", "--prod", "--frozen-lockfile", "--filter", "@gestao-campeira/hub-lan..."], { em: app, ambiente: { CI: "true" } });

    passo("Juntando o Node e o Caddy");
    const nodeBaixado = await baixar(NODE), caddyBaixado = await baixar(CADDY);
    await mkdir(join(pacote, "node")); await mkdir(join(pacote, "caddy"));
    rodar("tar", ["-xzf", nodeBaixado, "-C", join(pacote, "node"), "--strip-components=1", `${NODE.nome}/bin/node`, `${NODE.nome}/LICENSE`]);
    rodar("tar", ["-xzf", caddyBaixado, "-C", join(pacote, "caddy"), "caddy", "LICENSE"]);
    await copyFile(join(REPO, "infra/parque/campeira"), join(pacote, "campeira")); await chmod(join(pacote, "campeira"), 0o755);
    await writeFile(join(pacote, "versao"), `${versao}\n`);

    passo("Fechando o pacote");
    await mkdir(saida, { recursive: true });
    const novo = join(saida, `.${arquivo}.${process.pid}`);
    try {
      rodar("tar", ["--sort=name", `--mtime=@${rodar("git", ["show", "-s", "--format=%ct", "HEAD"], { capturar: true }).trim()}`, "--owner=0", "--group=0", "--numeric-owner", "--mode=u+rwX,go+rX,go-w", "--hard-dereference", "-I", "gzip -n -9", "-cf", novo, "-C", pacote, "."]);
      const { size: bytes } = await stat(novo), sha256 = await conta(novo, "sha256");
      await rename(novo, join(saida, arquivo));
      // O manifesto entra por último e de uma vez: a nuvem nunca lê um que aponte para pacote pela metade.
      const provisorio = `${manifesto}.${process.pid}`;
      await writeFile(provisorio, `${JSON.stringify({ versao, sistema: "linux-x64", arquivo, bytes, sha256 }, null, 2)}\n`); await rename(provisorio, manifesto);
      // O anterior fica: uma nuvem ligada segue entregando o que leu ao subir, até ser religada.
      for (const antigo of await readdir(saida)) if (/^campeira-parque-.*\.tar\.gz$/.test(antigo) && ![arquivo, pronto?.arquivo].includes(antigo)) await rm(join(saida, antigo));
      console.log(`Pacote ${versao} pronto em ${saida}, com ${Math.round(bytes / 1024 ** 2)} MB.`);
    } finally { await rm(novo, { force: true }); }
  } finally { await rm(oficina, { recursive: true, force: true }); }
}

try { await montar(); }
catch (erro) { console.error(erro instanceof Aviso ? erro.message : erro); process.exitCode = 1; }
