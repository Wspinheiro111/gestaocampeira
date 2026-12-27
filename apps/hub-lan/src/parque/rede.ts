import { stat } from "node:fs/promises";
import { z } from "zod";
import { enderecoParqueSchema, ipPrivado } from "@gestao-campeira/contracts";
import { DADOS, gravar, lerSeExiste, rodar, tentar } from "./sistema.js";

/*
 * O endereço do parque não pode mudar no meio do rodeio: o que o tablet guarda sem rede fica preso ao endereço em que ele abriu a tela.
 * Mas quem dá o número é o roteador, e ele troca de ideia. Por isso o computador guarda o primeiro número que recebeu em cada rede e continua
 * atendendo nele, além do que o roteador der. O reserva faz o mesmo com o número do computador que ele substitui.
 */
export type Placa = { nome: string; semFio: boolean; ativa: boolean; enderecos: { ip: string; prefixo: number }[] };
export const memoriaRedeSchema = z.strictObject({
  /** Placa que a pessoa escolheu, quando havia mais de uma rede. */
  placa: z.string().nullable(),
  /** O último número oficial em uso, para continuar valendo quando a máquina está sem rede. */
  oficial: z.string().nullable(),
  /** Número oficial em cada rede local, pela faixa dela. */
  manter: z.record(z.string(), z.string()),
  /** Número que este programa acrescentou, e que ele mesmo tira quando a rede muda. */
  acrescentado: z.strictObject({ placa: z.string(), ip: z.string(), prefixo: z.number().int() }).nullable(),
});
export type MemoriaRede = z.infer<typeof memoriaRedeSchema>;
export const SEM_MEMORIA: MemoriaRede = { placa: null, oficial: null, manter: {}, acrescentado: null };
export type Endereco = { placa: Placa; ip: string; prefixo: number; faixa: string; doRoteador: string };

const numero = (ip: string) => ip.split(".").reduce((total, parte) => total * 256 + Number(parte), 0);
const texto = (valor: number) => [24, 16, 8, 0].map((casa) => Math.floor(valor / 2 ** casa) % 256).join(".");
/** A rede a que o número pertence, como `192.168.0.0/24`. */
export function faixa(ip: string, prefixo: number): string { const tamanho = 2 ** (32 - prefixo); return `${texto(Math.floor(numero(ip) / tamanho) * tamanho)}/${prefixo}`; }
export const naFaixa = (ip: string, rede: string): boolean => faixa(ip, Number(rede.split("/")[1])) === rede;
/** Todos os números que um aparelho pode ter na rede. */
export function vizinhos(rede: string): string[] {
  const [base = "", prefixo = "32"] = rede.split("/"), inicio = numero(base), total = 2 ** (32 - Number(prefixo));
  return Array.from({ length: Math.max(0, total - 2) }, (_, i) => texto(inicio + i + 1));
}

/** Rede de máquina virtual, de VPN e a da própria máquina não chegam nos tablets. */
const DE_DENTRO = /^(lo|docker|br-|virbr|veth|vmnet|vboxnet|lxc|lxd|tailscale|zt|wg|tun|tap|ppp)/;
const saidaIpSchema = z.array(z.object({ ifname: z.string().optional(), flags: z.array(z.string()).optional(), addr_info: z.array(z.object({ family: z.string().optional(), local: z.string().optional(), prefixlen: z.number().optional() })).optional() }));
/** Lê a saída de `ip -j addr show`. */
export function lerPlacas(json: string, semFio: ReadonlySet<string>): Placa[] {
  return saidaIpSchema.parse(JSON.parse(json)).flatMap(({ ifname, flags = [], addr_info = [] }) => !ifname || DE_DENTRO.test(ifname) ? [] : [{ nome: ifname, semFio: semFio.has(ifname), ativa: flags.includes("UP") && flags.includes("LOWER_UP"),
    enderecos: addr_info.flatMap(({ family, local, prefixlen }) => family === "inet" && local && prefixlen !== undefined && prefixlen >= 8 && prefixlen <= 30 && ipPrivado(local) ? [{ ip: local, prefixo: prefixlen }] : []) }]);
}
/** Só os números que vieram de fora: o que este programa acrescentou não conta para decidir em que rede ele está. */
export const semAcrescentado = (placas: Placa[], { acrescentado }: MemoriaRede): Placa[] => placas.map((placa) => ({ ...placa, enderecos: placa.enderecos.filter(({ ip }) => !(acrescentado && placa.nome === acrescentado.placa && ip === acrescentado.ip)) }));
/** Placas ligadas a uma rede local, na ordem de preferência: a que a pessoa escolheu, depois o cabo, depois o Wi-Fi. */
export function placasUsaveis(placas: Placa[], memoria: MemoriaRede): Placa[] {
  const peso = (placa: Placa) => placa.nome === memoria.placa ? 0 : placa.semFio ? 2 : 1;
  return semAcrescentado(placas, memoria).filter(({ ativa, enderecos }) => ativa && enderecos.length > 0).sort((a, b) => peso(a) - peso(b));
}
/** O número em que o parque atende agora: o guardado para esta rede ou, na primeira vez, o que o roteador deu. */
export function escolherEndereco(placas: Placa[], memoria: MemoriaRede): Endereco | null {
  const [placa] = placasUsaveis(placas, memoria);
  if (!placa) return null;
  // Placa com mais de um número: o guardado manda, para não trocar de rede por causa da ordem em que o sistema lista.
  const conhecido = placa.enderecos.find(({ ip, prefixo }) => memoria.manter[faixa(ip, prefixo)] !== undefined) ?? placa.enderecos[0];
  if (!conhecido) return null;
  const rede = faixa(conhecido.ip, conhecido.prefixo);
  return { placa, ip: memoria.manter[rede] ?? conhecido.ip, prefixo: conhecido.prefixo, faixa: rede, doRoteador: conhecido.ip };
}
export const lembrar = (memoria: MemoriaRede, { faixa: rede, ip }: Pick<Endereco, "faixa" | "ip">): MemoriaRede => ({ ...memoria, oficial: ip, manter: { ...memoria.manter, [rede]: ip } });
export const comoEndereco = (ip: string): string => enderecoParqueSchema.parse(`https://${ip}`);

const ARQUIVO = `${DADOS}/rede.json`;
export async function lerMemoria(): Promise<MemoriaRede> { const lido = await lerSeExiste(ARQUIVO); return lido === null ? SEM_MEMORIA : memoriaRedeSchema.parse(JSON.parse(lido)); }
export const gravarMemoria = (memoria: MemoriaRede) => gravar(ARQUIVO, `${JSON.stringify(memoria, null, 2)}\n`);
export async function listarPlacas(): Promise<Placa[]> {
  const json = await rodar("ip", ["-j", "addr", "show"]), placas = lerPlacas(json, new Set());
  return Promise.all(placas.map(async (placa) => ({ ...placa, semFio: await stat(`/sys/class/net/${placa.nome}/wireless`).then(() => true, () => false) })));
}

/** Pergunta à rede se alguém já responde por este número. Vale mesmo quando o outro aparelho ignora o ping: quem está na rede responde a quem pertence o número. */
export async function ocupado(placa: string, ip: string): Promise<boolean> {
  await tentar("ip", ["neigh", "del", ip, "dev", placa]);
  const { codigo } = await tentar("ping", ["-c", "2", "-W", "1", "-I", placa, ip]);
  if (codigo === 0) return true;
  const { saida } = await tentar("ip", ["-j", "neigh", "show", ip, "dev", placa]);
  return z.array(z.object({ lladdr: z.string().optional() })).parse(JSON.parse(saida.trim() || "[]")).some(({ lladdr }) => lladdr !== undefined);
}
/** Faz os aparelhos da rede aprenderem onde o número está agora. Perguntar por um vizinho espalha a novidade para todos, sem depender de outro programa. */
async function anunciar(placa: string, ip: string, rede: string): Promise<void> {
  const alvos = vizinhos(rede).filter((alvo) => alvo !== ip), espalhados = new Set([alvos[0], alvos[Math.floor(alvos.length / 2)], alvos.at(-1)].filter((alvo) => alvo !== undefined));
  await Promise.all([...espalhados].map(async (alvo) => { await tentar("ip", ["neigh", "del", alvo, "dev", placa]); await tentar("ping", ["-c", "1", "-W", "1", "-I", ip, alvo]); }));
}
export type RedeAcertada = { endereco: Endereco; memoria: MemoriaRede; /** Outro aparelho está com o número oficial. Até ele sair, este computador só atende no número que o roteador deu. */ conflito: boolean };
/**
 * Deixa a máquina atendendo no número oficial da rede em que ela está. Sem rede nenhuma não mexe em nada: o roteador pode só estar reiniciando,
 * e tirar o número agora derrubaria quem ainda está ligado no mesmo cabo.
 */
export async function acertarRede(memoria: MemoriaRede): Promise<RedeAcertada | null> {
  const placas = await listarPlacas(), endereco = escolherEndereco(placas, memoria);
  if (!endereco) return null;
  const { placa, ip, prefixo, faixa: rede, doRoteador } = endereco, sobra = memoria.acrescentado;
  const nova = { ...lembrar(memoria, endereco), acrescentado: null };
  if (sobra && (sobra.placa !== placa.nome || sobra.ip !== ip)) await tentar("ip", ["addr", "del", `${sobra.ip}/${sobra.prefixo}`, "dev", sobra.placa]);
  if (ip === doRoteador) return { endereco, memoria: nova, conflito: false };
  const comNumero = { ...nova, acrescentado: { placa: placa.nome, ip, prefixo } };
  if (placas.some(({ nome, enderecos }) => nome === placa.nome && enderecos.some((item) => item.ip === ip))) return { endereco, memoria: sobra ? comNumero : nova, conflito: false };
  if (await ocupado(placa.nome, ip)) return { endereco, memoria: nova, conflito: true };
  await rodar("ip", ["addr", "add", `${ip}/${prefixo}`, "dev", placa.nome]);
  await anunciar(placa.nome, ip, rede);
  return { endereco, memoria: comNumero, conflito: false };
}
