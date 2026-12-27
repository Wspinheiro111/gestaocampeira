import { eq } from "drizzle-orm";
import { TERMO_INSCRICAO } from "@gestao-campeira/contracts";
import { inscricoes, modalidades } from "@gestao-campeira/db";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { prepararBancos } from "./apoio-bancos.js";
import { avisarPagamento, comprar, iniciarOperacao, INDIVIDUAL } from "./apoio-operacao.js";
import type { Banco, Compra, Operacao } from "./apoio-operacao.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-cenario-9", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterEach(async () => { await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());

it("cenário 9: a inscrição online guarda o aceite e ganha a presença sozinha quando é chamada na brete", async () => {
  const compras: Compra[] = [], inicio = new Date().toISOString();
  operacao = await iniciarOperacao(modelo, async (nuvem, cloud) => {
    await nuvem.update(modalidades).set({ intervalo_minimo_descanso: 0 }).where(eq(modalidades.id, INDIVIDUAL));
    for (const pessoa of [{ cpf: "11144477735", nome: "José Antônio Prestes", genero: "M" }, { cpf: "39053344705", nome: "Ana Lúcia Machado", genero: "F" }]) {
      const compra = await comprar(cloud, nuvem, { ...pessoa, data_nascimento: "1985-03-02" });
      expect(await avisarPagamento(cloud, compra.transacao_id, compra.valor, "PAGO")).toBe("APLICADO");
      compras.push(compra);
    }
  });
  const { chamarPrimeira, local, nuvem, ordem, sincronizar, sortear } = operacao;
  const ler = async ({ db }: Banco, id: string) => (await db.select().from(inscricoes).where(eq(inscricoes.id, id)))[0];
  const aceites = await Promise.all(compras.map(({ inscricao_id }) => ler(nuvem, inscricao_id)));
  for (const aceite of aceites) {
    expect(aceite).toMatchObject({ codigo_formacao: expect.stringMatching(/^ON-\d{4}$/), termo_aceite_versao: TERMO_INSCRICAO.versao, termo_aceite_ip: "127.0.0.1", check_in_cancha_em: null });
    expect((aceite?.termo_aceite_em ?? "") >= inicio).toBe(true);
  }

  const volta = await sortear(INDIVIDUAL);
  // Sortear não é presença: só vale quem de fato foi chamado.
  for (const { inscricao_id } of compras) expect((await ler(local, inscricao_id))?.check_in_cancha_em).toBeNull();
  const antesDaChamada = new Date().toISOString();
  await chamarPrimeira();
  const fila = await ordem(volta);
  const [naBrete, aguardando] = [fila.find(({ status }) => status === "NA_BRETE")?.inscricao_id, fila.find(({ status }) => status === "AGUARDANDO")?.inscricao_id];
  if (!naBrete || !aguardando) throw new Error("Fila sem as duas inscrições.");
  const presente = await ler(local, naBrete);
  expect((presente?.check_in_cancha_em ?? "") >= antesDaChamada).toBe(true);
  expect((await ler(local, aguardando))?.check_in_cancha_em).toBeNull();

  // Numa contestação do cartão, a prova inteira está na nuvem: quem aceitou, quando, de onde, e a presença.
  await sincronizar();
  const original = aceites.find((aceite) => aceite?.id === naBrete);
  expect(await ler(nuvem, naBrete)).toMatchObject({ termo_aceite_em: original?.termo_aceite_em, termo_aceite_ip: "127.0.0.1", termo_aceite_versao: TERMO_INSCRICAO.versao, check_in_cancha_em: presente?.check_in_cancha_em });
}, 60_000);
