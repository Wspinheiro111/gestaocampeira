import { lookup } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import type { LookupFunction } from "node:net";

/** Faixas que não são da internet: a própria máquina, a rede do parque, a rede do provedor e o serviço de metadados da nuvem. */
const INTERNOS = new BlockList();
for (const [rede, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) INTERNOS.addSubnet(rede, bits, "ipv4");
for (const [rede, bits] of [["::", 127], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]] as const) INTERNOS.addSubnet(rede, bits, "ipv6");

export function enderecoInterno(ip: string): boolean {
  const familia = isIP(ip);
  return familia === 0 || INTERNOS.check(ip, familia === 6 ? "ipv6" : "ipv4");
}
/** O que dá para recusar já no cadastro. Um nome que aponta para a rede interna só aparece na hora do envio, em `buscarExterno`. */
export function servidorExterno(hostname: string): boolean {
  const nome = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (isIP(nome)) return !enderecoInterno(nome);
  return nome.includes(".") && !/(?:^|\.)(?:localhost|local|internal|intranet|lan|home|arpa)$/.test(nome);
}

type Resolver = (host: string, responder: (erro: NodeJS.ErrnoException | null, enderecos: { address: string; family: number }[]) => void) => void;
const resolverPadrao: Resolver = (host, responder) => { lookup(host, { all: true }, responder); };

/** Resolve o nome e entrega à conexão o mesmo endereço que foi conferido: trocar o DNS entre a conferência e o envio não adianta. */
export function buscarExterno(resolver: Resolver = resolverPadrao): LookupFunction {
  return (host, opcoes, responder) => resolver(host, (erro, enderecos) => {
    const [primeiro] = enderecos ?? [];
    if (erro || !primeiro) return responder(erro ?? new Error("Servidor não encontrado."), "");
    if (enderecos.some(({ address }) => enderecoInterno(address))) return responder(new Error("O servidor aponta para a rede interna."), "");
    return opcoes.all ? responder(null, enderecos) : responder(null, primeiro.address, primeiro.family);
  });
}

/** POST por HTTPS para um endereço informado por uma entidade. Não segue redirecionamento, que poderia levar para dentro da rede. */
export function enviarParaFora(destino: string, corpo: string, headers: Record<string, string>, prazoMs: number, resolver?: Resolver): Promise<number> {
  return new Promise((resolve, reject) => {
    if (!servidorExterno(new URL(destino).hostname)) return reject(new Error("O servidor aponta para a rede interna."));
    const pedido = request(destino, { method: "POST", headers: { ...headers, "content-length": String(Buffer.byteLength(corpo)) }, lookup: buscarExterno(resolver), signal: AbortSignal.timeout(prazoMs), agent: false }, (resposta) => {
      resposta.destroy();
      resolve(resposta.statusCode ?? 0);
    });
    pedido.on("error", reject);
    pedido.end(corpo);
  });
}
