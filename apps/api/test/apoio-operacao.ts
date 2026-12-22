import { asc, eq } from "drizzle-orm";
import { audit_logs, inscricao_membros, inscricoes, local_event_store, openDatabase, ordem_chamada, pre_inscricoes_fila, transacoes_financeiras, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";
import type { prepararBancos } from "./apoio-bancos.js";

export const TENANT = "018f7f11-0000-7000-8000-000000000001", RODEIO = "018f7f11-0000-7000-8000-000000000002", CANCHA = "018f7f11-0000-7000-8000-000000000004";
export const DUPLA = "018f7f11-0000-7000-8000-000000000014", DUELO = "018f7f11-0000-7000-8000-000000000015", VACA = "018f7f11-0000-7000-8000-000000000017", INDIVIDUAL = "018f7f11-0000-7000-8000-000000000018", CATEGORIA_VACA = "018f7f11-0000-7000-8000-000000000019";
const syncToken = "credencial-de-sincronizacao-exclusiva-para-teste";
const PAPEIS = ["PATRAO", "DIRETOR_CAMPEIRO", "JUIZ_CHEFE", "JUIZ", "NARRADOR", "SECRETARIA"] as const;
type Papel = typeof PAPEIS[number];
export type Banco = Awaited<ReturnType<typeof openDatabase>>;
type Modelo = Awaited<ReturnType<typeof prepararBancos>>;

/** Nuvem e Hub reais com o rodeio de demonstração em andamento. `preparar` ajusta a nuvem antes de o Hub copiar os dados. */
export async function iniciarOperacao(modelo: Modelo, preparar?: (nuvem: Banco["db"]) => Promise<unknown>) {
  const copia = await modelo.copiar();
  const hubDeviceId = v7();
  const nuvem = await openDatabase({ url: copia.url("cloud.db") }), local = await openDatabase({ url: copia.url("hub.db") });
  await preparar?.(nuvem.db);
  const opcoes = { jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", portalUrl: "https://rodeio.example" };
  const cloud = await criarApi({ ...opcoes, databaseUrl: copia.url("cloud.db"), hubSyncCredentials: [{ tenantId: TENANT, token: syncToken }] });
  const cloudApiUrl = await cloud.listen({ host: "127.0.0.1", port: 0 });
  const hub = await criarApi({ ...opcoes, databaseUrl: copia.url("hub.db"), servico: "HUB", cloudApiUrl, hubSyncToken: syncToken, hubDeviceId });
  const contas = await nuvem.db.select().from(usuarios).where(eq(usuarios.tenant_id, TENANT));
  const token = (papel: Papel) => {
    const conta = contas.find(({ role }) => role === papel);
    if (!conta) throw new Error(`Conta ausente: ${papel}`);
    return hub.jwt.sign({ sub: conta.id, tenant_id: TENANT, rodeio_id: RODEIO });
  };
  const tokens = { PATRAO: token("PATRAO"), DIRETOR_CAMPEIRO: token("DIRETOR_CAMPEIRO"), JUIZ_CHEFE: token("JUIZ_CHEFE"), JUIZ: token("JUIZ"), NARRADOR: token("NARRADOR"), SECRETARIA: token("SECRETARIA") };
  const login = await cloud.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: "patrao@sentinela.com.br", senha: "campeira123" } });
  const inicio = await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${RODEIO}/iniciar-operacao`, headers: { authorization: `Bearer ${login.json().token}` }, payload: { client_mutation_id: v7() } });
  expect(inicio.statusCode, inicio.body).toBe(200);
  const transferencia = await hub.inject({ method: "POST", url: `/api/v1/sync/bootstrap/${RODEIO}`, headers: { authorization: `Bearer ${syncToken}` }, payload: { client_mutation_id: v7() } });
  expect(transferencia.statusCode, transferencia.body).toBe(200);

  const post = (caminho: string, papel: Papel, payload: object) => hub.inject({ method: "POST", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${tokens[papel]}` }, payload });
  async function abrirCaixa(): Promise<string> {
    const resposta = await post("financeiro/caixa/abrir", "SECRETARIA", { client_mutation_id: v7(), rodeio_id: RODEIO, device_id: "balcao", saldo_inicial_centavos: 0 });
    expect(resposta.statusCode, resposta.body).toBe(201);
    return resposta.json().sessao_id;
  }
  async function sortear(modalidadeId: string): Promise<string> {
    const resposta = await post(`modalidades/${modalidadeId}/voltas/gerar-ordem`, "DIRETOR_CAMPEIRO", { client_mutation_id: v7(), cancha_id: CANCHA, device_id: "diretor" });
    expect(resposta.statusCode, resposta.body).toBe(201);
    return resposta.json().volta_id;
  }
  /** Põe a primeira equipe na brete. Daí em diante, cada equipe concluída já chama a próxima. */
  async function chamarPrimeira(): Promise<void> {
    const resposta = await post(`canchas/${CANCHA}/chamar-proximo`, "NARRADOR", { client_mutation_id: v7(), device_id: "cockpit" });
    expect(resposta.statusCode, resposta.body).toBe(200);
  }
  const ordem = (voltaId: string, banco = local) => banco.db.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, voltaId)).orderBy(asc(ordem_chamada.posicao));
  const integrantes = (inscricaoId: string, banco = local) => banco.db.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricaoId)).orderBy(asc(inscricao_membros.ordem_na_equipe));
  async function julgar(voltaId: string, inscricaoId: string, resultado: "POSITIVA" | "NEGATIVA"): Promise<string> {
    let ultimo = "";
    for (const { competidor_id } of await integrantes(inscricaoId)) {
      const resposta = await post(`canchas/${CANCHA}/julgamentos`, "JUIZ", { client_mutation_id: v7(), volta_id: voltaId, inscricao_id: inscricaoId, competidor_id, numero_tentativa: 1, resultado_binario: resultado, device_id: "tablet", occurred_at: new Date().toISOString() });
      expect(resposta.statusCode, resposta.body).toBe(201);
      ultimo = resposta.json().julgamento_id;
    }
    return ultimo;
  }

  let sincronizados = 0;
  const enviar = (eventos: object[]) => cloud.inject({ method: "POST", url: "/api/v1/sync/events", headers: { authorization: `Bearer ${syncToken}`, "x-hub-device-id": hubDeviceId }, payload: eventos });
  /** Eventos ainda não enviados, no formato que o serviço do Hub usa. */
  async function pendentes() {
    const linhas = await local.db.select().from(local_event_store).orderBy(asc(local_event_store.seq));
    return linhas.slice(sincronizados).map((item) => ({ seq: item.seq, client_mutation_id: item.client_mutation_id, device_id: item.device_id, tenant_id: item.tenant_id, rodeio_id: item.rodeio_id,
      ...(item.cancha_id ? { cancha_id: item.cancha_id } : {}), actor_user_id: item.actor_user_id, event_type: item.event_type, occurred_at: item.occurred_at, payload: z.record(z.string(), z.unknown()).parse(JSON.parse(item.payload_json)) }));
  }
  /** Envia tudo o que falta, um a um, e repete cada envio: a nuvem precisa aceitar a repetição sem duplicar nada. */
  async function sincronizar(): Promise<string[]> {
    const eventos = await pendentes();
    for (const evento of eventos) {
      const resposta = await enviar([evento]);
      expect(resposta.statusCode, `${evento.event_type}: ${resposta.body}`).toBe(200);
      expect((await enviar([evento])).json()).toEqual(resposta.json());
    }
    sincronizados += eventos.length;
    return eventos.map(({ event_type }) => event_type);
  }
  const retrato = async ({ db }: Banco) => ({
    inscricoes: await db.select().from(inscricoes).orderBy(asc(inscricoes.id)), integrantes: await db.select().from(inscricao_membros).orderBy(asc(inscricao_membros.id)),
    ordem: await db.select().from(ordem_chamada).orderBy(asc(ordem_chamada.id)), pagamentos: await db.select().from(transacoes_financeiras).orderBy(asc(transacoes_financeiras.id)),
    prefila: await db.select().from(pre_inscricoes_fila).orderBy(asc(pre_inscricoes_fila.id)), auditoria: await db.select().from(audit_logs).orderBy(asc(audit_logs.id)),
  });
  return {
    cloud, hub, nuvem, local, tokens, post, abrirCaixa, sortear, chamarPrimeira, ordem, integrantes, julgar, pendentes, enviar, sincronizar, retrato,
    async encerrar() { local.client.close(); nuvem.client.close(); await hub.close(); await cloud.close(); await copia.apagar(); },
  };
}
export type Operacao = Awaited<ReturnType<typeof iniciarOperacao>>;
