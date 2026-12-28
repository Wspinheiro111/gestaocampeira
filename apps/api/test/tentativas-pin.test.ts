import { hashSync } from "bcryptjs";
import { eq } from "drizzle-orm";
import { usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { prepararBancos } from "./apoio-bancos.js";
import { CANCHA, iniciarOperacao, RODEIO } from "./apoio-operacao.js";
import type { Operacao } from "./apoio-operacao.js";

/*
 * Seis dígitos se adivinham com paciência. O limite por endereço não basta para quem troca de endereço, e um limite por pessoa não pode deixar um jurado de fora no meio da prova.
 */
const MINUTO = 60_000;
/** Os PINs da demonstração. A conferência barata deixa o teste repetir dezenas de tentativas. */
const PINS = ["111111", "222222", "333333", "444444", "444445", "555555", "666666"] as const;
let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-tentativas-pin", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterEach(async () => { vi.restoreAllMocks(); await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());

async function comecar() {
  const base = operacao = await iniciarOperacao(modelo), { hub, local } = base;
  let endereco = 0;
  const remoteAddress = () => `10.6.${Math.floor(++endereco / 250)}.${endereco % 250}`;
  const entrar = (pin: string, aparelho?: unknown, rodeio_id = RODEIO) => hub.inject({ method: "POST", url: "/api/v1/auth/login-pin", remoteAddress: remoteAddress(), payload: { rodeio_id, pin, ...(aparelho === undefined ? {} : { aparelho }) } });
  const pessoas = new Map<string, { id: string; aparelho: string; token: string }>();
  for (const pin of PINS) {
    const id = String(hub.jwt.decode<{ sub: string }>((await entrar(pin)).json().token)?.sub);
    await local.db.update(usuarios).set({ pin_cancha_hash: hashSync(pin, 4) }).where(eq(usuarios.id, id));
    const resposta = await entrar(pin), { token, aparelho } = resposta.json();
    expect(resposta.statusCode, resposta.body).toBe(200);
    pessoas.set(pin, { id, aparelho, token });
  }
  const pessoa = (pin: typeof PINS[number]) => { const achada = pessoas.get(pin); if (!achada) throw new Error("Pessoa ausente."); return achada; };
  /** Erra até o limite. Diz quantas tentativas foram de fato conferidas. */
  const errar = async (vezes: number, tentar: () => ReturnType<typeof entrar>) => (await Promise.all(Array.from({ length: vezes }, tentar))).filter(({ statusCode }) => statusCode !== 429).length;
  return { ...base, entrar, pessoa, errar, remoteAddress };
}

it("PIN errado de muitos aparelhos desconhecidos fecha a porta para eles, e quem já entrou continua entrando", async () => {
  const { entrar, pessoa, errar } = await comecar(), jurado = pessoa("444444");
  // Pedidos ao mesmo tempo não passam juntos do limite.
  expect(await errar(45, () => entrar("999999"))).toBe(30);
  const fechado = await entrar("444444");
  expect(fechado.statusCode).toBe(429);
  expect(fechado.json().erro).toMatch(/15 minutos.*aparelho que já entrou/);
  expect(Number(fechado.headers["retry-after"])).toBeGreaterThan(800);
  // O tablet do jurado, e o mesmo tablet passado para outro jurado.
  const denovo = await entrar("444444", jurado.aparelho);
  expect(denovo.statusCode, denovo.body).toBe(200);
  expect((await entrar("444445", jurado.aparelho)).statusCode).toBe(200);
  // Papel inventado, de outro rodeio ou a própria sessão não valem como aparelho conhecido.
  for (const falso of ["inventado", jurado.token, `${jurado.aparelho}x`]) expect((await entrar("444444", falso)).statusCode).toBe(429);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 15 * MINUTO + 1);
  expect((await entrar("444444")).statusCode).toBe(200);
}, 60_000);

it("o aparelho conhecido também tem limite, só dele, e não serve de sessão", async () => {
  const { hub, local, entrar, pessoa, errar } = await comecar(), jurado = pessoa("444444"), outro = pessoa("444445");
  expect(await errar(35, () => entrar("999999", jurado.aparelho))).toBe(30);
  expect((await entrar("444444", jurado.aparelho)).statusCode).toBe(429);
  // Os outros não pagam por ele, nem quem chega com aparelho novo.
  expect((await entrar("444445", outro.aparelho)).statusCode).toBe(200);
  expect((await entrar("444444")).statusCode).toBe(200);
  expect((await hub.inject({ method: "GET", url: `/api/v1/canchas/${CANCHA}/placar`, headers: { authorization: `Bearer ${jurado.aparelho}` } })).statusCode).toBe(401);
  // Quem perdeu o acesso leva junto o aparelho: ele volta a ser um desconhecido.
  await local.db.update(usuarios).set({ ativo: 0 }).where(eq(usuarios.id, outro.id));
  expect(await errar(35, () => entrar("999999"))).toBe(30);
  expect((await entrar("333333", outro.aparelho)).statusCode).toBe(429);
}, 60_000);

it("acertar não gasta tentativa, e rodeio que não existe não ocupa memória nem fecha nada", async () => {
  const { entrar, errar } = await comecar();
  for (let vez = 0; vez < 35; vez++) expect((await entrar("444444")).statusCode).toBe(200);
  expect(await errar(35, () => entrar("444444", undefined, v7()))).toBe(35);
  expect(await errar(29, () => entrar("999999"))).toBe(29);
  expect((await entrar("444444")).statusCode).toBe(200);
}, 60_000);

it("a assinatura da comissão tem limite por pessoa em todas as decisões, e outra pessoa ainda assina", async () => {
  const { hub, pessoa, errar, entrar, remoteAddress } = await comecar(), chefe = pessoa("333333"), diretor = pessoa("222222"), jurado = pessoa("444444");
  const assinar = (token: string, pin: string, caminho = `rodeios/${RODEIO}/acessos/${jurado.id}`, corpo: object = { acao: "RETIRAR" }) => hub.inject({ method: "POST", url: `/api/v1/${caminho}`, remoteAddress: remoteAddress(), headers: { authorization: `Bearer ${token}` },
    payload: { client_mutation_id: v7(), device_id: "painel", motivo: "Aparelho emprestado a outra pessoa", pin, ...corpo } });
  const homologar = (pin: string) => assinar(chefe.token, pin, `canchas/${CANCHA}/voltas/${v7()}/homologar`, { versao_previa: "a".repeat(64) });
  const revisar = (pin: string) => assinar(chefe.token, pin, `canchas/${CANCHA}/julgamentos/${v7()}/revisar`, { resultado_binario: "NEGATIVA" });
  for (const decisao of [homologar, revisar]) expect((await decisao("999999")).statusCode).toBe(403);
  expect(await errar(40, () => assinar(chefe.token, "999999"))).toBe(28);
  for (const resposta of [await assinar(chefe.token, "333333"), await homologar("333333"), await revisar("333333")]) {
    expect(resposta.statusCode, resposta.body).toBe(429);
    expect(resposta.json().erro).toMatch(/15 minutos.*outra pessoa da comissão/);
  }
  // Entrar é outra coisa: o chefe continua acompanhando a prova.
  expect((await entrar("333333")).statusCode).toBe(200);
  const feito = await assinar(diretor.token, "222222");
  expect(feito.statusCode, feito.body).toBe(200);
}, 60_000);
