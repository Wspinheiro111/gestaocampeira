import { asc, eq, inArray } from "drizzle-orm";
import { audit_logs, canchas, creditos_competidores, homologacao_pin, inscricao_membros, inscricoes, local_event_store, modalidades, openDatabase, ordem_chamada, pre_inscricoes_fila, premiacoes_homologadas, rodeios, transacoes_financeiras, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { cobrancaPublicaSchema, TERMO_INSCRICAO } from "@gestao-campeira/contracts";
import { v7 } from "uuid";
import { expect } from "vitest";
import { z } from "zod";
import { assinarSandbox, CABECALHO_SANDBOX } from "../src/adapters/sandbox.js";
import { criarApi } from "../src/app.js";
import { receberEntradas } from "../src/sync/entradas.js";
import type { prepararBancos } from "./apoio-bancos.js";

export const TENANT = "018f7f11-0000-7000-8000-000000000001", RODEIO = "018f7f11-0000-7000-8000-000000000002", CANCHA = "018f7f11-0000-7000-8000-000000000004";
export const DUPLA = "018f7f11-0000-7000-8000-000000000014", DUELO = "018f7f11-0000-7000-8000-000000000015", QUARTETO = "018f7f11-0000-7000-8000-000000000016", VACA = "018f7f11-0000-7000-8000-000000000017", INDIVIDUAL = "018f7f11-0000-7000-8000-000000000018", CATEGORIA_VACA = "018f7f11-0000-7000-8000-000000000019";
export const SLUG = "38-rodeio-santo-angelo";
const syncToken = "credencial-de-sincronizacao-exclusiva-para-teste";
export const SEGREDO_WEBHOOK = "segredo-do-sandbox-exclusivo-para-teste-automatizado";
const PAPEIS = ["PATRAO", "DIRETOR_CAMPEIRO", "JUIZ_CHEFE", "JUIZ", "NARRADOR", "SECRETARIA"] as const;
type Papel = typeof PAPEIS[number];
export type Banco = Awaited<ReturnType<typeof openDatabase>>;
type Modelo = Awaited<ReturnType<typeof prepararBancos>>;

type Cloud = Awaited<ReturnType<typeof criarApi>>;
/** Aviso assinado do provedor de demonstração, no mesmo caminho do provedor real. */
export async function avisarPagamento(cloud: Cloud, transacaoId: string, valor_centavos: number, sentido: "PAGO" | "ESTORNADO" | "CANCELADO" | "CONFERIR", estornado_centavos?: number) {
  const corpo = JSON.stringify({ id: `evt_${v7()}`, sentido, estornado_centavos, gateway_payment_id: `sbx_${transacaoId}`, valor_centavos, liquido_centavos: valor_centavos - 199 });
  const resposta = await cloud.inject({ method: "POST", url: "/api/v1/financeiro/webhooks/sandbox", headers: { "content-type": "application/json", [CABECALHO_SANDBOX]: assinarSandbox(corpo, SEGREDO_WEBHOOK) }, payload: corpo });
  expect(resposta.statusCode, resposta.body).toBe(200);
  return resposta.json().situacao;
}

export type Compra = { inscricao_id: string; transacao_id: string; codigo: string; valor: number };

/** Compra pelo checkout público; o pagamento só entra quando o provedor avisar. */
export async function comprar(cloud: Cloud, db: Banco["db"], membro: { cpf: string; nome: string; data_nascimento: string; genero: string }, modalidade_id = INDIVIDUAL): Promise<Compra> {
  const resposta = await cloud.inject({ method: "POST", url: `/api/v1/publico/rodeios/${SLUG}/checkout`, payload: {
    client_mutation_id: v7(), modalidade_id, membros: [membro], metodo: "PIX", pagador: { nome: membro.nome, cpf: membro.cpf }, termo_aceite_versao: TERMO_INSCRICAO.versao, ciente_sem_reembolso: true } });
  expect(resposta.statusCode, resposta.body).toBe(201);
  const { inscricao_id, codigo_formacao } = cobrancaPublicaSchema.parse(resposta.json());
  const [transacao] = await db.select().from(transacoes_financeiras).where(eq(transacoes_financeiras.inscricao_id, inscricao_id));
  if (!transacao) throw new Error("Cobrança ausente.");
  return { inscricao_id, codigo: codigo_formacao, transacao_id: transacao.id, valor: transacao.valor_bruto_centavos };
}

/**
 * Prepara o Tiro de Laço Individual com uma volta classificatória de uma armada e deixa pagas as primeiras inscrições.
 * O pagamento entra como dado da fixture, sem simular gateway.
 */
export async function prepararFinais(db: Banco["db"], quantidade: number, ajustes: Record<string, unknown> = {}): Promise<string[]> {
  const lista = await db.select({ id: inscricoes.id }).from(inscricoes).where(eq(inscricoes.modalidade_id, INDIVIDUAL)).orderBy(asc(inscricoes.id)).limit(quantidade);
  expect(lista).toHaveLength(quantidade);
  await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(inArray(inscricoes.id, lista.map(({ id }) => id)));
  const regras = { modo_avaliacao: "ACUMULATIVO_FORCAS", armadas_por_volta: 1, voltas_classificatorias: 1, forcas: [{ nome: "A", min_armadas: 1, max_armadas: 1 }, { nome: "B", min_armadas: 0, max_armadas: 0 }],
    desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: true, premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { "1": 50000, "2": 25000 } }, ...ajustes };
  await db.update(modalidades).set({ modo_avaliacao: z.enum(["ACUMULATIVO_FORCAS", "ELIMINACAO_DIRETA"]).parse(regras.modo_avaliacao), intervalo_minimo_descanso: 0, config_regras_json: JSON.stringify(regras) }).where(eq(modalidades.id, INDIVIDUAL));
  return lista.map(({ id }) => id);
}

/** Nuvem e Hub reais com o rodeio de demonstração em andamento. `preparar` ajusta a nuvem antes de o Hub copiar os dados. */
export async function iniciarOperacao(modelo: Modelo, preparar?: (nuvem: Banco["db"], cloud: Cloud) => Promise<unknown>, instalacao?: Parameters<typeof criarApi>[0]["instalacao"]) {
  const copia = await modelo.copiar();
  const hubDeviceId = v7();
  const nuvem = await openDatabase({ url: copia.url("cloud.db") }), local = await openDatabase({ url: copia.url("hub.db") });
  const opcoes = { jwtSecret: "chave-exclusiva-de-teste-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", portalUrl: "https://rodeio.example" };
  const cloud = await criarApi({ ...opcoes, databaseUrl: copia.url("cloud.db"), hubSyncCredentials: [{ tenantId: TENANT, token: syncToken }], ...(instalacao ? { instalacao } : {}),
    pagamentos: [{ provedor: "SANDBOX", segredoWebhook: SEGREDO_WEBHOOK, taxas: { pix: { fixoCentavos: 199, percentualBps: 0 }, cartao: { fixoCentavos: 49, percentualBps: 299 } } }] });
  await preparar?.(nuvem.db, cloud);
  const cloudApiUrl = await cloud.listen({ host: "127.0.0.1", port: 0 });
  const hub = await criarApi({ ...opcoes, databaseUrl: copia.url("hub.db"), servico: "HUB", cloudApiUrl, hubSyncToken: syncToken, hubDeviceId });
  const contas = await nuvem.db.select().from(usuarios).where(eq(usuarios.tenant_id, TENANT));
  const tokensDe = (rodeio_id: string) => {
    const token = (papel: Papel) => {
      const conta = contas.find(({ role }) => role === papel);
      if (!conta) throw new Error(`Conta ausente: ${papel}`);
      return hub.jwt.sign({ sub: conta.id, tenant_id: TENANT, rodeio_id });
    };
    return { PATRAO: token("PATRAO"), DIRETOR_CAMPEIRO: token("DIRETOR_CAMPEIRO"), JUIZ_CHEFE: token("JUIZ_CHEFE"), JUIZ: token("JUIZ"), NARRADOR: token("NARRADOR"), SECRETARIA: token("SECRETARIA") };
  };
  const tokens = tokensDe(RODEIO);
  const login = await cloud.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: "patrao@sentinela.com.br", senha: "campeira123" } });
  /** Início na nuvem pelo patrão. Sem pré-voo aprovado, só com a exceção assinada. */
  async function iniciarNaNuvem(rodeioId: string, extra: object = {}): Promise<void> {
    const inicio = await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${rodeioId}/iniciar-operacao`, headers: { authorization: `Bearer ${login.json().token}` }, payload: { client_mutation_id: v7(), ...extra } });
    expect(inicio.statusCode, inicio.body).toBe(200);
  }
  const carregarNoHub = (rodeioId: string, api: Cloud = hub) => api.inject({ method: "POST", url: `/api/v1/sync/bootstrap/${rodeioId}`, headers: { authorization: `Bearer ${syncToken}` }, payload: { client_mutation_id: v7() } });
  await iniciarNaNuvem(RODEIO);
  const transferencia = await carregarNoHub(RODEIO);
  expect(transferencia.statusCode, transferencia.body).toBe(200);

  /** Configuração que liga um Hub a esta nuvem, para o teste abrir outro notebook ou trocar o banco. */
  const ligacao = { cloudApiUrl, hubSyncToken: syncToken, hubDeviceId };
  /** Outro processo do Hub no mesmo banco, como depois de reiniciar o notebook. Sem nuvem configurada, a menos que o teste informe. */
  const reabrirHub = (extra: Partial<Parameters<typeof criarApi>[0]> = {}) => criarApi({ ...opcoes, databaseUrl: copia.url("hub.db"), servico: "HUB", ...extra });
  const no = (rodeioId: string, credenciais = tokensDe(rodeioId)) => ({
    token: (papel: Papel) => credenciais[papel],
    get: (caminho: string, papel: Papel) => hub.inject({ method: "GET", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${credenciais[papel]}` } }),
    post: (caminho: string, papel: Papel, payload: object) => hub.inject({ method: "POST", url: `/api/v1/${caminho}`, headers: { authorization: `Bearer ${credenciais[papel]}` }, payload }),
  });
  const { get, post } = no(RODEIO, tokens);
  async function abrirCaixa(): Promise<string> {
    const resposta = await post("financeiro/caixa/abrir", "SECRETARIA", { client_mutation_id: v7(), rodeio_id: RODEIO, device_id: "balcao", saldo_inicial_centavos: 0 });
    expect(resposta.statusCode, resposta.body).toBe(201);
    return resposta.json().sessao_id;
  }
  async function sortear(modalidadeId: string, volta_id?: string): Promise<string> {
    const resposta = await post(`modalidades/${modalidadeId}/voltas/gerar-ordem`, "DIRETOR_CAMPEIRO", { client_mutation_id: v7(), cancha_id: CANCHA, device_id: "diretor", ...(volta_id ? { volta_id } : {}) });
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

  /** Julga a volta inteira na ordem sorteada, com o resultado que cada inscrição recebeu no teste. */
  async function correrVolta(voltaId: string, resultados: Readonly<Record<string, "POSITIVA" | "NEGATIVA">>, quantas = Number.POSITIVE_INFINITY): Promise<void> {
    await chamarPrimeira();
    for (const { inscricao_id } of (await ordem(voltaId)).slice(0, quantas)) await julgar(voltaId, inscricao_id, resultados[inscricao_id] ?? "NEGATIVA");
  }
  const versaoDaPrevia = async (voltaId: string): Promise<string> => {
    const resposta = await get(`canchas/${CANCHA}/voltas/${voltaId}/previa-homologacao`, "DIRETOR_CAMPEIRO");
    expect(resposta.statusCode, resposta.body).toBe(200);
    return resposta.json().versao;
  };
  /** Assina a volta como diretor. O endereço varia para o limite de tentativas de PIN não interferir no cenário. */
  let assinaturas = 0;
  async function homologar(voltaId: string, extra: object = {}) {
    const versao_previa = await versaoDaPrevia(voltaId);
    return hub.inject({ method: "POST", url: `/api/v1/canchas/${CANCHA}/voltas/${voltaId}/homologar`, remoteAddress: `10.1.0.${++assinaturas}`, headers: { authorization: `Bearer ${tokens.DIRETOR_CAMPEIRO}` },
      payload: { client_mutation_id: v7(), device_id: "diretor", pin: "222222", motivo: "Conferência da comissão julgadora", versao_previa, ...extra } });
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
      await local.db.update(local_event_store).set({ sync_status: "SENT", sent_at: new Date().toISOString() }).where(eq(local_event_store.seq, evento.seq));
    }
    sincronizados += eventos.length;
    return eventos.map(({ event_type }) => event_type);
  }
  /** Busca na nuvem o que nasceu lá depois do início: pré-filas e pagamentos online. */
  const receber = async () => (await receberEntradas(local.db, { cloudApiUrl, token: syncToken, hubDeviceId, sinal: new AbortController().signal })).entradas;
  const lerEntradas = (desde: number, credencial = syncToken, device = hubDeviceId, rodeio = RODEIO) => cloud.inject({ method: "GET", url: `/api/v1/sync/entradas/${rodeio}?desde=${desde}`, headers: { authorization: `Bearer ${credencial}`, "x-hub-device-id": device } });
  const retrato = async ({ db }: Banco, rodeioId = RODEIO) => ({
    inscricoes: await db.select().from(inscricoes).orderBy(asc(inscricoes.id)), integrantes: await db.select().from(inscricao_membros).orderBy(asc(inscricao_membros.id)),
    ordem: await db.select().from(ordem_chamada).orderBy(asc(ordem_chamada.id)), pagamentos: await db.select().from(transacoes_financeiras).orderBy(asc(transacoes_financeiras.id)),
    prefila: await db.select().from(pre_inscricoes_fila).orderBy(asc(pre_inscricoes_fila.id)), auditoria: await db.select().from(audit_logs).orderBy(asc(audit_logs.id)),
    voltas: await db.select().from(voltas_baterias).orderBy(asc(voltas_baterias.id)), canchas: await db.select({ id: canchas.id, volta_ativa_id: canchas.volta_ativa_id }).from(canchas).orderBy(asc(canchas.id)),
    premiacoes: await db.select().from(premiacoes_homologadas).orderBy(asc(premiacoes_homologadas.id)), pins: await db.select().from(homologacao_pin).orderBy(asc(homologacao_pin.id)),
    creditos: await db.select().from(creditos_competidores).orderBy(asc(creditos_competidores.id)), rodeio: await db.select({ status: rodeios.status, updated_at: rodeios.updated_at }).from(rodeios).where(eq(rodeios.id, rodeioId)),
  });
  return {
    cloud, hub, nuvem, local, tokens, no, iniciarNaNuvem, carregarNoHub, ligacao, url: copia.url, reabrirHub, get, post, abrirCaixa, sortear, chamarPrimeira, ordem, integrantes, julgar, correrVolta, homologar, pendentes, enviar, sincronizar, receber, lerEntradas, retrato,
    async encerrar() { local.client.close(); nuvem.client.close(); await hub.close(); await cloud.close(); await copia.apagar(); },
  };
}
export type Operacao = Awaited<ReturnType<typeof iniciarOperacao>>;
