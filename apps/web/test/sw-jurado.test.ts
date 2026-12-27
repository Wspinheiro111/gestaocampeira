import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

it("busca na rede um arquivo estático que não está no cache", async () => {
  type Evento = { request: Request; resposta: Promise<Response> | null; respondWith(resposta: Promise<Response>): void };
  const ouvintes = new Map<string, (evento: Evento) => void>();
  const self = { location: { origin: "https://campeira.local" }, addEventListener: (tipo: string, executar: (evento: Evento) => void) => ouvintes.set(tipo, executar) };
  const caches = { open: async () => ({ match: async () => undefined }) };
  const requisicoes: string[] = [];
  const fetch = async (request: Request) => { requisicoes.push(request.url); return new Response("arquivo novo"); };
  const codigo = await readFile(new URL("../public/sw-jurado.js", import.meta.url), "utf8");
  runInNewContext(codigo, { self, caches, fetch, URL, Response, Set, RegExp });
  const evento: Evento = { request: new Request("https://campeira.local/_next/static/novo.js"), resposta: null, respondWith(resposta) { this.resposta = resposta; } };
  ouvintes.get("fetch")?.(evento);
  expect(evento.resposta).not.toBeNull();
  expect(await (await evento.resposta)?.text()).toBe("arquivo novo");
  expect(requisicoes).toEqual([evento.request.url]);
});
