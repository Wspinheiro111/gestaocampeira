import { X509Certificate } from "node:crypto";
import { copyFile, readdir, readlink, rename, rm, stat, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ARQUIVOS, ENTRADA, SERVICOS, UNIDADES, ambienteDoHub, paginaDoParque } from "./configuracao.js";
import type { Configuracao } from "./configuracao.js";
import { criarFolha, criarRaiz, folhaServe, numeroDaRaiz, raizServe } from "./certificado.js";
import type { RedeAcertada } from "./rede.js";
import { comoEndereco } from "./rede.js";
import { ATUAL, CONFIG, DADOS, ErroParque, PROGRAMAS, ROOT, USUARIO, donoCampeira, gravar, lerSeExiste, pasta, rodar, tentar } from "./sistema.js";

type Servico = typeof SERVICOS[number];

/** Avisa antes de mexer em qualquer coisa: descobrir que a porta está tomada com tudo pela metade é bem pior. */
export async function conferirPortas(): Promise<void> {
  const nossas = await Promise.all(SERVICOS.map(async (servico) => (await tentar("systemctl", ["is-active", servico])).codigo === 0));
  if (nossas.some(Boolean)) return;
  const { codigo, saida } = await tentar("ss", ["-Hltnp"]);
  if (codigo !== 0) return;
  for (const linha of saida.split("\n")) {
    const porta = Number(/^\S+\s+\d+\s+\d+\s+\S+:(\d+)\s/.exec(linha)?.[1]);
    if (![80, 443, 3444, 3445].includes(porta)) continue;
    const programa = /users:\(\("([^"]+)"/.exec(linha)?.[1] ?? "outro programa";
    throw new ErroParque(`A porta ${porta} deste computador já está em uso por ${programa}. O computador do parque precisa dela: desligue ou remova esse programa e rode de novo.`);
  }
}

export async function prepararPastas(): Promise<void> {
  if ((await tentar("id", ["-u", USUARIO])).codigo !== 0) await rodar("useradd", ["--system", "--user-group", "--home-dir", DADOS, "--no-create-home", "--shell", "/usr/sbin/nologin", USUARIO]);
  const dono = await donoCampeira();
  await pasta(CONFIG, 0o755); await pasta(`${CONFIG}/tls`, 0o750, { uid: 0, gid: dono.gid });
  await pasta(DADOS, 0o755); await pasta(`${DADOS}/pagina`, 0o755); await pasta(ARQUIVOS.copias, 0o700); await pasta(ARQUIVOS.bancoPasta, 0o700, dono);
}

/**
 * Deixa certificado, página e configuração dos programas de acordo com a rede de agora, e diz quais programas precisam reler. Rodar de novo sem nada ter
 * mudado não toca em arquivo nenhum, e é por isso que o vigia pode passar aqui a cada minuto.
 */
export async function aplicar(configuracao: Configuracao, oficial: string, rede: RedeAcertada | null): Promise<{ raiz: string; reiniciar: Servico[] }> {
  const { gid } = await donoCampeira(), autoridade = await lerSeExiste(ARQUIVOS.autoridade), reiniciar = new Set<Servico>(), endereco = comoEndereco(oficial);
  if (autoridade === null) throw new ErroParque(`Falta a chave ${ARQUIVOS.autoridade}. Gere um código no painel e instale de novo.`);
  const guardada = await lerSeExiste(ARQUIVOS.raiz), raiz = raizServe(guardada, autoridade) ? guardada : await criarRaiz(autoridade);
  await gravar(ARQUIVOS.raiz, raiz);
  const chave = await lerSeExiste(ARQUIVOS.chaveFolha), certificado = await lerSeExiste(ARQUIVOS.folha);
  // O número do roteador só faz falta quando o oficial está com outro aparelho. Fora disso não vale interromper quem está conectado para incluí-lo.
  const precisa = rede?.conflito ? [oficial, rede.endereco.doRoteador] : [oficial];
  if (!folhaServe(chave && certificado ? { chave, certificado } : null, raiz, precisa)) {
    const nova = await criarFolha({ autoridade, raiz, ips: rede ? [oficial, rede.endereco.doRoteador] : [oficial] });
    await gravar(ARQUIVOS.chaveFolha, nova.chave, 0o640, { uid: 0, gid }); await gravar(ARQUIVOS.folha, nova.certificado);
    reiniciar.add("campeira-entrada.service");
  }
  if (await gravar(ARQUIVOS.entrada, ENTRADA)) reiniciar.add("campeira-entrada.service");
  if (await gravar(ARQUIVOS.ambienteHub, ambienteDoHub(configuracao, endereco), 0o600, ROOT)) reiniciar.add("campeira-hub.service");
  await gravar(ARQUIVOS.pagina, paginaDoParque({ endereco, entidade: configuracao.computador.entidade, numero: numeroDaRaiz(raiz) }));
  await gravar(ARQUIVOS.certificadoParaBaixar, new X509Certificate(raiz).raw);
  return { raiz, reiniciar: [...reiniciar] };
}

/** O navegador deste próprio computador também precisa aceitar o parque: é nele que a secretaria costuma trabalhar. */
export async function confiarAqui(raiz: string): Promise<string[]> {
  const avisos: string[] = [], der = new X509Certificate(raiz).raw.toString("base64"), noFirefox = "/etc/firefox/policies/gestao-campeira.crt", regrasFirefox = "/etc/firefox/policies/policies.json";
  if (await gravar("/usr/local/share/ca-certificates/gestao-campeira.crt", raiz)) await rodar("update-ca-certificates", [], { limiteMs: 120_000 });
  for (const navegador of ["/etc/opt/chrome", "/etc/chromium", "/etc/chromium-browser", "/etc/opt/edge"]) await gravar(`${navegador}/policies/managed/gestao-campeira.json`, `${JSON.stringify({ CACertificates: [der] })}\n`);
  await gravar(noFirefox, raiz);
  const lido = await lerSeExiste(regrasFirefox), regras = z.looseObject({ policies: z.looseObject({ Certificates: z.looseObject({ Install: z.array(z.string()).default([]) }).default({ Install: [] }) }).default({ Certificates: { Install: [] } }) });
  try {
    const atual = regras.parse(JSON.parse(lido ?? "{}")), { Certificates: certificados } = atual.policies;
    if (!certificados.Install.includes(noFirefox)) await gravar(regrasFirefox, `${JSON.stringify({ ...atual, policies: { ...atual.policies, Certificates: { ...certificados, Install: [...certificados.Install, noFirefox] } } }, null, 2)}\n`);
  } catch { avisos.push(`As regras do Firefox em ${regrasFirefox} estão em um formato que não reconheci, e não mexi nelas. Neste computador, use o Chrome para o rodeio.`); }
  return avisos;
}

/** Computador que dorme no meio da prova derruba a cancha. A tela pode apagar; a máquina, não. */
export async function naoDormir(): Promise<void> {
  await rodar("systemctl", ["mask", "sleep.target", "suspend.target", "hibernate.target", "hybrid-sleep.target", "suspend-then-hibernate.target"]);
  if (await gravar("/etc/systemd/logind.conf.d/gestao-campeira.conf", "[Login]\nHandleLidSwitch=ignore\nHandleLidSwitchExternalPower=ignore\nHandleLidSwitchDocked=ignore\nIdleAction=ignore\n")) await tentar("systemctl", ["kill", "-s", "HUP", "systemd-logind.service"]);
}
/** Só abre passagem em firewall que já esteja ligado. Ligar ou desligar o dele é decisão de quem cuida da máquina. */
export async function abrirFirewall(): Promise<void> {
  if (!/^Status: active/m.test((await tentar("ufw", ["status"])).saida)) return;
  for (const porta of ["80/tcp", "443/tcp"]) await rodar("ufw", ["allow", porta, "comment", "Gestao Campeira"]);
}

export async function gravarServicos(): Promise<void> {
  const mudou = await Promise.all(Object.entries(UNIDADES).map(([nome, texto]) => gravar(`/etc/systemd/system/${nome}`, texto)));
  if (mudou.some(Boolean)) await rodar("systemctl", ["daemon-reload"]);
}
export const parar = () => rodar("systemctl", ["stop", ...SERVICOS], { limiteMs: 120_000 });
export const reiniciar = (servicos: readonly string[] = SERVICOS) => rodar("systemctl", ["restart", ...servicos], { limiteMs: 180_000 });

export async function versaoLigada(): Promise<string | null> {
  try { return await readlink(ATUAL); } catch (erro) { if (erro instanceof Error && "code" in erro && erro.code === "ENOENT") return null; throw erro; }
}
/** Troca de uma vez: ou vale o programa antigo inteiro, ou o novo inteiro. */
export async function ligarVersao(destino: string): Promise<void> {
  const provisorio = `${ATUAL}.novo`;
  await rm(provisorio, { force: true }); await symlink(destino, provisorio); await rename(provisorio, ATUAL);
  await rm("/usr/local/bin/campeira", { force: true }); await symlink(`${ATUAL}/campeira`, "/usr/local/bin/campeira");
}
/** Guarda a versão de agora e a anterior, para poder voltar. O resto só ocupa disco. */
export async function limparVersoes(manter: readonly (string | null)[]): Promise<void> {
  const versoes = join(PROGRAMAS, "versoes");
  for (const nome of await readdir(versoes)) { const caminho = join(versoes, nome); if (!manter.includes(caminho)) await rm(caminho, { recursive: true, force: true }); }
}

const PARTES_DO_BANCO = ["", "-wal", "-shm"];
const existe = (caminho: string) => stat(caminho).then(() => true, () => false);
/** Cópia fiel, com o Hub desligado. Nenhuma cópia é apagada por este programa. */
export async function copiarBanco(motivo: string): Promise<string | null> {
  if (!await existe(ARQUIVOS.banco)) return null;
  const destino = join(ARQUIVOS.copias, `${new Date().toISOString().replace(/[:.]/g, "-")}-${motivo}`);
  await pasta(destino, 0o700);
  for (const parte of PARTES_DO_BANCO) if (await existe(ARQUIVOS.banco + parte)) await copyFile(ARQUIVOS.banco + parte, join(destino, `hub.db${parte}`));
  await rodar("sync", ["-f", destino]);
  return destino;
}
export async function voltarBanco(copia: string): Promise<void> {
  const dono = await donoCampeira();
  for (const parte of PARTES_DO_BANCO) {
    const origem = join(copia, `hub.db${parte}`), alvo = ARQUIVOS.banco + parte;
    if (await existe(origem)) { await copyFile(origem, alvo); await rodar("chown", [`${dono.uid}:${dono.gid}`, alvo]); } else await rm(alvo, { force: true });
  }
}
/** Deixa o lugar vazio para um banco novo, depois de a cópia estar guardada. */
export async function esvaziarBanco(copia: string): Promise<void> {
  if (!await existe(join(copia, "hub.db"))) throw new Error("A cópia do banco não foi encontrada; nada foi apagado.");
  for (const parte of PARTES_DO_BANCO) if (await existe(ARQUIVOS.banco + parte)) await unlink(ARQUIVOS.banco + parte);
}
