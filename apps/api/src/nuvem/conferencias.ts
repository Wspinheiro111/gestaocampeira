import { statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { connect } from "node:tls";
import type { Nuvem } from "./ambiente.js";
import type { EstadoCopias } from "./copia.js";
import { quando } from "./vigia-regras.js";
import type { Conferencia, Item } from "./vigia-regras.js";

const HORA = 3_600_000, ESPERA_MS = 10_000;
/** A cópia é de 15 em 15 minutos e o ensaio é diário. Passar disto não é atraso, é defeito. */
const COPIA_VELHA_MS = 3 * HORA, ENSAIO_VELHO_MS = 50 * HORA;
const GIGA = 1024 ** 3;

const contar = (erro: unknown): string => {
  const causa = erro instanceof Error && erro.cause instanceof Error ? erro.cause : erro;
  return causa instanceof Error ? causa.message : String(causa);
};
/** Pergunta pelo endereço que as pessoas usam, e não por dentro do servidor: domínio, certificado e porta também precisam estar de pé. */
async function abrir(item: Item, url: string, conferir: (resposta: Response) => Promise<boolean>): Promise<Conferencia> {
  try {
    const resposta = await fetch(url, { signal: AbortSignal.timeout(ESPERA_MS), headers: { "user-agent": "vigia-campeira" } });
    if (await conferir(resposta)) return { item, ok: true };
    return { item, ok: false, detalhe: `${url} respondeu ${resposta.status}.` };
  } catch (erro) { return { item, ok: false, detalhe: `${url} não respondeu: ${contar(erro)}.` }; }
}

function prazoDoCertificado(origem: string): Promise<{ de: number; ate: number }> {
  const { hostname, port } = new URL(origem);
  return new Promise((resolver, rejeitar) => {
    const ligacao = connect({ host: hostname, port: Number(port || 443), servername: hostname, timeout: ESPERA_MS }, () => {
      const { valid_from, valid_to } = ligacao.getPeerCertificate();
      ligacao.end();
      resolver({ de: Date.parse(valid_from), ate: Date.parse(valid_to) });
    });
    ligacao.on("timeout", () => ligacao.destroy(new Error("demorou demais")));
    ligacao.on("error", rejeitar);
  });
}
/** O Caddy renova quando falta um terço do prazo. Chegar a um quinto quer dizer que ele tentou por dias e não conseguiu. */
async function conferirCertificado(origem: string): Promise<Conferencia[]> {
  if (!origem.startsWith("https:")) return [];
  try {
    const { de, ate } = await prazoDoCertificado(origem);
    if (ate - Date.now() >= (ate - de) / 5) return [{ item: "CERTIFICADO", ok: true }];
    return [{ item: "CERTIFICADO", ok: false, detalhe: `O certificado de ${new URL(origem).hostname} vence em ${quando(new Date(ate).toISOString())}.` }];
  } catch { return []; } // Sem conexão não há prazo para ler, e quem conta isso é a conferência do endereço.
}

async function conferirDisco(pastas: readonly string[]): Promise<Conferencia> {
  for (const pasta of pastas) {
    const { bavail, blocks, bsize } = await statfs(pasta), livre = bavail * bsize, total = blocks * bsize;
    if (livre < Math.min(total / 10, 5 * GIGA)) return { item: "DISCO", ok: false, detalhe: `Restam ${(livre / GIGA).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} GB de ${Math.round(total / GIGA)} GB.` };
  }
  return { item: "DISCO", ok: true };
}

/** Uma falha solta não é notícia, porque dali a 15 minutos há outra tentativa. O que conta é há quanto tempo existe uma cópia boa. Se nunca houve uma, a primeira falha já conta. */
export function conferirCopias(estado: EstadoCopias, temExterno: boolean, agora: number): Conferencia[] {
  const idade = (item: Item, em: string | null, limite: number, erro: string | null, nunca: string): Conferencia => {
    if (agora - Date.parse(em ?? estado.desde) < limite && (em !== null || erro === null)) return { item, ok: true };
    return { item, ok: false, detalhe: `${em ? `A última foi em ${quando(em)}.` : nunca}${erro ? ` ${erro}` : ""}` };
  };
  return [
    idade("COPIA", estado.LOCAL.ultima_em, COPIA_VELHA_MS, estado.LOCAL.erro, "Nenhuma foi feita até agora."),
    ...(temExterno ? [idade("COPIA_EXTERNA", estado.EXTERNO.ultima_em, COPIA_VELHA_MS, estado.EXTERNO.erro, "Nenhuma foi feita até agora.")] : []),
    idade("ENSAIO", estado.ensaio.em, ENSAIO_VELHO_MS, estado.ensaio.erro, "Nenhuma cópia foi conferida até agora."),
  ];
}

export async function conferirNuvem(nuvem: Nuvem, estado: EstadoCopias): Promise<Conferencia[]> {
  const [endereco, telas, certificado, disco] = await Promise.all([
    abrir("ENDERECO", `${nuvem.api}/api/v1/saude`, async (resposta) => resposta.ok && (await resposta.text()).includes('"OK"')),
    abrir("TELAS", `${nuvem.portal}/`, async (resposta) => { await resposta.arrayBuffer(); return resposta.ok; }),
    conferirCertificado(nuvem.portal), conferirDisco([dirname(nuvem.banco), nuvem.copias]),
  ]);
  return [endereco, telas, ...certificado, disco, ...conferirCopias(estado, nuvem.externo !== null, Date.now())];
}
