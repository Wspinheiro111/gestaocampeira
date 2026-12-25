import { once } from "node:events";
import { createServer, request } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

/**
 * Cinco jeitos de a internet cair com um lote de eventos no fio. Os dois primeiros não chegam a ser gravados na nuvem;
 * nos outros três a nuvem grava e o Hub fica sem saber, então o mesmo lote volta depois.
 */
export const CORTES = ["ANTES_DE_ENVIAR", "NO_MEIO_DO_ENVIO", "SEM_CONFIRMACAO", "CONFIRMACAO_PELA_METADE", "SILENCIO"] as const;
export type Corte = typeof CORTES[number];
/** A queda acontece no primeiro lote que contiver o evento `seq` ou algum depois dele, e a linha fica muda por `fora_ms`. */
export type Queda = { seq: number; corte: Corte; fora_ms: number };
type Ocorrida = Queda & { lote: { de: number; ate: number } };

const loteSchema = z.array(z.object({ seq: z.number().int() })).min(1);
const lerTudo = async (fluxo: IncomingMessage): Promise<Buffer> => {
  const partes: Buffer[] = [];
  for await (const parte of fluxo) partes.push(z.instanceof(Buffer).parse(parte));
  return Buffer.concat(partes);
};

/** Fica no lugar da internet do parque: repassa tudo o que o Hub pede à nuvem, menos quando é hora de cair. */
export async function ligarInternet(origemNuvem: string, previstas: readonly Queda[]) {
  let nuvem = new URL(origemNuvem);
  const faltam = [...previstas].sort((a, b) => a.seq - b.seq), ocorridas: Ocorrida[] = [];
  let voltaEm = 0, recusadas = 0, lotes = 0;

  /** Encaminha e devolve a resposta inteira. Com `ate`, manda só esse pedaço do corpo e derruba a conexão. */
  async function encaminhar(pedido: IncomingMessage, corpo: Buffer, ate = corpo.length) {
    const saida = request({ hostname: nuvem.hostname, port: nuvem.port, method: pedido.method, path: pedido.url, headers: { ...pedido.headers, host: nuvem.host }, agent: false });
    if (ate < corpo.length) {
      saida.on("error", () => undefined);
      await new Promise<void>((resolve) => { saida.write(corpo.subarray(0, ate), () => { resolve(); }); });
      saida.destroy();
      return null;
    }
    const resposta = new Promise<IncomingMessage>((resolve, reject) => { saida.once("response", resolve); saida.once("error", reject); });
    saida.end(corpo);
    const recebida = await resposta;
    const { "transfer-encoding": _, connection: __, "keep-alive": ___, ...cabecalhos } = recebida.headers;
    const conteudo = await lerTudo(recebida);
    return { status: recebida.statusCode ?? 502, cabecalhos: { ...cabecalhos, "content-length": String(conteudo.length) }, conteudo };
  }

  async function cair(queda: Queda, lote: Ocorrida["lote"], pedido: IncomingMessage, resposta: ServerResponse, corpo: Buffer): Promise<void> {
    if (queda.corte === "NO_MEIO_DO_ENVIO") await encaminhar(pedido, corpo, Math.floor(corpo.length / 2));
    if (queda.corte === "SEM_CONFIRMACAO" || queda.corte === "CONFIRMACAO_PELA_METADE" || queda.corte === "SILENCIO") {
      const recebida = await encaminhar(pedido, corpo);
      if (recebida?.status !== 200) throw new Error(`A nuvem deveria ter gravado o lote antes da queda (HTTP ${recebida?.status}).`);
      if (queda.corte === "CONFIRMACAO_PELA_METADE") {
        resposta.writeHead(200, recebida.cabecalhos);
        await new Promise<void>((resolve) => { resposta.write(recebida.conteudo.subarray(0, Math.floor(recebida.conteudo.length / 2)), () => { resolve(); }); });
      }
      // Sem resposta nenhuma, quem desiste é o próprio Hub, no tempo limite dele.
      if (queda.corte === "SILENCIO" && !pedido.socket.destroyed) await once(pedido.socket, "close");
    }
    ocorridas.push({ ...queda, lote });
    voltaEm = Date.now() + queda.fora_ms;
    pedido.socket.destroy();
  }

  const falhas: unknown[] = [];
  async function atender(pedido: IncomingMessage, resposta: ServerResponse): Promise<void> {
    if (Date.now() < voltaEm) { recusadas++; pedido.socket.destroy(); return; }
    const corpo = await lerTudo(pedido);
    if (pedido.method === "POST" && pedido.url === "/api/v1/sync/events") {
      lotes++;
      const seqs = loteSchema.parse(JSON.parse(corpo.toString("utf8"))).map(({ seq }) => seq), lote = { de: Math.min(...seqs), ate: Math.max(...seqs) };
      if (faltam[0] && faltam[0].seq <= lote.ate) {
        const [queda] = faltam.splice(0, 1);
        if (queda) return cair(queda, lote, pedido, resposta, corpo);
      }
    }
    const recebida = await encaminhar(pedido, corpo);
    if (recebida) resposta.writeHead(recebida.status, recebida.cabecalhos).end(recebida.conteudo);
  }

  const servidor = createServer((pedido, resposta) => {
    atender(pedido, resposta).catch((erro: unknown) => {
      // Quando o Hub é desligado no meio do envio, a conexão dele some aqui também: não é falha do teste.
      if (!pedido.socket.destroyed) falhas.push(erro);
      pedido.socket.destroy();
    });
  });
  servidor.listen(0, "127.0.0.1");
  await once(servidor, "listening");
  const endereco = servidor.address();
  if (!endereco || typeof endereco === "string") throw new Error("Porta de teste indisponível.");
  return {
    origem: `http://127.0.0.1:${endereco.port}`,
    /** Fica fora até alguém religar. */
    cortar: () => { voltaEm = Number.POSITIVE_INFINITY; },
    religar: () => { voltaEm = 0; },
    /** O mesmo endereço passa a levar a outro servidor, como quando a nuvem volta em outra máquina. */
    apontar: (origem: string) => { nuvem = new URL(origem); },
    relatorio: () => ({ ocorridas, faltam, recusadas, lotes, falhas }),
    async encerrar(): Promise<void> { servidor.closeAllConnections(); servidor.close(); await once(servidor, "close"); },
  };
}
