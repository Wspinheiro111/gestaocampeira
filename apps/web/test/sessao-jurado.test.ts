import { afterEach, expect, it, vi } from "vitest";
import { v7 } from "uuid";
import { apagarSessaoJurado, guardarSessaoJurado, lancamentosEstavamAbertos, lerSessaoJurado, lerUsuarioDaNuvem, marcarLancamentosAbertos } from "../src/lib/sessao-jurado";

// Este teste confere escopo e expiração locais; somente o Hub verifica a assinatura do JWT.
afterEach(() => vi.unstubAllGlobals());
it("recupera a sessão apenas na mesma cancha e rodeio, e remove após saída ou expiração", () => {
  const valores = new Map<string, string>();
  vi.stubGlobal("sessionStorage", { setItem: (k: string, v: string) => valores.set(k, v), getItem: (k: string) => valores.get(k) ?? null, removeItem: (k: string) => valores.delete(k) });
  const escopo = { tenant_id: v7(), rodeio_id: v7(), cancha_id: v7(), usuario_id: v7() };
  const token = (exp: number, aud = "campeira-hub") => `cabecalho.${Buffer.from(JSON.stringify({ sub: escopo.usuario_id, tenant_id: escopo.tenant_id, rodeio_id: escopo.rodeio_id, iss: "gestaocampeira", aud, exp })).toString("base64url")}.assinatura`;
  expect(guardarSessaoJurado(token(Math.floor(Date.now() / 1000) + 60), escopo)).toBe(true);
  expect(lerSessaoJurado(escopo.cancha_id, escopo.rodeio_id)?.escopo).toEqual(escopo);
  expect(lerSessaoJurado(v7(), escopo.rodeio_id)).toBeNull();
  apagarSessaoJurado(escopo.cancha_id, escopo.rodeio_id);
  expect(lerSessaoJurado(escopo.cancha_id, escopo.rodeio_id)).toBeNull();
  expect(guardarSessaoJurado(token(Math.floor(Date.now() / 1000) - 1), escopo)).toBe(false);
  expect(guardarSessaoJurado(token(Math.floor(Date.now() / 1000) + 60, "campeira-cloud"), escopo)).toBe(false);
});

it("descarta conteúdo corrompido sem restaurar uma sessão", () => {
  const valores = new Map<string, string>();
  vi.stubGlobal("sessionStorage", { setItem: (k: string, v: string) => valores.set(k, v), getItem: (k: string) => valores.get(k) ?? null, removeItem: (k: string) => valores.delete(k) });
  const cancha = v7(), rodeio = v7();
  valores.set(`gestaocampeira:sessao-jurado:${cancha}:${rodeio}`, "{invalido");
  expect(lerSessaoJurado(cancha, rodeio)).toBeNull();
  expect(valores.size).toBe(0);
});

it("lembra dos lançamentos abertos só para o mesmo jurado, cancha e rodeio, e esquece na saída", () => {
  const valores = new Map<string, string>();
  vi.stubGlobal("sessionStorage", { setItem: (k: string, v: string) => valores.set(k, v), getItem: (k: string) => valores.get(k) ?? null, removeItem: (k: string) => valores.delete(k) });
  const escopo = { tenant_id: v7(), rodeio_id: v7(), cancha_id: v7(), usuario_id: v7() };
  expect(lancamentosEstavamAbertos(escopo)).toBe(false);
  marcarLancamentosAbertos(escopo);
  expect(lancamentosEstavamAbertos(escopo)).toBe(true);
  for (const outro of [{ ...escopo, usuario_id: v7() }, { ...escopo, cancha_id: v7() }, { ...escopo, rodeio_id: v7() }]) expect(lancamentosEstavamAbertos(outro)).toBe(false);
  apagarSessaoJurado(escopo.cancha_id, escopo.rodeio_id);
  expect(lancamentosEstavamAbertos(escopo)).toBe(false);
  expect(valores.size).toBe(0);
});

it("reconhece de quem é a sessão da nuvem e não confunde com a do Hub", () => {
  const sub = v7(), token = (conteudo: object) => `cabecalho.${Buffer.from(JSON.stringify(conteudo)).toString("base64url")}.assinatura`;
  expect(lerUsuarioDaNuvem(token({ sub, aud: "campeira-cloud" }))).toBe(sub);
  for (const recusado of [token({ sub, aud: "campeira-hub" }), token({ sub: "ana", aud: "campeira-cloud" }), "sem.formato", ""]) expect(lerUsuarioDaNuvem(recusado)).toBeNull();
});
