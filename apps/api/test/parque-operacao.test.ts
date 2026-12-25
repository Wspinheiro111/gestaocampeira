import { eq } from "drizzle-orm";
import { rodeiosDoComputadorSchema } from "@gestao-campeira/contracts";
import { computadores_parque, hub_eventos } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { afterAll, beforeAll, expect, it } from "vitest";
import { prepararBancos } from "./apoio-bancos.js";
import { INDIVIDUAL, iniciarOperacao, prepararFinais, RODEIO, TENANT } from "./apoio-operacao.js";
import { cadastrarComputador, prepararPacote } from "./apoio-parque.js";
import { assinarTroca, copiarBanco, ligarComputador, MOTIVO, trocar, verComputador } from "./apoio-troca.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>, pacote: Awaited<ReturnType<typeof prepararPacote>>;
beforeAll(async () => { [modelo, pacote] = [await prepararBancos("camp-parque-operacao", { "cloud.db": "demonstracao", "hub.db": "vazio", "novo.db": "vazio" }), await prepararPacote()]; }, 40_000);
afterAll(async () => { await modelo.apagar(); await pacote.apagar(); });

it("o reserva instalado com código entra na troca, refaz o rodeio e segue enviando com a senha dele", async () => {
  const op = await iniciarOperacao(modelo, (db) => prepararFinais(db, 3), pacote.config);
  try {
    const reserva = await cadastrarComputador(op.nuvem.db, TENANT, "Notebook reserva");
    const balcao = await cadastrarComputador(op.nuvem.db, TENANT, "Notebook do balcão"), ultimo = await cadastrarComputador(op.nuvem.db, TENANT, "Notebook da copa");
    const sessao_caixa_id = await op.abrirCaixa();
    await op.sincronizar();
    expect(await verComputador(op)).toMatchObject({ instalacao: true, atual: { nome: null }, reservas: [{ device_id: reserva.device, nome: "Notebook reserva" }, { nome: "Notebook do balcão" }, { nome: "Notebook da copa" }] });
    for (const [i, { device }] of [reserva, balcao, ultimo].entries()) await op.nuvem.db.update(computadores_parque).set({ endereco: `https://192.168.0.${i + 1}` }).where(eq(computadores_parque.device_id, device));
    const papel = async (token: string) => rodeiosDoComputadorSchema.parse((await op.cloud.inject({ method: "GET", url: "/api/v1/sync/rodeios", headers: { authorization: `Bearer ${token}` } })).json()).rodeios.find(({ id }) => id === RODEIO);
    expect(await papel(reserva.token)).toMatchObject({ acao: "OUTRO", endereco_anterior: null });

    // Antes da troca, a senha do reserva abre a conversa com a nuvem, mas o rodeio é de outro.
    const como = (device: string, token = reserva.token) => ({ authorization: `Bearer ${token}`, "x-hub-device-id": device });
    const entradas = (device: string) => op.cloud.inject({ method: "GET", url: `/api/v1/sync/entradas/${RODEIO}?desde=0`, headers: como(device) });
    expect((await entradas(reserva.device)).json().erro).toBe("Hub sem autoridade para este rodeio.");
    expect((await entradas(op.ligacao.hubDeviceId)).statusCode).toBe(403);
    const reivindicar = await op.cloud.inject({ method: "POST", url: `/api/v1/sync/claim/${RODEIO}`, headers: { authorization: `Bearer ${reserva.token}` }, payload: { client_mutation_id: v7(), device_id: op.ligacao.hubDeviceId, ultima_seq: 0 } });
    expect(reivindicar.statusCode).toBe(403);

    await assinarTroca(op, reserva.device);
    expect(await verComputador(op)).toMatchObject({ atual: { device_id: reserva.device, nome: "Notebook reserva" }, reservas: [{ nome: "Notebook do balcão" }, { nome: "Notebook da copa" }] });
    // O antigo foi configurado à mão: a nuvem não sabe em que endereço ele atendia.
    expect(await papel(reserva.token)).toMatchObject({ acao: "RECUPERAR", endereco_anterior: null });
    const novo = await ligarComputador({ ...op, ligacao: { ...op.ligacao, hubSyncToken: reserva.token } }, "novo.db", reserva.device);
    try {
      const recuperado = await novo.recuperar();
      expect(recuperado.statusCode, recuperado.body).toBe(200);
      // A troca e a auditoria dela só existem no computador novo; o resto do banco é igual.
      const [refeito, perdido] = [await copiarBanco(novo.banco), await copiarBanco(op.local)];
      expect(refeito.hub_substituicoes).toHaveLength(1);
      expect({ ...refeito, hub_substituicoes: [], audit_logs: perdido.audit_logs }).toEqual(perdido);
      const venda = await novo.post(`rodeios/${RODEIO}/inscricoes/turbo`, "SECRETARIA", { client_mutation_id: v7(), device_id: "balcao", sessao_caixa_id, modalidade_id: INDIVIDUAL, membros: [{ cpf: "39053344705", nome: "Ana Luiza Fagundes" }], metodo: "DINHEIRO" });
      expect(venda.statusCode, venda.body).toBe(201);
      const antes = await op.nuvem.db.$count(hub_eventos, eq(hub_eventos.rodeio_id, RODEIO)), enviados = await novo.sincronizar();
      expect(enviados).not.toHaveLength(0);
      expect(await op.nuvem.db.$count(hub_eventos, eq(hub_eventos.rodeio_id, RODEIO))).toBe(antes + enviados.length);
      await novo.receber();
      // O antigo, com a credencial escrita à mão, já não fala por este rodeio.
      expect((await op.lerEntradas(0)).json().erro).toContain("trocado por outro");

      // Outra troca: os aparelhos procuram o reserva, que funcionou. O do balcão é escolhido, não chega a ligar, e o da copa entra no lugar dos dois.
      await assinarTroca(op, balcao.device); expect(await papel(balcao.token)).toMatchObject({ acao: "RECUPERAR", endereco_anterior: "https://192.168.0.1" });
      await assinarTroca(op, ultimo.device); expect(await papel(ultimo.token)).toMatchObject({ acao: "RECUPERAR", endereco_anterior: "https://192.168.0.1" }); expect(await papel(balcao.token)).toMatchObject({ acao: "OUTRO" });
    } finally { await novo.encerrar(); }
  } finally { await op.encerrar(); }
}, 40_000);

it("não troca por computador que a direção já retirou", async () => {
  const op = await iniciarOperacao(modelo, undefined, pacote.config);
  try {
    const { device } = await cadastrarComputador(op.nuvem.db, TENANT), cabecalho = { authorization: `Bearer ${op.cloud.jwt.sign({ sub: op.cloud.jwt.decode<{ sub: string }>(op.tokens.PATRAO)?.sub, tenant_id: TENANT })}` };
    const retirada = await op.cloud.inject({ method: "POST", url: "/api/v1/entidade/computadores/retirar", headers: cabecalho, payload: { client_mutation_id: v7(), device_id: device, motivo: MOTIVO } });
    expect(retirada.statusCode, retirada.body).toBe(200);
    const resposta = await trocar(op, { device_novo: device, ultima_seq: (await verComputador(op)).atual?.ultima_seq ?? 0 });
    expect([resposta.statusCode, resposta.json().erro]).toEqual([409, "Este computador não está mais disponível. Escolha outro reserva ou instale um agora."]);
  } finally { await op.encerrar(); }
}, 40_000);
