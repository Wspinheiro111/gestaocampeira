import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { v7 } from "uuid";
import { estadoNarradorSchema } from "@gestao-campeira/contracts";
import type { EstadoNarrador } from "@gestao-campeira/contracts";
import { acompanharCancha } from "../src/lib/acompanhar-cancha";
import type { Acompanhamento } from "../src/lib/acompanhar-cancha";
import { ErroHttp } from "../src/lib/api";
import { buscarContingencia, csvDoUltimoRetrato, nomeArquivo } from "../src/lib/contingencia-narrador";
import { criarPedido, enviarPedido, montarPainel } from "../src/lib/fila-narrador";

const volta = v7(), cancha = v7();
type Status = EstadoNarrador["fila"][number]["status"];
function retrato(status: Status[], cursor = 1): EstadoNarrador {
  return estadoNarradorSchema.parse({
    tenant_id: v7(), rodeio_id: v7(), usuario_id: v7(), cancha_id: cancha, cursor_seq: cursor, gerado_em: "2026-12-22T12:00:00.000Z", ancora: { seq: cursor, client_mutation_id: v7() }, ancora_conferida: null, cancha_nome: "Cancha Principal", descanso_minimo: 4, insight: null, ultimo_lancamento: null,
    volta: { id: volta, numero: 1, fase: "CLASSIFICATORIA", forca: null, modalidade_id: v7(), modalidade_nome: "Laço Individual", tipo_motor: "TIRO_DE_LACO", regras: { modo_avaliacao: "ACUMULATIVO_FORCAS", armadas_por_volta: 1, armadas_por_integrante: [1], voltas_classificatorias: 1, forcas: [{ nome: "A", min_armadas: 0, max_armadas: 1 }], desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: false, premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { "1": 1 } } } },
    fila: status.map((situacao, i) => {
      const competidor = v7();
      return { inscricao_id: v7(), codigo: `ON-${i + 1}`, posicao: i + 1, status: situacao, nome_equipe: null, entidade: null, descanso: null, pulo: null, conflitos_pendentes: 0,
        armadas: situacao === "CONCLUIDO" ? [{ competidor_id: competidor, numero_tentativa: 1, resultado_binario: "POSITIVA" }] : [],
        membros: [{ competidor_id: competidor, nome: i === 1 ? "=Fulano" : `Laçador ${i + 1}`, ordem: 1, cavalo: null, entidade: null }],
        ponteiro: situacao === "NA_BRETE" || situacao === "AGUARDANDO" ? { competidor_id: competidor, ordem_membro: 1, numero_tentativa: 1 } : null };
    }),
  });
}
async function servir<T>(responder: (pedido: IncomingMessage, corpo: string, resposta: ServerResponse) => void, usar: (base: string) => Promise<T>): Promise<T> {
  const servidor = createServer((pedido, resposta) => { let corpo = ""; pedido.on("data", (parte) => { corpo += String(parte); }); pedido.on("end", () => responder(pedido, corpo, resposta)); });
  await new Promise<void>((resolve) => servidor.listen(0, "127.0.0.1", resolve));
  const endereco = servidor.address();
  if (!endereco || typeof endereco === "string") throw new Error("Servidor de teste indisponível.");
  try { return await usar(`http://127.0.0.1:${endereco.port}`); }
  finally { servidor.closeAllConnections(); await new Promise<void>((resolve, reject) => servidor.close((erro) => erro ? reject(erro) : resolve())); }
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); });
afterEach(() => { vi.useRealTimers(); });

it("monta os três blocos sem misturar puladas, aguardando e brete", () => {
  const painel = montarPainel(retrato(["CONCLUIDO", "PULADO", "NA_BRETE", ...Array<Status>(7).fill("AGUARDANDO")]));
  expect(painel).toMatchObject({ concluidas: 1, total: 10, restantes: 2, podeChamar: false, podePularBrete: true, membro: { nome: "Laçador 3" } });
  expect(painel.proximas.map((item) => item.codigo)).toEqual(["ON-4", "ON-5", "ON-6", "ON-7", "ON-8"]);
  expect(painel.puladas.map((item) => item.codigo)).toEqual(["ON-2"]);
  expect(montarPainel(retrato(["PULADO", "AGUARDANDO"]))).toMatchObject({ podeChamar: true, podePularBrete: false, membro: null });
  expect(montarPainel(retrato(["PULADO"]))).toMatchObject({ podeChamar: false });
});

it("nunca mostra retrato antigo como confirmado e volta sozinha quando o Hub responde", async () => {
  const historico: Acompanhamento[] = [];
  let resposta: () => Promise<EstadoNarrador> = () => Promise.resolve(retrato(["NA_BRETE"], 5));
  const controle = acompanharCancha({ ler: () => resposta(), aoMudar: (situacao) => historico.push(situacao), aoRecusar: () => { throw new Error("não deveria recusar"); } });
  await controle.atualizar();
  expect(historico.at(-1)).toMatchObject({ confirmado: true, mensagem: null, regrediu: false }); expect(controle.valido()).toBe(true);
  resposta = () => Promise.reject(new Error("rede"));
  await vi.advanceTimersByTimeAsync(4000);
  expect(historico.at(-1)).toMatchObject({ confirmado: false, mensagem: "Sem conexão com o Hub.", estado: { cursor_seq: 5 } }); expect(controle.valido()).toBe(false);
  // Um backup restaurado responde normalmente, mas com história mais curta: o operador precisa saber.
  resposta = () => Promise.resolve(retrato(["NA_BRETE"], 3));
  await vi.advanceTimersByTimeAsync(1000);
  expect(historico.at(-1)).toMatchObject({ confirmado: true, regrediu: true, estado: { cursor_seq: 3 } });
  resposta = () => Promise.reject(new ErroHttp(409, "O ponteiro da brete precisa de conferência."));
  await controle.atualizar();
  expect(historico.at(-1)).toMatchObject({ confirmado: false, mensagem: "O ponteiro da brete precisa de conferência." });
  controle.encerrar();
});

it("reconhece um Hub restaurado mesmo quando a sequência dele já passou da anterior", async () => {
  const historico: Acompanhamento[] = [], conhecidas: unknown[] = [], primeiro = retrato(["NA_BRETE"], 5), restaurado = retrato(["NA_BRETE"], 9);
  const controle = acompanharCancha({ ler: (_sinal, conhecida) => { conhecidas.push(conhecida); return Promise.resolve(conhecida ? { ...restaurado, ancora_conferida: { ...conhecida, reconhecida: false } } : primeiro); }, aoMudar: (situacao) => historico.push(situacao), aoRecusar: () => undefined });
  await controle.atualizar(); expect(historico.at(-1)).toMatchObject({ regrediu: false });
  await controle.atualizar(); expect(historico.at(-1)).toMatchObject({ confirmado: true, regrediu: true, estado: { cursor_seq: 9 } });
  expect(conhecidas).toEqual([null, primeiro.ancora]); controle.encerrar();
});

it("junta avisos seguidos, corta consulta sem resposta e recusa no toque um retrato vencido", async () => {
  const historico: Acompanhamento[] = []; const liberar: ((estado: EstadoNarrador) => void)[] = [];
  const ler = vi.fn((sinal: AbortSignal) => new Promise<EstadoNarrador>((resolve, reject) => { liberar.push(resolve); sinal.addEventListener("abort", () => reject(new Error("prazo"))); }));
  const controle = acompanharCancha({ ler, aoMudar: (situacao) => historico.push(situacao), aoRecusar: () => undefined });
  const primeira = controle.atualizar();
  void controle.atualizar(); void controle.atualizar(); void controle.atualizar();
  liberar[0]?.(retrato(["NA_BRETE"], 1)); await vi.advanceTimersByTimeAsync(0);
  expect(ler).toHaveBeenCalledTimes(2);
  liberar[1]?.(retrato(["CONCLUIDO"], 2)); await primeira;
  expect(historico.at(-1)).toMatchObject({ confirmado: true, estado: { cursor_seq: 2 } });
  // Tela apagada: os temporizadores param, mas o relógio anda.
  vi.setSystemTime(Date.now() + 60_000); expect(controle.valido()).toBe(false);
  void controle.atualizar(); await vi.advanceTimersByTimeAsync(5000);
  expect(historico.at(-1)).toMatchObject({ confirmado: false });
  controle.encerrar(); const total = ler.mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000); expect(ler).toHaveBeenCalledTimes(total);
});

it("encerra o acompanhamento quando o Hub recusa a sessão", async () => {
  const aoRecusar = vi.fn(); const ler = vi.fn(() => Promise.reject(new ErroHttp(401, "Sessão inválida ou expirada.")));
  const controle = acompanharCancha({ ler, aoMudar: () => undefined, aoRecusar });
  await controle.atualizar(); await vi.advanceTimersByTimeAsync(30_000);
  expect(aoRecusar).toHaveBeenCalledOnce(); expect(ler).toHaveBeenCalledOnce();
});

it("repete o mesmo pedido após perder a resposta e distingue recusa de incerteza", async () => {
  vi.useRealTimers();
  const item = { inscricao_id: v7(), codigo: "ON-1" }, recebidos: unknown[] = [];
  expect(() => criarPedido("pular", volta, item, "tablet", " x ")).toThrow("motivo");
  expect(criarPedido("chamar-proximo", volta, item, "tablet").corpo).toMatchObject({ esperada: { volta_id: volta, inscricao_id: item.inscricao_id } });
  const pedido = criarPedido("pular", volta, item, "tablet", "  Não se apresentou  ");
  expect(pedido.corpo).toMatchObject({ motivo: "Não se apresentou", volta_id: volta, inscricao_id: item.inscricao_id });
  const respostas = [0, 503, 200, 409];
  await servir((_pedido, corpo, resposta) => {
    recebidos.push(JSON.parse(corpo)); const status = respostas.shift() ?? 500;
    if (!status) { resposta.destroy(); return; }
    resposta.writeHead(status, { "content-type": "application/json" }); resposta.end(JSON.stringify(status === 200 ? {} : { erro: "Esta equipe já foi pulada." }));
  }, async (base) => {
    expect(await enviarPedido(pedido, cancha, "t", base)).toEqual({ tipo: "INCERTO", mensagem: "O Hub não confirmou o pedido." });
    expect(await enviarPedido(pedido, cancha, "t", base)).toEqual({ tipo: "INCERTO", mensagem: "O Hub está ocupado." });
    expect(await enviarPedido(pedido, cancha, "t", base)).toEqual({ tipo: "CONFIRMADO" });
    expect(await enviarPedido(pedido, cancha, "t", base)).toEqual({ tipo: "RECUSADO", status: 409, mensagem: "Esta equipe já foi pulada." });
  });
  expect(recebidos).toEqual([pedido.corpo, pedido.corpo, pedido.corpo, pedido.corpo]);
});

it("declara no próprio arquivo que a cópia local não foi confirmada e bloqueia fórmulas", async () => {
  vi.useRealTimers();
  const linhas = csvDoUltimoRetrato(retrato(["CONCLUIDO", "PULADO", "NA_BRETE"])).trimEnd().split("\r\n");
  expect(linhas).toHaveLength(4);
  for (const linha of linhas.slice(1)) expect(linha).toMatch(/^"RETRATO NÃO CONFIRMADO PELO HUB/u);
  expect(linhas[1]).toContain('"Positiva"'); expect(linhas[2]).toContain('"\'=Fulano"'); expect(linhas[2]).toContain('"Pulado"'); expect(linhas[3]).toContain('"Sim"');
  expect(nomeArquivo("Cancha Três/Lagoas", "csv", new Date("2026-12-22T12:00:00Z"), true)).toBe("contingencia-NAO-CONFIRMADA-cancha-tres-lagoas-20261222-120000z.csv");
  await servir((pedido, _corpo, resposta) => {
    if (pedido.url?.endsWith("pdf")) { resposta.writeHead(200, { "content-type": "text/html" }); resposta.end("<h1>portal da rede</h1>"); }
    else { resposta.writeHead(409, { "content-type": "application/json" }); resposta.end(JSON.stringify({ erro: "A fila precisa de conferência." })); }
  }, async (base) => {
    await expect(buscarContingencia(cancha, "pdf", "t", base)).rejects.toThrow("arquivo inesperado");
    await expect(buscarContingencia(cancha, "csv", "t", base)).rejects.toThrow("A fila precisa de conferência.");
  });
});
