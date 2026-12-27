import { createServer } from "node:http";
import { z } from "zod";

type Ctg = { id: string | number; nome: string; cnpj: string | null; cidade: string | null; uf: string | null; patroes: { nome: string; email: string | null }[]; ativo?: boolean; /** O patrão autorizou o Gestão Campeira do lado de lá. */ autorizado: boolean };
type Resposta = { status: number; corpo?: string; cabecalhos?: Record<string, string> } | "DERRUBA";
type Estado = {
  ctgs: Ctg[]; /** Quem tem `so_na_conta` está lá sem maioridade confirmada: não é enviado, só contado. */ lacadores: Map<string, Record<string, unknown>[]>; /** Senhas aceitas: durante a troca valem duas. */ senhas: string[]; pedidos: { caminho: string; corpo: unknown }[];
  /** Quando definida, responde no lugar do protocolo. */ responder: ((caminho: string) => Resposta | null) | null;
  /** Segura cada resposta até o teste liberar. */ esperar: Promise<void> | null;
};
export const SEGREDO_CTG = "senha-da-ligacao-exclusiva-para-teste-automatizado";

/** O outro lado da ligação: servidor HTTP local que segue o protocolo do GestãoCTG e que o teste manda falhar, demorar ou responder outra coisa. */
export async function subirGestaoCtg(porPagina = 2) {
  const estado: Estado = { ctgs: [], lacadores: new Map(), senhas: [SEGREDO_CTG], pedidos: [], responder: null, esperar: null };
  const servidor = createServer((pedido, resposta) => {
    const partes: Buffer[] = [], enviar = (status: number, corpo: unknown) => { resposta.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(corpo)); };
    pedido.on("data", (parte: Buffer) => partes.push(parte));
    pedido.on("end", () => { void (async () => {
      const caminho = pedido.url ?? "", corpo = z.record(z.string(), z.unknown()).parse(JSON.parse(Buffer.concat(partes).toString("utf8")));
      estado.pedidos.push({ caminho, corpo });
      await estado.esperar;
      const desvio = estado.responder?.(caminho);
      if (desvio === "DERRUBA") return void pedido.socket.destroy();
      if (desvio) return void resposta.writeHead(desvio.status, { "content-type": "application/json", ...desvio.cabecalhos }).end(desvio.corpo ?? "{}");
      if (pedido.method !== "POST" || !estado.senhas.some((senha) => pedido.headers.authorization === `Bearer ${senha}`)) return enviar(401, { erro: "detalhe interno do outro sistema" });
      const ativos = estado.ctgs.filter(({ ativo }) => ativo !== false);
      if (caminho === "/api/integracoes/campeira/ctgs") {
        const so = (texto: string | null) => (texto ?? "").replace(/[^0-9A-Za-z]/g, "").toUpperCase();
        return enviar(200, { ctgs: ativos.filter((ctg) => corpo.id !== undefined ? String(ctg.id) === corpo.id : corpo.cnpj !== undefined ? so(ctg.cnpj) === corpo.cnpj : ctg.patroes.some(({ email }) => email?.toLowerCase() === corpo.email)).map(({ ativo: _ativo, ...ctg }) => ctg.autorizado ? ctg : { ...ctg, patroes: [] }) });
      }
      if (caminho === "/api/integracoes/campeira/lacadores") {
        const ctg = ativos.find(({ id }) => String(id) === corpo.ctg_id);
        if (!ctg) return enviar(410, {});
        if (!ctg.autorizado) return enviar(403, { error: "O CTG não autorizou esta consulta" });
        const lista = estado.lacadores.get(String(corpo.ctg_id)) ?? [], de = Number(corpo.depois ?? 0), ate = de + porPagina;
        const pagina = lista.slice(de, ate), enviados = pagina.filter(({ so_na_conta }) => !so_na_conta);
        return enviar(200, { lacadores: enviados, proximo: ate < lista.length ? String(ate) : null, omitidos_sem_maioridade: pagina.length - enviados.length });
      }
      return enviar(404, {});
    })(); });
  });
  await new Promise<void>((pronto) => { servidor.listen(0, "127.0.0.1", pronto); });
  const { port } = z.object({ port: z.number() }).parse(servidor.address());
  return { estado, config: { url: `http://127.0.0.1:${port}`, segredo: SEGREDO_CTG }, fechar: async () => { servidor.closeAllConnections(); await new Promise((pronto) => { servidor.close(pronto); }); } };
}
export type GestaoCtgLocal = Awaited<ReturnType<typeof subirGestaoCtg>>;
