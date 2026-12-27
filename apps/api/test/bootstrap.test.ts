import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq } from "drizzle-orm";
import { breteAtualizadaSchema } from "@gestao-campeira/contracts";
import { io } from "socket.io-client";
import type { Socket } from "socket.io-client";
import { audit_logs, canchas, homologacao_pin, hub_authorities, hub_sync_receipts, inscricoes, julgamentos, local_event_store, mutation_receipts, openDatabase, ordem_chamada, pre_inscricoes_fila, rodeios, sessoes_caixa, transacoes_financeiras, voltas_baterias } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";

it("transfere o snapshot real para o Hub, sem duplicar nem apagar uma operação existente", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-bootstrap-"));
  const urlCloud = pathToFileURL(join(pasta, "nuvem.db")).href;
  const urlHub = pathToFileURL(join(pasta, "hub.db")).href;
  const syncToken = "credencial-de-sincronizacao-para-teste-de-integracao";
  const tenantId = "018f7f11-0000-7000-8000-000000000001";
  const rodeioId = "018f7f11-0000-7000-8000-000000000002";
  const opcoes = { jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000" };
  let cloud: Awaited<ReturnType<typeof criarApi>> | undefined;
  let hub: Awaited<ReturnType<typeof criarApi>> | undefined;
  let socket: Socket | undefined;
  try {
    for (const url of [urlCloud, urlHub]) {
      execFileSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], {
        cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)),
        env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url },
      });
    }
    execFileSync(process.execPath, ["--import", "tsx", "src/seed.ts"], {
      cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)),
      env: { ...process.env, NODE_ENV: "test", DATABASE_URL: urlCloud },
    });
    cloud = await criarApi({ ...opcoes, databaseUrl: urlCloud, hubSyncCredentials: [{ tenantId, token: syncToken }] });
    const cloudApiUrl = await cloud.listen({ host: "127.0.0.1", port: 0 });
    const login = await fetch(`${cloudApiUrl}/api/v1/auth/login`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "patrao@sentinela.com.br", senha: "campeira123" }),
    });
    const loginCorpo = await login.json();
    const credencial = z.object({ token: z.string() }).parse(loginCorpo).token;
    const iniciada = await fetch(`${cloudApiUrl}/api/v1/rodeios/${rodeioId}/iniciar-operacao`, {
      method: "POST", headers: { authorization: `Bearer ${credencial}`, "content-type": "application/json" },
      body: JSON.stringify({ client_mutation_id: v7() }),
    });
    expect(iniciada.status).toBe(200);
    const hubDeviceId = v7();
    hub = await criarApi({ ...opcoes, databaseUrl: urlHub, servico: "HUB", cloudApiUrl, hubSyncToken: syncToken, hubDeviceId, portalUrl: "https://rodeio.example" });
    const base = await hub.listen({ host: "127.0.0.1", port: 0 });
    const mutationId = v7();
    const importar = (id: string, token = syncToken) => fetch(`${base}/api/v1/sync/bootstrap/${rodeioId}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ client_mutation_id: id }),
    });
    expect((await importar(mutationId, "credencial-incorreta")).status).toBe(401);
    const primeira = await importar(mutationId);
    expect(primeira.status).toBe(200);
    expect(await primeira.json()).toEqual({ tenant_id: tenantId, rodeio_id: rodeioId });
    const disputa = await fetch(`${cloudApiUrl}/api/v1/sync/claim/${rodeioId}`, {
      method: "POST", headers: { authorization: `Bearer ${syncToken}`, "content-type": "application/json" },
      body: JSON.stringify({ client_mutation_id: v7(), device_id: v7(), ultima_seq: 0 }),
    });
    expect(disputa.status).toBe(409);
    const { client: origem, db: bancoOrigem } = await openDatabase({ url: urlCloud });
    try {
      expect(await bancoOrigem.select().from(hub_authorities)).toMatchObject([{ rodeio_id: rodeioId, tenant_id: tenantId, device_id: hubDeviceId }]);
      await origem.execute("PRAGMA recursive_triggers = OFF");
      await expect(origem.execute({ sql: "UPDATE hub_authorities SET device_id = ? WHERE rodeio_id = ?", args: [v7(), rodeioId] })).rejects.toThrow();
      await expect(origem.execute({ sql: "DELETE FROM hub_authorities WHERE rodeio_id = ?", args: [rodeioId] })).rejects.toThrow();
      await expect(origem.execute({ sql: "INSERT OR REPLACE INTO hub_authorities (rodeio_id, tenant_id, device_id, claimed_at) VALUES (?, ?, ?, ?)", args: [rodeioId, tenantId, v7(), new Date().toISOString()] })).rejects.toThrow();
    } finally { origem.close(); }
    const { client, db } = await openDatabase({ url: urlHub });
    try {
      expect(await db.select().from(inscricoes)).toHaveLength(38);
      expect(await db.select().from(pre_inscricoes_fila)).toHaveLength(3);
      expect(await db.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, mutationId))).toHaveLength(1);
    } finally { client.close(); }
    const loginHub = await fetch(`${base}/api/v1/auth/login-pin`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rodeio_id: rodeioId, pin: "666666" }),
    });
    const tokenHub = z.object({ token: z.string() }).parse(await loginHub.json()).token;
    const balcao = async (rota: string, corpo: object) => fetch(`${base}/api/v1/${rota}`, {
      method: "POST", headers: { authorization: `Bearer ${tokenHub}`, "content-type": "application/json" }, body: JSON.stringify(corpo),
    });
    const abertura = await balcao("financeiro/caixa/abrir", { client_mutation_id: v7(), rodeio_id: rodeioId, device_id: hubDeviceId, saldo_inicial_centavos: 1000 });
    expect(abertura.status).toBe(201);
    const { sessao_id } = z.object({ sessao_id: z.string() }).parse(await abertura.json());
    const resgate = await balcao(`rodeios/${rodeioId}/inscricoes/turbo`, {
      client_mutation_id: v7(), codigo_curto: "M4P9", sessao_caixa_id: sessao_id, device_id: hubDeviceId, metodo: "PIX",
    });
    expect(resgate.status).toBe(201);
    const { client: verificacao, db: bancoHub } = await openDatabase({ url: urlHub });
    let eventos: Array<{ seq: number; client_mutation_id: string; device_id: string; tenant_id: string; rodeio_id: string; cancha_id?: string; actor_user_id: string; event_type: string; occurred_at: string; payload: unknown }> = [];
    try {
      expect(await bancoHub.select().from(inscricoes)).toHaveLength(39);
      const registros = await bancoHub.select().from(local_event_store);
      expect(registros).toHaveLength(2);
      eventos = registros.map((item) => ({ seq: item.seq, client_mutation_id: item.client_mutation_id, device_id: item.device_id,
        tenant_id: item.tenant_id, rodeio_id: item.rodeio_id, actor_user_id: item.actor_user_id, event_type: item.event_type,
        occurred_at: item.occurred_at, payload: JSON.parse(item.payload_json) }));
    } finally { verificacao.close(); }
    const enviarEventos = (lote: typeof eventos, deviceId = hubDeviceId) => fetch(`${cloudApiUrl}/api/v1/sync/events`, {
      method: "POST", headers: { authorization: `Bearer ${syncToken}`, "x-hub-device-id": deviceId, "content-type": "application/json" },
      body: JSON.stringify(lote),
    });
    expect((await enviarEventos(eventos, v7())).status).toBe(409);
    expect((await enviarEventos(eventos.slice(1))).status).toBe(409);
    const sync = await enviarEventos(eventos);
    expect(sync.status).toBe(200);
    const confirmacao = await sync.json();
    expect(await (await enviarEventos(eventos)).json()).toEqual(confirmacao);
    const primeiroEvento = eventos[0];
    if (!primeiroEvento) throw new Error("Evento de caixa ausente.");
    expect((await enviarEventos([{ ...primeiroEvento, device_id: "outro-dispositivo" }])).status).toBe(409);
    const { client: espelho, db: bancoEspelho } = await openDatabase({ url: urlCloud });
    try {
      expect(await bancoEspelho.select().from(inscricoes)).toHaveLength(39);
      expect(await bancoEspelho.select().from(sessoes_caixa)).toHaveLength(1);
      expect(await bancoEspelho.select().from(transacoes_financeiras)).toHaveLength(1);
      expect(await bancoEspelho.select().from(hub_sync_receipts)).toHaveLength(2);
    } finally { espelho.close(); }
    const diretorLogin = await fetch(`${base}/api/v1/auth/login-pin`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rodeio_id: rodeioId, pin: "222222" }),
    });
    const diretorToken = z.object({ token: z.string() }).parse(await diretorLogin.json()).token;
    const { client: consultaOrdem, db: bancoOrdem } = await openDatabase({ url: urlHub });
    let modalidadeId: string;
    try {
      const [pre] = await bancoOrdem.select().from(pre_inscricoes_fila).where(eq(pre_inscricoes_fila.codigo_curto, "M4P9"));
      if (!pre) throw new Error("Pré-fila ausente.");
      modalidadeId = pre.modalidade_id;
    } finally { consultaOrdem.close(); }
    const canchaId = "018f7f11-0000-7000-8000-000000000004";
    const pedidoOrdem = { client_mutation_id: v7(), cancha_id: canchaId, device_id: hubDeviceId };
    const gerar = (pedido: object, token = diretorToken) => fetch(`${base}/api/v1/modalidades/${modalidadeId}/voltas/gerar-ordem`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(pedido),
    });
    expect((await gerar(pedidoOrdem, tokenHub)).status).toBe(403);
    const gerada = await gerar(pedidoOrdem);
    expect(gerada.status).toBe(201);
    const dadosOrdem = z.object({ volta_id: z.string(), quantidade: z.number() }).parse(await gerada.json());
    expect(dadosOrdem.quantidade).toBe(1);
    expect(await (await gerar(pedidoOrdem)).json()).toEqual(dadosOrdem);
    expect((await gerar({ ...pedidoOrdem, device_id: "outro" })).status).toBe(409);
    expect((await gerar({ ...pedidoOrdem, client_mutation_id: v7() })).status).toBe(409);
    const { client: eventosOrdem, db: bancoEventosOrdem } = await openDatabase({ url: urlHub });
    try {
      const [registro] = await bancoEventosOrdem.select().from(local_event_store).where(eq(local_event_store.client_mutation_id, pedidoOrdem.client_mutation_id));
      if (!registro) throw new Error("Evento de ordem ausente.");
      eventos = [{ seq: registro.seq, client_mutation_id: registro.client_mutation_id, device_id: registro.device_id,
        tenant_id: registro.tenant_id, rodeio_id: registro.rodeio_id, cancha_id: canchaId, actor_user_id: registro.actor_user_id,
        event_type: registro.event_type, occurred_at: registro.occurred_at, payload: JSON.parse(registro.payload_json) }];
    } finally { eventosOrdem.close(); }
    const [eventoOrdem] = eventos;
    if (!eventoOrdem) throw new Error("Evento de ordem ausente.");
    const payloadOrdem = z.object({ ordem: z.array(z.object({ posicao: z.number() }).passthrough()) }).passthrough().parse(eventoOrdem.payload);
    expect((await enviarEventos([{ ...eventoOrdem, payload: { ...payloadOrdem, ordem: payloadOrdem.ordem.map((item) => ({ ...item, posicao: item.posicao + 1 })) } }])).status).toBe(409);
    expect((await enviarEventos(eventos)).status).toBe(200);
    expect((await enviarEventos(eventos)).status).toBe(200);
    const { client: espelhoOrdem, db: bancoEspelhoOrdem } = await openDatabase({ url: urlCloud });
    try {
      expect(await bancoEspelhoOrdem.select().from(voltas_baterias).where(eq(voltas_baterias.id, dadosOrdem.volta_id))).toMatchObject([{ status: "EM_ANDAMENTO", cancha_id: canchaId }]);
      expect(await bancoEspelhoOrdem.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, dadosOrdem.volta_id))).toHaveLength(1);
      expect(await bancoEspelhoOrdem.select().from(canchas).where(eq(canchas.id, canchaId))).toMatchObject([{ volta_ativa_id: dadosOrdem.volta_id }]);
    } finally { espelhoOrdem.close(); }
    let pedidoChamada = { client_mutation_id: v7(), device_id: hubDeviceId };
    const chamar = (pedido: object, token = diretorToken) => fetch(`${base}/api/v1/canchas/${canchaId}/chamar-proximo`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(pedido),
    });
    expect((await chamar(pedidoChamada, tokenHub)).status).toBe(403);
    const pedidoConcorrente = { client_mutation_id: v7(), device_id: hubDeviceId };
    socket = io(base, { auth: { token: diretorToken }, transports: ["websocket"] });
    await new Promise<void>((resolve, reject) => { socket?.once("connect", resolve); socket?.once("connect_error", reject); });
    expect(await socket.timeout(2000).emitWithAck("cancha:entrar", canchaId)).toEqual({ ok: true });
    const eventoNaSala = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Chamada não chegou à sala da cancha.")), 2000);
      socket?.once("cancha:brete_atualizada", (evento: unknown) => { clearTimeout(timer); resolve(evento); });
    });
    const chamadas = await Promise.all([chamar(pedidoChamada), chamar(pedidoConcorrente)]);
    expect(chamadas.map((resposta) => resposta.status).sort()).toEqual([200, 409]);
    const chamada = chamadas.find((resposta) => resposta.status === 200);
    if (!chamada) throw new Error("Chamada concorrente não foi aceita.");
    if (chamadas[1] === chamada) pedidoChamada = pedidoConcorrente;
    expect(chamada.status).toBe(200);
    const dadosChamada = z.object({ volta_id: z.string(), inscricao_id: z.string(), ordem_id: z.string(), chamado_em: z.string() }).parse(await chamada.json());
    // O aviso da sala leva só o que o placar mostra: equipe, código e nomes.
    expect(breteAtualizadaSchema.parse(await eventoNaSala)).toMatchObject({ volta_id: dadosChamada.volta_id, inscricao: { id: dadosChamada.inscricao_id } });
    expect(dadosChamada.volta_id).toBe(dadosOrdem.volta_id);
    expect(await (await chamar(pedidoChamada)).json()).toEqual(dadosChamada);
    expect((await chamar({ ...pedidoChamada, device_id: "outro" })).status).toBe(409);
    expect((await chamar({ ...pedidoChamada, client_mutation_id: v7() })).status).toBe(409);
    const { client: eventosChamada, db: bancoEventosChamada } = await openDatabase({ url: urlHub });
    try {
      const [registro] = await bancoEventosChamada.select().from(local_event_store).where(eq(local_event_store.client_mutation_id, pedidoChamada.client_mutation_id));
      if (!registro) throw new Error("Evento de chamada ausente.");
      eventos = [{ seq: registro.seq, client_mutation_id: registro.client_mutation_id, device_id: registro.device_id,
        tenant_id: registro.tenant_id, rodeio_id: registro.rodeio_id, cancha_id: canchaId, actor_user_id: registro.actor_user_id,
        event_type: registro.event_type, occurred_at: registro.occurred_at, payload: JSON.parse(registro.payload_json) }];
      expect(await bancoEventosChamada.select().from(ordem_chamada).where(eq(ordem_chamada.id, dadosChamada.ordem_id))).toMatchObject([{ status: "NA_BRETE", chamado_em: dadosChamada.chamado_em }]);
      expect(await bancoEventosChamada.select().from(inscricoes).where(eq(inscricoes.id, dadosChamada.inscricao_id))).toMatchObject([{ check_in_cancha_em: dadosChamada.chamado_em }]);
    } finally { eventosChamada.close(); }
    const [eventoChamada] = eventos;
    if (!eventoChamada) throw new Error("Evento de chamada ausente.");
    expect((await enviarEventos([{ ...eventoChamada, payload: { ...dadosChamada, inscricao_id: v7() } }])).status).toBe(409);
    expect((await enviarEventos(eventos)).status).toBe(200);
    expect((await enviarEventos(eventos)).status).toBe(200);
    const { client: espelhoChamada, db: bancoEspelhoChamada } = await openDatabase({ url: urlCloud });
    try {
      expect(await bancoEspelhoChamada.select().from(ordem_chamada).where(eq(ordem_chamada.id, dadosChamada.ordem_id))).toMatchObject([{ status: "NA_BRETE", chamado_em: dadosChamada.chamado_em }]);
      expect(await bancoEspelhoChamada.select().from(inscricoes).where(eq(inscricoes.id, dadosChamada.inscricao_id))).toMatchObject([{ check_in_cancha_em: dadosChamada.chamado_em }]);
    } finally { espelhoChamada.close(); }
    const juizLogin = await fetch(`${base}/api/v1/auth/login-pin`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rodeio_id: rodeioId, pin: "444444" }),
    });
    const juizToken = z.object({ token: z.string() }).parse(await juizLogin.json()).token;
    const { client: leituraEquipe, db: bancoEquipe } = await openDatabase({ url: urlHub });
    let competidorId: string;
    try {
      const [linha] = await bancoEquipe.select().from(ordem_chamada).where(eq(ordem_chamada.id, dadosChamada.ordem_id));
      if (!linha?.competidor_atual_id) throw new Error("Integrante na brete ausente.");
      competidorId = linha.competidor_atual_id;
    } finally { leituraEquipe.close(); }
    const julgar = (pedido: object, token = juizToken) => fetch(`${base}/api/v1/canchas/${canchaId}/julgamentos`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(pedido),
    });
    const baseJulgamento = { volta_id: dadosOrdem.volta_id, inscricao_id: dadosChamada.inscricao_id, competidor_id: competidorId, device_id: hubDeviceId, occurred_at: new Date().toISOString() };
    const repeticao = { ...baseJulgamento, client_mutation_id: v7(), numero_tentativa: 1, resultado_binario: "REPETICAO" };
    expect((await julgar({ ...repeticao, device_id: "x".repeat(201) })).status).toBe(422);
    expect((await julgar(repeticao, diretorToken)).status).toBe(403);
    const respostaRepeticao = await julgar(repeticao);
    expect(respostaRepeticao.status).toBe(201);
    expect(await (await julgar(repeticao)).json()).toEqual(await respostaRepeticao.json());
    expect((await julgar({ ...repeticao, resultado_binario: "POSITIVA" })).status).toBe(409);
    const foraDeSequencia = { ...baseJulgamento, client_mutation_id: v7(), numero_tentativa: 3, resultado_binario: "POSITIVA" };
    expect((await julgar(foraDeSequencia)).status).toBe(409);
    const positivo = { ...baseJulgamento, client_mutation_id: v7(), numero_tentativa: 2, resultado_binario: "POSITIVA" };
    const conflitante = { ...positivo, client_mutation_id: v7(), device_id: "outro-tablet", resultado_binario: "NEGATIVA" };
    const respostasConcorrentes = await Promise.all([julgar(positivo), julgar(conflitante)]);
    expect(respostasConcorrentes.map((item) => item.status)).toEqual([201, 201]);
    const resultados = await Promise.all(respostasConcorrentes.map(async (item) => z.object({ julgamento_id: z.string(), conflito: z.boolean(), julgamento_ativo_id: z.string() }).parse(await item.json())));
    const resultadoPositivo = resultados.find((item) => !item.conflito);
    const resultadoConflito = resultados.find((item) => item.conflito);
    if (!resultadoPositivo || !resultadoConflito) throw new Error("Conflito de tablets não preservado.");
    expect(resultadoConflito.julgamento_ativo_id).toBe(resultadoPositivo.julgamento_id);
    expect((await julgar({ ...baseJulgamento, client_mutation_id: v7(), numero_tentativa: 3, resultado_binario: "NEGATIVA" })).status).toBe(409);
    const pedidoDesfazer = { client_mutation_id: v7(), device_id: hubDeviceId };
    const desfazer = (dados: object) => fetch(`${base}/api/v1/canchas/${canchaId}/julgamentos/${resultadoPositivo.julgamento_id}/desfazer`, {
      method: "POST", headers: { authorization: `Bearer ${juizToken}`, "content-type": "application/json" }, body: JSON.stringify(dados),
    });
    const desfeito = await desfazer(pedidoDesfazer);
    expect(desfeito.status).toBe(200);
    expect(await (await desfazer(pedidoDesfazer)).json()).toEqual(await desfeito.json());
    const corrigido = await julgar({ ...positivo, client_mutation_id: v7(), resultado_binario: "POSITIVA" });
    expect(corrigido.status).toBe(201);
    const corrigidoId = z.object({ julgamento_id: z.string() }).parse(await corrigido.json()).julgamento_id;
    const pedidoRevisao = { client_mutation_id: v7(), pin: "222222", motivo: "Conferência da marcação em cancha", resultado_binario: "NEGATIVA", device_id: hubDeviceId };
    const revisar = (dados: object, id = resultadoConflito.julgamento_id) => fetch(`${base}/api/v1/canchas/${canchaId}/julgamentos/${id}/revisar`, {
      method: "POST", headers: { authorization: `Bearer ${diretorToken}`, "content-type": "application/json" }, body: JSON.stringify(dados),
    });
    expect((await revisar({ ...pedidoRevisao, pin: "000000" })).status).toBe(403);
    const revisado = await revisar(pedidoRevisao);
    expect(revisado.status).toBe(200);
    const revisadoId = z.object({ julgamento_id: z.string() }).parse(await revisado.json()).julgamento_id;
    expect(await (await revisar(pedidoRevisao)).json()).toEqual({ julgamento_id: revisadoId });
    const paraRepeticao = await revisar({ ...pedidoRevisao, client_mutation_id: v7(), resultado_binario: "REPETICAO" }, revisadoId);
    expect(paraRepeticao.status).toBe(200);
    const repeticaoId = z.object({ julgamento_id: z.string() }).parse(await paraRepeticao.json()).julgamento_id;
    const { client: lerPonteiro, db: bancoPonteiro } = await openDatabase({ url: urlHub });
    try { expect(await bancoPonteiro.select().from(ordem_chamada).where(eq(ordem_chamada.id, dadosChamada.ordem_id))).toMatchObject([{ status: "NA_BRETE", competidor_atual_id: competidorId }]); }
    finally { lerPonteiro.close(); }
    const paraPositiva = await revisar({ ...pedidoRevisao, client_mutation_id: v7(), resultado_binario: "POSITIVA" }, repeticaoId);
    expect(paraPositiva.status).toBe(200);
    const finalId = z.object({ julgamento_id: z.string() }).parse(await paraPositiva.json()).julgamento_id;
    const { client: lerJulgamentos, db: bancoJulgamentos } = await openDatabase({ url: urlHub });
    try {
      const registros = await bancoJulgamentos.select().from(julgamentos).where(eq(julgamentos.volta_id, dadosOrdem.volta_id));
      expect(registros).toHaveLength(7);
      expect(registros.filter((item) => item.is_superseded === 0)).toHaveLength(2);
      expect(registros.find((item) => item.id === resultadoPositivo.julgamento_id)).toMatchObject({ is_superseded: 1, superseded_by: corrigidoId });
      expect(registros.find((item) => item.id === resultadoConflito.julgamento_id)).toMatchObject({ is_superseded: 1, conflict_review_required: 0, superseded_by: resultadoPositivo.julgamento_id });
      expect(registros.find((item) => item.id === corrigidoId)).toMatchObject({ is_superseded: 1, superseded_by: revisadoId });
      expect(registros.find((item) => item.id === revisadoId)).toMatchObject({ is_superseded: 1, superseded_by: repeticaoId });
      expect(registros.find((item) => item.id === repeticaoId)).toMatchObject({ is_superseded: 1, superseded_by: finalId });
      expect(registros.find((item) => item.id === finalId)).toMatchObject({ is_superseded: 0, resultado_binario: "POSITIVA" });
      expect(await bancoJulgamentos.select().from(ordem_chamada).where(eq(ordem_chamada.id, dadosChamada.ordem_id))).toMatchObject([{ status: "CONCLUIDO" }]);
      const eventosNovos = (await bancoJulgamentos.select().from(local_event_store).orderBy(asc(local_event_store.seq))).filter((item) => ["JULGAMENTO_REGISTRADO", "JULGAMENTO_DESFEITO", "JULGAMENTO_REVISADO"].includes(item.event_type));
      expect(JSON.stringify(eventosNovos)).not.toContain("222222");
      eventos = eventosNovos.map((registro) => ({ seq: registro.seq, client_mutation_id: registro.client_mutation_id, device_id: registro.device_id,
        tenant_id: registro.tenant_id, rodeio_id: registro.rodeio_id, cancha_id: canchaId, actor_user_id: registro.actor_user_id,
        event_type: registro.event_type, occurred_at: registro.occurred_at, payload: JSON.parse(registro.payload_json) }));
    } finally { lerJulgamentos.close(); }
    const [primeiroJulgamento, ...demaisJulgamentos] = eventos;
    if (!primeiroJulgamento) throw new Error("Eventos de julgamento ausentes.");
    const payloadInvalido = z.record(z.string(), z.unknown()).parse(primeiroJulgamento.payload);
    expect((await enviarEventos([{ ...primeiroJulgamento, payload: { ...payloadInvalido, media_exibir_em: new Date(Date.parse(primeiroJulgamento.occurred_at) - 1000).toISOString() } }, ...demaisJulgamentos])).status).toBe(422);
    expect((await enviarEventos(eventos)).status).toBe(200);
    expect((await enviarEventos(eventos)).status).toBe(200);
    const { client: espelhoJulgamentos, db: bancoEspelhoJulgamentos } = await openDatabase({ url: urlCloud });
    try {
      const registros = await bancoEspelhoJulgamentos.select().from(julgamentos).where(eq(julgamentos.volta_id, dadosOrdem.volta_id));
      expect(registros).toHaveLength(7);
      expect(registros.find((item) => item.id === resultadoConflito.julgamento_id)).toMatchObject({ is_superseded: 1, conflict_review_required: 0 });
      expect(registros.filter((item) => item.is_superseded === 0)).toHaveLength(2);
      expect(registros.find((item) => item.id === resultadoPositivo.julgamento_id)).toMatchObject({ is_superseded: 1, superseded_by: corrigidoId });
      expect(registros.find((item) => item.id === corrigidoId)).toMatchObject({ is_superseded: 1, superseded_by: revisadoId });
      expect(registros.find((item) => item.id === revisadoId)).toMatchObject({ is_superseded: 1, superseded_by: repeticaoId });
      expect(registros.find((item) => item.id === repeticaoId)).toMatchObject({ is_superseded: 1, superseded_by: finalId });
      expect(registros.find((item) => item.id === finalId)).toMatchObject({ is_superseded: 0, resultado_binario: "POSITIVA" });
      expect(await bancoEspelhoJulgamentos.select().from(ordem_chamada).where(eq(ordem_chamada.id, dadosChamada.ordem_id))).toMatchObject([{ status: "CONCLUIDO" }]);
      expect(await bancoEspelhoJulgamentos.select().from(audit_logs).where(eq(audit_logs.registro_id, resultadoPositivo.julgamento_id))).toMatchObject([{ acao: "DESFAZER_JULGAMENTO" }]);
      expect(await bancoEspelhoJulgamentos.select().from(audit_logs).where(eq(audit_logs.registro_id, resultadoConflito.julgamento_id))).toMatchObject([{ acao: "REVISAR_JULGAMENTO", pin_verificado: 1 }]);
      expect(await bancoEspelhoJulgamentos.select().from(homologacao_pin).where(eq(homologacao_pin.client_mutation_id, pedidoRevisao.client_mutation_id))).toMatchObject([{ acao: "REVISAR_JULGAMENTO" }]);
    } finally { espelhoJulgamentos.close(); }
    const consultaPrevia = await fetch(`${base}/api/v1/canchas/${canchaId}/voltas/${dadosOrdem.volta_id}/previa-homologacao`, { headers: { authorization: `Bearer ${diretorToken}` } });
    const previa = z.object({ versao: z.string(), pronta_para_conferencia: z.boolean() }).parse(await consultaPrevia.json());
    expect(previa.pronta_para_conferencia).toBe(true);
    let pedidoHomologacao = { client_mutation_id: v7(), device_id: hubDeviceId, pin: "222222", motivo: "Conferência da comissão", versao_previa: previa.versao };
    const homologar = (dados: object) => fetch(`${base}/api/v1/canchas/${canchaId}/voltas/${dadosOrdem.volta_id}/homologar`, {
      method: "POST", headers: { authorization: `Bearer ${diretorToken}`, "content-type": "application/json" }, body: JSON.stringify(dados),
    });
    expect((await homologar({ ...pedidoHomologacao, pin: "000000" })).status).toBe(403);
    expect((await homologar({ ...pedidoHomologacao, versao_previa: "0".repeat(64) })).status).toBe(409);
    const concorrente = { ...pedidoHomologacao, client_mutation_id: v7() };
    const respostasHomologacao = await Promise.all([homologar(pedidoHomologacao), homologar(concorrente)]);
    expect(respostasHomologacao.map((item) => item.status).sort()).toEqual([200, 409]);
    const homologada = respostasHomologacao.find((item) => item.status === 200);
    if (!homologada) throw new Error("Nenhuma homologação aceita.");
    if (homologada === respostasHomologacao[1]) pedidoHomologacao = concorrente;
    const homologacao = z.object({ volta_id: z.string(), proxima_volta_id: z.string(), homologada_em: z.string() }).parse(await homologada.json());
    expect(await (await homologar(pedidoHomologacao)).json()).toEqual(homologacao);
    const proximaVoltaId = homologacao.proxima_volta_id;
    const { client: eventosHomologacao, db: bancoEventosHomologacao } = await openDatabase({ url: urlHub });
    try {
      const [registro] = await bancoEventosHomologacao.select().from(local_event_store).where(eq(local_event_store.client_mutation_id, pedidoHomologacao.client_mutation_id));
      if (!registro) throw new Error("Evento de homologação ausente.");
      expect(registro.payload_json).not.toContain(pedidoHomologacao.pin);
      eventos = [{ seq: registro.seq, client_mutation_id: registro.client_mutation_id, device_id: registro.device_id,
        tenant_id: registro.tenant_id, rodeio_id: registro.rodeio_id, cancha_id: canchaId, actor_user_id: registro.actor_user_id,
        event_type: registro.event_type, occurred_at: registro.occurred_at, payload: JSON.parse(registro.payload_json) }];
    } finally { eventosHomologacao.close(); }
    const [eventoHomologacao] = eventos;
    if (!eventoHomologacao) throw new Error("Evento de homologação ausente.");
    const payloadHomologacao = z.record(z.string(), z.unknown()).parse(eventoHomologacao.payload);
    expect((await enviarEventos([{ ...eventoHomologacao, payload: { ...payloadHomologacao, versao_previa: "0".repeat(64) } }])).status).toBe(409);
    expect((await enviarEventos(eventos)).status).toBe(200);
    expect((await enviarEventos(eventos)).status).toBe(200);
    const { client: espelhoHomologacao, db: bancoEspelhoHomologacao } = await openDatabase({ url: urlCloud });
    try {
      expect(await bancoEspelhoHomologacao.select().from(voltas_baterias).where(eq(voltas_baterias.id, dadosOrdem.volta_id))).toMatchObject([{ status: "HOMOLOGADA", homologada_por_pin_em: homologacao.homologada_em }]);
      expect(await bancoEspelhoHomologacao.select().from(homologacao_pin).where(eq(homologacao_pin.client_mutation_id, pedidoHomologacao.client_mutation_id))).toMatchObject([{ acao: "HOMOLOGAR_VOLTA" }]);
      expect(await bancoEspelhoHomologacao.select().from(voltas_baterias).where(eq(voltas_baterias.id, proximaVoltaId))).toMatchObject([{ status: "PENDENTE", numero_volta: 2 }]);
    } finally { espelhoHomologacao.close(); }
    const pedidoProxima = { client_mutation_id: v7(), cancha_id: canchaId, volta_id: proximaVoltaId, device_id: hubDeviceId };
    const ordemProxima = await gerar(pedidoProxima);
    expect(ordemProxima.status).toBe(201);
    expect(await ordemProxima.json()).toEqual({ volta_id: proximaVoltaId, quantidade: 1 });
    expect((await gerar(pedidoProxima)).status).toBe(201);
    const { client: eventosProxima, db: bancoEventosProxima } = await openDatabase({ url: urlHub });
    try {
      const [registro] = await bancoEventosProxima.select().from(local_event_store).where(eq(local_event_store.client_mutation_id, pedidoProxima.client_mutation_id));
      if (!registro) throw new Error("Evento da próxima ordem ausente.");
      eventos = [{ seq: registro.seq, client_mutation_id: registro.client_mutation_id, device_id: registro.device_id,
        tenant_id: registro.tenant_id, rodeio_id: registro.rodeio_id, cancha_id: canchaId, actor_user_id: registro.actor_user_id,
        event_type: registro.event_type, occurred_at: registro.occurred_at, payload: JSON.parse(registro.payload_json) }];
    } finally { eventosProxima.close(); }
    const [eventoProxima] = eventos;
    if (!eventoProxima) throw new Error("Evento da próxima ordem ausente.");
    const payloadProxima = z.object({ ordem: z.array(z.object({ posicao: z.number() }).passthrough()) }).passthrough().parse(eventoProxima.payload);
    expect((await enviarEventos([{ ...eventoProxima, payload: { ...payloadProxima, ordem: payloadProxima.ordem.map((item) => ({ ...item, posicao: item.posicao + 1 })) } }])).status).toBe(409);
    expect((await enviarEventos(eventos)).status).toBe(200);
    expect((await enviarEventos(eventos)).status).toBe(200);
    const { client: espelhoProxima, db: bancoEspelhoProxima } = await openDatabase({ url: urlCloud });
    try {
      expect(await bancoEspelhoProxima.select().from(voltas_baterias).where(eq(voltas_baterias.id, proximaVoltaId))).toMatchObject([{ numero_volta: 2, status: "EM_ANDAMENTO" }]);
      expect(await bancoEspelhoProxima.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, proximaVoltaId))).toHaveLength(1);
    } finally { espelhoProxima.close(); }
    const segundoRodeio = "018f7f11-0000-7000-8000-000000000003";
    const { client: preparo, db: bancoCloud } = await openDatabase({ url: urlCloud });
    try { await bancoCloud.update(rodeios).set({ status: "INSCRICOES_ABERTAS" }).where(eq(rodeios.id, segundoRodeio)); }
    finally { preparo.close(); }
    const inicioExcepcional = await fetch(`${cloudApiUrl}/api/v1/rodeios/${segundoRodeio}/iniciar-operacao`, {
      method: "POST", headers: { authorization: `Bearer ${credencial}`, "content-type": "application/json" },
      body: JSON.stringify({ client_mutation_id: v7(), override: { pin: "111111", motivo: "Impressora reserva instalada" } }),
    });
    expect(inicioExcepcional.status).toBe(200);
    const importarSegundo = () => fetch(`${base}/api/v1/sync/bootstrap/${segundoRodeio}`, {
      method: "POST", headers: { authorization: `Bearer ${syncToken}`, "content-type": "application/json" },
      body: JSON.stringify({ client_mutation_id: v7() }),
    });
    // Este teste entrega os eventos à mão; para o Hub, eles ainda não foram enviados.
    const cedoDemais = await importarSegundo();
    expect(cedoDemais.status).toBe(409);
    expect(await cedoDemais.json()).toEqual({ erro: "Este Hub ainda tem registros que a nuvem não recebeu. Espere o envio terminar e tente de novo." });
    const { client: envio, db: bancoEnvio } = await openDatabase({ url: urlHub });
    try { await bancoEnvio.update(local_event_store).set({ sync_status: "SENT", sent_at: new Date().toISOString() }); }
    finally { envio.close(); }
    const importarExcecao = await importarSegundo();
    expect(importarExcecao.status).toBe(200);
    const { client: conferencia, db: bancoConferencia } = await openDatabase({ url: urlHub });
    try {
      expect(await bancoConferencia.select().from(audit_logs).where(eq(audit_logs.rodeio_id, segundoRodeio))).toMatchObject([{ acao: "OVERRIDE_PREFLIGHT", pin_verificado: 1 }]);
      expect(await bancoConferencia.select().from(homologacao_pin).where(eq(homologacao_pin.rodeio_id, segundoRodeio))).toMatchObject([{ acao: "OVERRIDE_PREFLIGHT" }]);
    } finally { conferencia.close(); }
    expect((await importar(v7())).status).toBe(409);
    await cloud.close();
    cloud = undefined;
    const replay = await importar(mutationId);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ tenant_id: tenantId, rodeio_id: rodeioId });
  } finally {
    socket?.disconnect();
    await hub?.close();
    await cloud?.close();
    await rm(pasta, { recursive: true, force: true });
  }
}, 35_000);
