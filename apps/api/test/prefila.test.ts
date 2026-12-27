import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { codigoCurtoSchema, preFilaSchema } from "@gestao-campeira/contracts";
import { mutation_receipts, openDatabase, pre_inscricoes_fila, rodeios, tenants, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";

it("gera código real de pré-fila, valida responsável e repete a resposta sem duplicar", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-test-prefila-"));
  const databaseUrl = pathToFileURL(join(pasta, "cloud.db")).href;
  let api: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    for (const tarefa of ["migrate", "seed"]) {
      execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], {
        cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)),
        env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl },
      });
    }
    const hubSyncToken = "credencial-de-sincronizacao-para-teste-de-integracao";
    api = await criarApi({ databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", hubSyncCredentials: [{ tenantId: "018f7f11-0000-7000-8000-000000000001", token: hubSyncToken }], webOrigin: "http://localhost:3000" });
    const base = await api.listen({ host: "127.0.0.1", port: 0 });
    const snapshot = `${base}/api/v1/sync/snapshot/018f7f11-0000-7000-8000-000000000002`;
    expect((await fetch(snapshot)).status).toBe(401);
    expect((await fetch(snapshot, { headers: { authorization: "Bearer credencial-incorreta" } })).status).toBe(401);
    const { client: outros, db: bancoOutros } = await openDatabase({ url: databaseUrl });
    const outroRodeio = v7();
    try {
      const agora = new Date().toISOString();
      const tenantId = v7();
      await bancoOutros.insert(tenants).values({ id: tenantId, nome_entidade: "Outro CTG", slug: "outro-ctg", cidade: "Santa Maria", uf: "RS", created_at: agora, updated_at: agora });
      await bancoOutros.insert(usuarios).values({ id: v7(), tenant_id: tenantId, nome: "Outro patrão", role: "PATRAO", created_at: agora });
      await bancoOutros.insert(rodeios).values({ id: outroRodeio, tenant_id: tenantId, nome: "Outro rodeio", slug: "outro-rodeio", local_parque: "Parque", cidade: "Santa Maria", uf: "RS", data_inicio: "2026-12-20", data_fim: "2026-12-21", status: "INSCRICOES_ABERTAS", created_at: agora, updated_at: agora });
    } finally { outros.close(); }
    const transferencia = await fetch(snapshot, { headers: { authorization: `Bearer ${hubSyncToken}` } });
    expect(transferencia.status).toBe(200);
    expect(transferencia.headers.get("cache-control")).toBe("no-store");
    expect((await fetch(`${base}/api/v1/sync/snapshot/${outroRodeio}`, { headers: { authorization: `Bearer ${hubSyncToken}` } })).status).toBe(404);
    const dadosSnapshot = z.object({ tenant: z.object({ nome_entidade: z.string() }), usuarios: z.array(z.object({ nome: z.string() })), inscricoes: z.array(z.unknown()), membros: z.array(z.unknown()) }).parse(await transferencia.json());
    expect(dadosSnapshot.tenant.nome_entidade).toBe("CTG Sentinela das Missões");
    expect(dadosSnapshot.usuarios.map(({ nome }) => nome)).not.toContain("Outro patrão");
    expect(dadosSnapshot.inscricoes).toHaveLength(38);
    expect(dadosSnapshot.membros.length).toBeGreaterThan(38);
    const enviar = (corpo: object) => fetch(`${base}/api/v1/publico/rodeios/38-rodeio-santo-angelo/pre-fila`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(corpo),
    });
    const id = v7();
    const ano = new Date().getUTCFullYear() - 10;
    const pessoa = { nome: "Competidor de teste", cpf: "52998224725", data_nascimento: `${ano}-01-15` };
    const pedido = {
      client_mutation_id: id, modalidade_id: "018f7f11-0000-7000-8000-000000000017",
      categoria_id: "018f7f11-0000-7000-8000-000000000019", termo_aceite_versao: "1", membros: [pessoa],
    };
    expect((await enviar(pedido)).status).toBe(422);
    const membro = {
      ...pessoa,
      consentimento: {
        responsavel_legal_nome: "Responsável de teste", responsavel_legal_cpf: "11144477735",
        consentimento_lgpd_em: "2020-01-01T00:00:00.000Z", consentimento_lgpd_versao: "1",
      },
    };
    expect((await enviar({ ...pedido, categoria_id: undefined, membros: [membro] })).status).toBe(422);
    const comConsentimento = { ...pedido, membros: [membro] };
    const primeira = await enviar(comConsentimento);
    expect(primeira.status).toBe(201);
    const corpo = z.strictObject({ codigo_curto: codigoCurtoSchema, expira_em: z.iso.datetime() }).parse(await primeira.json());
    expect(new Date(corpo.expira_em).getTime() - Date.now()).toBeGreaterThan(43_100_000);
    expect((await enviar({ ...comConsentimento, client_mutation_id: v7(), termo_aceite_versao: "0" })).status).toBe(409);
    expect((await enviar({ ...comConsentimento, client_mutation_id: v7(), membros: [{ ...membro, consentimento: { ...membro.consentimento, consentimento_lgpd_versao: "0" } }] })).status).toBe(409);
    const replay = await enviar(comConsentimento);
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(corpo);
    const reorganizado = { membros: [{ consentimento: membro.consentimento, data_nascimento: membro.data_nascimento, cpf: membro.cpf, nome: membro.nome }], termo_aceite_versao: "1", categoria_id: pedido.categoria_id, modalidade_id: pedido.modalidade_id, client_mutation_id: id };
    const replayReorganizado = await enviar(reorganizado);
    expect(replayReorganizado.status).toBe(201);
    expect(await replayReorganizado.json()).toEqual(corpo);
    expect((await enviar({ ...comConsentimento, membros: [{ ...membro, nome: "Nome alterado" }] })).status).toBe(409);
    const rodeioId = "018f7f11-0000-7000-8000-000000000002";
    const consulta = `${base}/api/v1/rodeios/${rodeioId}/pre-fila/${corpo.codigo_curto}`;
    expect((await fetch(consulta)).status).toBe(401);
    // Secretaria da demonstração, com a conta restrita a este rodeio.
    const token = api.jwt.sign({ sub: "018f7f11-0000-7000-8000-00000000006a", tenant_id: "018f7f11-0000-7000-8000-000000000001", rodeio_id: rodeioId });
    const consultar = () => fetch(consulta, { headers: { authorization: `Bearer ${token}` } });
    const autorizado = await consultar();
    expect(autorizado.status).toBe(200);
    expect(autorizado.headers.get("cache-control")).toBe("no-store");
    const recebido = z.object({ membros: preFilaSchema.shape.membros }).parse(await autorizado.json());
    // A hora do aceite é a do servidor, não a que o navegador mandou.
    const aceiteEm = recebido.membros[0]?.consentimento?.consentimento_lgpd_em ?? "";
    expect(recebido.membros).toMatchObject([{ ...membro, consentimento: { ...membro.consentimento, consentimento_lgpd_em: aceiteEm } }]);
    const { client, db } = await openDatabase({ url: databaseUrl });
    try {
      expect(await db.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, id))).toHaveLength(1);
      const [aceite] = await db.select().from(pre_inscricoes_fila).where(eq(pre_inscricoes_fila.codigo_curto, corpo.codigo_curto));
      expect(aceite).toMatchObject({ termo_aceite_versao: "1", termo_aceite_ip: "127.0.0.1" });
      expect(aceite?.termo_aceite_em).toBe(aceite?.created_at);
      expect(aceiteEm).toBe(aceite?.created_at);
      const antigo = v7();
      const pedidoAntigo = { ...comConsentimento, client_mutation_id: antigo };
      const hashAnterior = createHash("sha256").update(JSON.stringify(["pre-fila", rodeioId, preFilaSchema.parse(pedidoAntigo)])).digest("hex");
      await db.insert(mutation_receipts).values({ client_mutation_id: antigo, tenant_id: "018f7f11-0000-7000-8000-000000000001", request_hash: hashAnterior, result_json: JSON.stringify(corpo), created_at: new Date().toISOString() });
      const repeticaoAntiga = await enviar(pedidoAntigo);
      expect(repeticaoAntiga.status).toBe(201);
      expect(await repeticaoAntiga.json()).toEqual(corpo);
      await db.update(pre_inscricoes_fila).set({ expira_em: new Date(0).toISOString() })
        .where(eq(pre_inscricoes_fila.codigo_curto, corpo.codigo_curto));
    } finally { client.close(); }
    expect((await consultar()).status).toBe(404);
  } finally {
    await api?.close();
    await rm(pasta, { recursive: true, force: true });
  }
}, 20_000);
