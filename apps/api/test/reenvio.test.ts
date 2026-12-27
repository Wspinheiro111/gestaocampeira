import { eq } from "drizzle-orm";
import { TERMO_INSCRICAO } from "@gestao-campeira/contracts";
import { entradas_hub, hub_authorities, hub_substituicoes, audit_logs, local_event_store, openDatabase, pre_inscricoes_fila, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, beforeAll, expect, it } from "vitest";
import { adiantarDiario, FOLGA_DO_DIARIO } from "../src/nuvem/restauro.js";
import { ErroEntradas, ErroHubTrocado } from "../src/sync/entradas.js";
import { devolverPerdidos } from "../src/sync/reenvio.js";
import { prepararBancos } from "./apoio-bancos.js";
import { INDIVIDUAL, iniciarOperacao, RODEIO, SLUG, TENANT } from "./apoio-operacao.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
beforeAll(async () => { modelo = await prepararBancos("camp-reenvio", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterAll(() => modelo.apagar());

it("a nuvem diz até onde recebeu e aceita de volta só o código de pré-fila que perdeu", async () => {
  const op = await iniciarOperacao(modelo);
  try {
    const { cloud, nuvem, local, ligacao } = op, { hubSyncToken: token, hubDeviceId, cloudApiUrl } = ligacao;
    const pedir = (method: "GET" | "POST", caminho: string, payload?: object, credencial = token, device: string | null = hubDeviceId) => cloud.inject({ method, url: `/api/v1/sync/${caminho}`, headers: { authorization: `Bearer ${credencial}`, ...(device ? { "x-hub-device-id": device } : {}) }, ...(payload ? { payload } : {}) });
    const nuvemDoHub = { cloudApiUrl, token, hubDeviceId, sinal: new AbortController().signal };

    expect((await pedir("GET", "posicao", undefined, "outra-credencial-qualquer-que-a-nuvem-nao-conhece")).statusCode).toBe(401);
    expect((await pedir("GET", "posicao", undefined, token, null)).statusCode).toBe(422);
    expect((await pedir("GET", "posicao")).json()).toEqual({ ultima_seq: 0 });
    await op.abrirCaixa();
    await op.sincronizar();
    const resposta = await pedir("GET", "posicao");
    expect([resposta.statusCode, resposta.json(), resposta.headers["cache-control"]]).toEqual([200, { ultima_seq: 1 }, "no-store"]);
    // Outro computador da mesma entidade tem a contagem dele, que está em zero.
    expect((await pedir("GET", "posicao", undefined, token, v7())).json()).toEqual({ ultima_seq: 0 });
    // Nuvem em dia: nada volta para a fila de envio.
    expect(await devolverPerdidos(local.db, nuvemDoHub, false)).toBe(0);
    expect(await local.db.$count(local_event_store, eq(local_event_store.sync_status, "SENT"))).toBe(1);

    const criada = await cloud.inject({ method: "POST", url: `/api/v1/publico/rodeios/${SLUG}/pre-fila`, payload: { client_mutation_id: v7(), modalidade_id: INDIVIDUAL, termo_aceite_versao: TERMO_INSCRICAO.versao, membros: [{ cpf: "52998224725", nome: "Maria Aparecida Rolim", data_nascimento: "1990-05-10", genero: "F" }] } });
    expect(criada.statusCode, criada.body).toBe(201);
    const [prefila] = await nuvem.db.select().from(pre_inscricoes_fila).where(eq(pre_inscricoes_fila.codigo_curto, criada.json().codigo_curto));
    if (!prefila) throw new Error("Pré-fila ausente.");
    const caminho = `prefilas/${RODEIO}`, perdida = { ...prefila, id: v7(), codigo_curto: "ZZ99" };
    expect((await pedir("POST", caminho, [perdida], token, v7())).statusCode).toBe(403);
    for (const errada of [{ ...perdida, status: "RESGATADA" }, { ...perdida, inscricao_gerada_id: v7() }, { ...perdida, rodeio_id: v7() }, { ...perdida, tenant_id: v7() }, { ...perdida, extra: 1 }]) expect((await pedir("POST", caminho, [errada])).statusCode).toBe(422);
    // A que a nuvem tem, a de código já ocupado e a de recompra sem a inscrição de origem ficam de fora; a perdida entra uma vez só.
    const lote = [prefila, { ...perdida, id: v7(), codigo_curto: prefila.codigo_curto }, { ...perdida, id: v7(), codigo_curto: "ZZ98", inscricao_origem_id: v7() }, perdida];
    expect((await pedir("POST", caminho, lote)).json()).toEqual({ gravadas: 1 });
    expect((await pedir("POST", caminho, lote)).json()).toEqual({ gravadas: 0 });
    expect(await nuvem.db.select().from(pre_inscricoes_fila).where(eq(pre_inscricoes_fila.id, perdida.id))).toEqual([perdida]);

    // Voltar de uma cópia adianta a numeração do diário: o próximo aviso fica à frente do que o Hub já leu.
    const [antes] = await nuvem.db.select({ seq: entradas_hub.seq }).from(entradas_hub);
    await adiantarDiario(nuvem.client);
    await nuvem.db.insert(entradas_hub).values({ tenant_id: TENANT, rodeio_id: RODEIO, tipo: "PRE_FILA", registro_id: perdida.id, criado_em: new Date().toISOString() });
    expect((await nuvem.db.select({ seq: entradas_hub.seq }).from(entradas_hub)).map(({ seq }) => seq)).toEqual([antes?.seq, (antes?.seq ?? 0) + FOLGA_DO_DIARIO + 1]);

    // Computador trocado não reenvia nada: a nuvem conta a ele que outro está no lugar.
    const [direcao] = await nuvem.db.select({ id: usuarios.id }).from(usuarios).where(eq(usuarios.tenant_id, TENANT)).limit(1);
    const troca = await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${RODEIO}/trocar-hub`, headers: { authorization: `Bearer ${cloud.jwt.sign({ sub: direcao?.id ?? "", tenant_id: TENANT })}` }, payload: { client_mutation_id: v7(), device_novo: v7(), ultima_seq: 1, motivo: "O notebook do parque queimou na chuva" } });
    expect(troca.statusCode, troca.body).toBe(200);
    expect(await nuvem.db.$count(hub_substituicoes)).toBe(1);
    expect(await nuvem.db.$count(audit_logs, eq(audit_logs.acao, "TROCAR_HUB"))).toBe(1);
    expect(await nuvem.db.$count(hub_authorities, eq(hub_authorities.device_id, hubDeviceId))).toBe(0);
    expect((await pedir("GET", "posicao")).statusCode).toBe(409);
    await expect(devolverPerdidos(local.db, nuvemDoHub, false)).rejects.toBeInstanceOf(ErroHubTrocado);
    await expect(devolverPerdidos(local.db, { ...nuvemDoHub, token: "credencial-que-a-nuvem-nao-reconhece-de-jeito-nenhum" }, false)).rejects.toBeInstanceOf(ErroEntradas);
    expect(await local.db.$count(local_event_store, eq(local_event_store.sync_status, "SENT"))).toBe(1);
  } finally { await op.encerrar(); }
});

it("numa nuvem que nunca anotou nada para o Hub, o diário também começa à frente", async () => {
  const copia = await modelo.copiar(), { client, db } = await openDatabase({ url: copia.url("hub.db") });
  try {
    await adiantarDiario(client);
    expect((await client.execute("SELECT seq FROM sqlite_sequence WHERE name = 'entradas_hub'")).rows.map(({ seq }) => seq)).toEqual([FOLGA_DO_DIARIO]);
    expect(await db.$count(entradas_hub)).toBe(0);
  } finally { client.close(); await copia.apagar(); }
});
