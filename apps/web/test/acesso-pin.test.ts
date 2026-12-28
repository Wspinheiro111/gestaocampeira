import http from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { entrarComPin } from "../src/lib/acesso-pin";

const RODEIO = "018f7f11-0000-7000-8000-000000000003", OUTRO = "018f7f11-0000-7000-8000-000000000004";
let servidor: http.Server, base: string, pedidos: Record<string, unknown>[], resposta: { status: number; corpo: object }, guardado: Map<string, string>;

beforeEach(async () => {
  pedidos = []; guardado = new Map(); resposta = { status: 200, corpo: { token: "sessao", papel: "JUIZ", aparelho: "papel-1" } };
  servidor = http.createServer((pedido, saida) => {
    let corpo = ""; pedido.on("data", (parte) => { corpo += String(parte); });
    pedido.on("end", () => { pedidos.push(JSON.parse(corpo)); saida.writeHead(resposta.status, { "content-type": "application/json" }).end(JSON.stringify(resposta.corpo)); });
  });
  await new Promise<void>((pronto) => { servidor.listen(0, "127.0.0.1", pronto); });
  const endereco = servidor.address();
  if (!endereco || typeof endereco === "string") throw new Error("O servidor de teste não ligou.");
  base = `http://127.0.0.1:${endereco.port}`;
  vi.stubGlobal("localStorage", { getItem: (chave: string) => guardado.get(chave) ?? null, setItem: (chave: string, valor: string) => { guardado.set(chave, valor); } });
});
afterEach(async () => { vi.unstubAllGlobals(); await new Promise((pronto) => { servidor.close(pronto); }); });

it("o aparelho que já entrou no rodeio se apresenta na próxima entrada, só naquele rodeio e naquele serviço", async () => {
  expect(await entrarComPin(RODEIO, "444444", { base })).toEqual(resposta.corpo);
  await entrarComPin(RODEIO, "444444", { base });
  await entrarComPin(OUTRO, "444444", { base });
  await entrarComPin(RODEIO, "444444", { base: base.replace("127.0.0.1", "localhost") });
  expect(pedidos).toEqual([{ rodeio_id: RODEIO, pin: "444444" }, { rodeio_id: RODEIO, pin: "444444", aparelho: "papel-1" }, { rodeio_id: OUTRO, pin: "444444" }, { rodeio_id: RODEIO, pin: "444444" }]);
});

it("quem só assina de passagem não toma o lugar de quem trabalha no aparelho", async () => {
  await entrarComPin(RODEIO, "444444", { base });
  resposta = { status: 200, corpo: { token: "sessao", papel: "JUIZ_CHEFE", aparelho: "papel-2" } };
  await entrarComPin(RODEIO, "333333", { base, dePassagem: true });
  await entrarComPin(RODEIO, "444444", { base });
  expect(pedidos.map(({ aparelho }) => aparelho)).toEqual([undefined, "papel-1", "papel-1"]);
});

it("PIN recusado, serviço antigo e navegador sem armazenamento não atrapalham a entrada", async () => {
  resposta = { status: 401, corpo: { erro: "Credenciais inválidas." } };
  await expect(entrarComPin(RODEIO, "000000", { base })).rejects.toThrow("Credenciais inválidas.");
  resposta = { status: 200, corpo: { token: "sessao", papel: "JUIZ" } };
  await entrarComPin(RODEIO, "444444", { base });
  expect(guardado.size).toBe(0);
  resposta = { status: 200, corpo: { token: "sessao", papel: "JUIZ", aparelho: "papel-1" } };
  const negar = () => { throw new Error("sem armazenamento"); };
  vi.stubGlobal("localStorage", { getItem: negar, setItem: negar });
  expect(await entrarComPin(RODEIO, "444444", { base })).toEqual(resposta.corpo);
  expect(pedidos.every((pedido) => !("aparelho" in pedido))).toBe(true);
});
