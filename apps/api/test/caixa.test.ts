import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { inscricao_membros, inscricoes, local_event_store, mutation_receipts, openDatabase, ordem_chamada, pre_inscricoes_fila, rodeios, sessoes_caixa, voltas_baterias } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";

it("abre e fecha caixa no Hub com reenvio idempotente e evento transacional", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-caixa-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const rodeioId = "018f7f11-0000-7000-8000-000000000002";
  let api: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    for (const tarefa of ["migrate", "seed"]) {
      execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], {
        cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)),
        env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl },
      });
    }
    const { client, db } = await openDatabase({ url: databaseUrl });
    try { await db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, rodeioId)); }
    finally { client.close(); }
    api = await criarApi({ databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", portalUrl: "https://rodeio.example", servico: "HUB" });
    const base = await api.listen({ host: "127.0.0.1", port: 0 });
    const login = await fetch(`${base}/api/v1/auth/login-pin`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rodeio_id: rodeioId, pin: "666666" }),
    });
    const { token } = z.object({ token: z.string() }).parse(await login.json());
    const post = (path: string, payload: object) => fetch(`${base}/api/v1/financeiro/caixa/${path}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(payload),
    });
    const abertura = { client_mutation_id: v7(), rodeio_id: rodeioId, device_id: "balcao-1", saldo_inicial_centavos: 10000 };
    const primeira = await post("abrir", abertura);
    expect(primeira.status).toBe(201);
    const dados = z.object({ sessao_id: z.string() }).parse(await primeira.json());
    const replay = await post("abrir", abertura);
    expect(await replay.json()).toEqual(dados);
    expect((await post("abrir", { ...abertura, saldo_inicial_centavos: 20000 })).status).toBe(409);
    expect((await post("abrir", { ...abertura, client_mutation_id: v7() })).status).toBe(409);
    const resgate = { client_mutation_id: v7(), codigo_curto: "A7K2", sessao_caixa_id: dados.sessao_id, device_id: "balcao-1", metodo: "PIX" };
    const inscrever = () => fetch(`${base}/api/v1/rodeios/${rodeioId}/inscricoes/turbo`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(resgate),
    });
    const { client: preparacao, db: bancoPreparacao } = await openDatabase({ url: databaseUrl });
    const voltaId = v7();
    try {
      const [pre] = await bancoPreparacao.select().from(pre_inscricoes_fila).where(eq(pre_inscricoes_fila.codigo_curto, "A7K2"));
      if (!pre) throw new Error("Pré-fila de teste ausente.");
      const [integrante] = await bancoPreparacao.select().from(inscricao_membros).where(eq(inscricao_membros.competidor_id, "018f7f11-0000-7000-8000-000000000132"));
      if (!integrante) throw new Error("Inscrição de teste ausente.");
      await bancoPreparacao.insert(voltas_baterias).values({ id: voltaId, tenant_id: "018f7f11-0000-7000-8000-000000000001", modalidade_id: pre.modalidade_id, cancha_id: "018f7f11-0000-7000-8000-000000000004", numero_volta: 1, status: "EM_ANDAMENTO", created_at: new Date().toISOString() });
      await bancoPreparacao.insert(ordem_chamada).values({ id: v7(), volta_id: voltaId, inscricao_id: integrante.inscricao_id, posicao: 1, status: "NA_BRETE" });
    } finally { preparacao.close(); }
    expect((await inscrever()).status).toBe(409);
    const { client: verificacao, db: bancoVerificacao } = await openDatabase({ url: databaseUrl });
    try {
      expect(await bancoVerificacao.select().from(inscricoes)).toHaveLength(38);
      expect(await bancoVerificacao.select().from(local_event_store)).toHaveLength(1);
      const candidatas = await bancoVerificacao.select().from(inscricoes)
        .where(eq(inscricoes.modalidade_id, "018f7f11-0000-7000-8000-000000000014"));
      for (const [indice, candidata] of candidatas.slice(0, 4).entries()) {
        await bancoVerificacao.insert(ordem_chamada).values({ id: v7(), volta_id: voltaId, inscricao_id: candidata.id, posicao: indice + 2, status: "AGUARDANDO" });
      }
    } finally { verificacao.close(); }
    const inscrito = await inscrever();
    expect(inscrito.status).toBe(201);
    const inscricao = await inscrito.json();
    expect(inscricao).toMatchObject({ posicao: 6, comprovante_base64: expect.any(String) });
    const comprovante = z.object({ comprovante_base64: z.string() }).parse(inscricao);
    expect(Buffer.from(comprovante.comprovante_base64, "base64").includes(Buffer.from("https://rodeio.example/r/38-rodeio-santo-angelo"))).toBe(true);
    expect(await (await inscrever()).json()).toEqual(inscricao);
    const comprovar = () => fetch(`${base}/api/v1/financeiro/caixa/${dados.sessao_id}/comprovante`, { headers: { authorization: `Bearer ${token}` } });
    expect((await comprovar()).status).toBe(409);
    const fechamento = { client_mutation_id: v7(), device_id: "balcao-1", saldo_declarado_centavos: 9900 };
    const encerrado = await post(`${dados.sessao_id}/fechar`, fechamento);
    expect(encerrado.status).toBe(200);
    const resposta = await encerrado.json();
    expect(await (await post(`${dados.sessao_id}/fechar`, fechamento)).json()).toEqual(resposta);
    expect((await post(`${dados.sessao_id}/fechar`, { ...fechamento, client_mutation_id: v7() })).status).toBe(409);
    const resumo = await fetch(`${base}/api/v1/financeiro/caixa/${dados.sessao_id}`, { headers: { authorization: `Bearer ${token}` } });
    expect(resumo.status).toBe(200);
    expect(await resumo.json()).toMatchObject({ totais_centavos: { DINHEIRO: 0, PIX: 26000 }, esperado_centavos: 10000, declarado_centavos: 9900, diferenca_centavos: -100 });
    const impresso = await comprovar();
    expect(impresso.status).toBe(200);
    const bobina = Buffer.from(z.object({ comprovante_base64: z.string() }).parse(await impresso.json()).comprovante_base64, "base64");
    for (const parte of ["FECHAMENTO DE TURNO", "Saldo inicial: R$ 100,00", "Pix: R$ 260,00", "Esperado: R$ 100,00", "Declarado: R$ 99,00", "a: -R$ 1,00"]) expect(bobina.includes(Buffer.from(parte)), parte).toBe(true);
    const { client: consulta, db: banco } = await openDatabase({ url: databaseUrl });
    try {
      expect(await banco.select().from(sessoes_caixa)).toHaveLength(1);
      expect(await banco.select().from(local_event_store)).toHaveLength(3);
      expect(await banco.select().from(mutation_receipts)).toHaveLength(3);
    } finally { consulta.close(); }
  } finally {
    await api?.close();
    await rm(pasta, { recursive: true, force: true });
  }
}, 20_000);
