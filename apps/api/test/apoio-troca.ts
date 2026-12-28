import { createServer } from "node:http";
import { asc, eq } from "drizzle-orm";
import { computadorParqueSchema } from "@gestao-campeira/contracts";
import { local_event_store, openDatabase } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect } from "vitest";
import { z } from "zod";
import { receberEntradas } from "../src/sync/entradas.js";
import { RODEIO, TENANT } from "./apoio-operacao.js";
import type { Banco, Operacao } from "./apoio-operacao.js";

export const MOTIVO = "O notebook do parque molhou e não liga mais";
type Papel = Parameters<Operacao["get"]>[1];

/** Sessão da mesma pessoa na nuvem, que não aceita a do Hub. */
const naNuvem = ({ cloud, hub, tokens }: Operacao, papel: Papel) => cloud.jwt.sign({ sub: z.object({ sub: z.string() }).parse(hub.jwt.decode(tokens[papel])).sub, tenant_id: TENANT });
export const painel = (op: Operacao, papel: Papel = "DIRETOR_CAMPEIRO", rodeioId = RODEIO) => op.cloud.inject({ method: "GET", url: `/api/v1/rodeios/${rodeioId}/hub`, headers: { authorization: `Bearer ${naNuvem(op, papel)}` } });
export const verComputador = async (op: Operacao, rodeioId = RODEIO) => {
  const resposta = await painel(op, "DIRETOR_CAMPEIRO", rodeioId);
  expect(resposta.statusCode, resposta.body).toBe(200);
  return computadorParqueSchema.parse(resposta.json());
};
let enderecos = 0;
export const trocar = (op: Operacao, corpo: object, papel: Papel = "DIRETOR_CAMPEIRO", rodeioId = RODEIO) => op.cloud.inject({ method: "POST", url: `/api/v1/rodeios/${rodeioId}/trocar-hub`, remoteAddress: `10.7.0.${++enderecos}`, headers: { authorization: `Bearer ${naNuvem(op, papel)}` },
  payload: { client_mutation_id: v7(), motivo: MOTIVO, ...corpo } });
/** Troca pelo número que a nuvem mostra na hora, como a tela faz. */
export async function assinarTroca(op: Operacao, device_novo: string, rodeioId = RODEIO): Promise<number> {
  const ultima_seq = (await verComputador(op, rodeioId)).atual?.ultima_seq ?? -1, resposta = await trocar(op, { device_novo, ultima_seq }, "DIRETOR_CAMPEIRO", rodeioId);
  expect(resposta.statusCode, resposta.body).toBe(200);
  expect(computadorParqueSchema.parse(resposta.json())).toMatchObject({ atual: { device_id: device_novo, ultima_seq }, impedimento: null });
  return ultima_seq;
}

/** A nuvem de verdade, vista por um computador que ficou na versão anterior: cada objeto da resposta traz uma coluna que ele não conhece. */
export async function comNuvemAtualizada<T>({ ligacao }: Operacao, usar: (cloudApiUrl: string) => Promise<T>): Promise<T> {
  const acrescentar = (valor: unknown): unknown => Array.isArray(valor) ? valor.map(acrescentar)
    : valor && typeof valor === "object" ? { ...Object.fromEntries(Object.entries(valor).map(([campo, dentro]) => [campo, acrescentar(dentro)])), coluna_nova: 7 } : valor;
  const nuvem = createServer((pedido, resposta) => void (async () => {
    const real = await fetch(new URL(pedido.url ?? "/", ligacao.cloudApiUrl), { headers: { authorization: pedido.headers.authorization ?? "", "x-hub-device-id": z.string().parse(pedido.headers["x-hub-device-id"]) } });
    resposta.writeHead(real.status, { "content-type": "application/json" }).end(JSON.stringify(acrescentar(await real.json())));
  })());
  await new Promise<void>((pronta) => { nuvem.listen(0, "127.0.0.1", pronta); });
  try { return await usar(`http://127.0.0.1:${z.object({ port: z.number() }).parse(nuvem.address()).port}`); }
  finally { nuvem.closeAllConnections(); nuvem.close(); }
}

/** Outro computador, com banco próprio, ligado à mesma nuvem. */
export async function ligarComputador(op: Operacao, arquivo: string, device: string, extra: Parameters<Operacao["reabrirHub"]>[0] = {}) {
  const banco = await openDatabase({ url: op.url(arquivo) }), api = await op.reabrirHub({ ...op.ligacao, databaseUrl: op.url(arquivo), hubDeviceId: device, ...extra });
  const credencial = { authorization: `Bearer ${op.ligacao.hubSyncToken}` };
  const recuperar = (client_mutation_id = v7(), rodeioId = RODEIO) => api.inject({ method: "POST", url: `/api/v1/sync/recuperar/${rodeioId}`, headers: credencial, payload: { client_mutation_id } });
  const post = (caminho: string, papel: Papel, payload: object) => api.inject({ method: "POST", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${op.tokens[papel]}` }, payload });
  const get = (caminho: string, papel: Papel) => api.inject({ method: "GET", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${op.tokens[papel]}` } });
  /** Envia à nuvem o que este computador gravou e ainda não mandou. */
  async function sincronizar(): Promise<string[]> {
    const linhas = await banco.db.select().from(local_event_store).where(eq(local_event_store.sync_status, "PENDING")).orderBy(asc(local_event_store.seq));
    for (const linha of linhas) {
      const evento = { seq: linha.seq, client_mutation_id: linha.client_mutation_id, device_id: linha.device_id, tenant_id: linha.tenant_id, rodeio_id: linha.rodeio_id, ...(linha.cancha_id ? { cancha_id: linha.cancha_id } : {}),
        actor_user_id: linha.actor_user_id, event_type: linha.event_type, occurred_at: linha.occurred_at, payload: z.record(z.string(), z.unknown()).parse(JSON.parse(linha.payload_json)) };
      const resposta = await op.cloud.inject({ method: "POST", url: "/api/v1/sync/events", headers: { ...credencial, "x-hub-device-id": device }, payload: [evento] });
      expect(resposta.statusCode, `${linha.event_type}: ${resposta.body}`).toBe(200);
      await banco.db.update(local_event_store).set({ sync_status: "SENT", sent_at: new Date().toISOString() }).where(eq(local_event_store.seq, linha.seq));
    }
    return linhas.map(({ event_type }) => event_type);
  }
  const receber = async () => (await receberEntradas(banco.db, { cloudApiUrl: op.ligacao.cloudApiUrl, token: op.ligacao.hubSyncToken, hubDeviceId: device, sinal: new AbortController().signal })).entradas;
  const encerrar = async () => { banco.client.close(); await api.close(); };
  return { api, banco, recuperar, post, get, sincronizar, receber, encerrar };
}

export type Computador = Awaited<ReturnType<typeof ligarComputador>>;

/** Todas as linhas de todas as tabelas. Fora ficam só as que cada computador preenche por conta própria. */
export async function copiarBanco({ client }: Banco): Promise<Record<string, string[]>> {
  const proprias = ["__drizzle_migrations", "mutation_receipts", "entradas_hub_cursores", "impressoes", "preflight_impressoes"];
  const tabelas = (await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).rows.map(({ name }) => String(name)).filter((nome) => !proprias.includes(nome));
  const copia: Record<string, string[]> = {};
  for (const tabela of tabelas) {
    const { rows, columns } = await client.execute(`SELECT * FROM "${tabela}"`);
    // Quando o registro saiu e em quantas tentativas é da fila de cada computador; o registro em si precisa ser o mesmo.
    const colunas = columns.map((nome, indice) => ({ nome, indice })).filter(({ nome }) => tabela !== "local_event_store" || !["attempts", "sent_at", "last_error"].includes(nome));
    copia[tabela] = rows.map((linha) => JSON.stringify(colunas.map(({ nome, indice }) => [nome, linha[indice]]))).sort();
  }
  return copia;
}
