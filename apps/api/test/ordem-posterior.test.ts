import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq } from "drizzle-orm";
import { audit_logs, homologacao_pin, inscricoes, local_event_store, modalidades, openDatabase, ordem_chamada, rodeios, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { z } from "zod";
import { criarApi } from "../src/app.js";

it("sorteia a próxima classificatória somente após a anterior homologada, sem incluir entradas estranhas", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-volta-posterior-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const rodeioId = "018f7f11-0000-7000-8000-000000000002";
  const canchaId = "018f7f11-0000-7000-8000-000000000004";
  let api: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    for (const tarefa of ["migrate", "seed"]) execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], {
      cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl },
    });
    const { client, db } = await openDatabase({ url: databaseUrl });
    const voltaAnteriorId = v7(), voltaPendenteId = v7();
    let modalidadeId: string, tenantId: string, diretorId: string, elegivelId: string, recompraId: string, outraRecompraId: string;
    try {
      const [modalidade] = await db.select().from(modalidades).where(eq(modalidades.nome, "Tiro de Laço Individual"));
      const [diretor] = await db.select().from(usuarios).where(eq(usuarios.role, "DIRETOR_CAMPEIRO"));
      if (!modalidade || !diretor) throw new Error("Fixtures ausentes.");
      modalidadeId = modalidade.id; tenantId = modalidade.tenant_id; diretorId = diretor.id;
      const [primeira, eliminada, estranha] = await db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidadeId)).orderBy(asc(inscricoes.id)).limit(3);
      if (!primeira || !eliminada || !estranha) throw new Error("Inscrições insuficientes.");
      elegivelId = primeira.id;
      await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(eq(inscricoes.id, primeira.id));
      await db.update(inscricoes).set({ status_pagamento: "PAGO", eliminado: 1 }).where(eq(inscricoes.id, eliminada.id));
      await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(eq(inscricoes.id, estranha.id));
      const agora = new Date().toISOString();
      await db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, rodeioId));
      await db.insert(voltas_baterias).values([{ id: voltaAnteriorId, tenant_id: tenantId, modalidade_id: modalidadeId, cancha_id: canchaId, numero_volta: 1, fase: "CLASSIFICATORIA", status: "ENCERRADA", created_at: agora },
        { id: voltaPendenteId, tenant_id: tenantId, modalidade_id: modalidadeId, cancha_id: canchaId, numero_volta: 2, fase: "CLASSIFICATORIA", status: "PENDENTE", created_at: agora }]);
      await db.insert(ordem_chamada).values([{ id: v7(), volta_id: voltaAnteriorId, inscricao_id: primeira.id, posicao: 1, status: "CONCLUIDO" }, { id: v7(), volta_id: voltaAnteriorId, inscricao_id: eliminada.id, posicao: 2, status: "CONCLUIDO" }]);
      recompraId = v7();
      await db.insert(inscricoes).values({ ...primeira, id: recompraId, client_mutation_id: v7(), codigo_formacao: "SEC-RECOMPRA-TESTE", is_recompra: 1, inscricao_origem_id: primeira.id, status_pagamento: "PAGO" });
      outraRecompraId = v7();
      await db.insert(inscricoes).values({ ...estranha, id: outraRecompraId, client_mutation_id: v7(), codigo_formacao: "SEC-RECOMPRA-OUTRA", is_recompra: 1, inscricao_origem_id: estranha.id, status_pagamento: "PAGO" });
    } finally { client.close(); }
    api = await criarApi({ databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB" });
    const token = api.jwt.sign({ sub: diretorId, tenant_id: tenantId, rodeio_id: rodeioId });
    const gerar = (payload: object) => api!.inject({ method: "POST", url: `/api/v1/modalidades/${modalidadeId}/voltas/gerar-ordem`, headers: { authorization: `Bearer ${token}` }, payload });
    const pedido = { client_mutation_id: v7(), cancha_id: canchaId, volta_id: voltaPendenteId, device_id: "diretor" };
    expect((await gerar(pedido)).statusCode).toBe(409);
    const { client: preparo, db: banco } = await openDatabase({ url: databaseUrl });
    try {
      await expect(banco.update(voltas_baterias).set({ status: "HOMOLOGADA" }).where(eq(voltas_baterias.id, voltaAnteriorId))).rejects.toThrow();
      expect((await gerar(pedido)).statusCode).toBe(409);
      // A fixture de evidência cobre o sorteio; a verificação real do PIN pertence à futura rota de homologação.
      const assinadoEm = new Date().toISOString(), auditId = v7();
      await banco.insert(audit_logs).values({ id: auditId, tenant_id: tenantId, rodeio_id: rodeioId, entidade_alvo: "voltas_baterias", registro_id: voltaAnteriorId, acao: "HOMOLOGAR_VOLTA", usuario_id: diretorId, pin_verificado: 1, motivo: "OK", created_at: assinadoEm });
      await banco.insert(homologacao_pin).values({ id: v7(), client_mutation_id: v7(), tenant_id: tenantId, rodeio_id: rodeioId, volta_id: voltaAnteriorId, usuario_id: diretorId, audit_log_id: auditId, acao: "HOMOLOGAR_VOLTA", verificado_em: assinadoEm });
      await banco.update(voltas_baterias).set({ status: "HOMOLOGADA", homologada_por: diretorId, homologada_por_pin_em: assinadoEm }).where(eq(voltas_baterias.id, voltaAnteriorId));
      const recompraBloqueada = await gerar(pedido);
      expect(recompraBloqueada.statusCode).toBe(409);
      expect(recompraBloqueada.json()).toMatchObject({ erro: expect.stringContaining("recompra") });
      await banco.update(inscricoes).set({ status_pagamento: "CANCELADO" }).where(eq(inscricoes.id, recompraId));
      expect((await gerar(pedido)).statusCode).toBe(409);
      await banco.update(inscricoes).set({ status_pagamento: "CANCELADO" }).where(eq(inscricoes.id, outraRecompraId));
      const sucesso = await gerar(pedido);
      expect(sucesso.statusCode).toBe(201);
      expect(z.object({ volta_id: z.string(), quantidade: z.number() }).parse(sucesso.json())).toEqual({ volta_id: voltaPendenteId, quantidade: 1 });
      expect((await gerar(pedido)).json()).toEqual(sucesso.json());
      expect((await gerar({ ...pedido, client_mutation_id: v7() })).statusCode).toBe(409);
      expect(await banco.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, voltaPendenteId))).toMatchObject([{ inscricao_id: elegivelId, posicao: 1, status: "AGUARDANDO" }]);
      expect(await banco.select().from(voltas_baterias).where(eq(voltas_baterias.id, voltaPendenteId))).toMatchObject([{ numero_volta: 2, status: "EM_ANDAMENTO" }]);
      expect(await banco.select().from(local_event_store).where(eq(local_event_store.client_mutation_id, pedido.client_mutation_id))).toHaveLength(1);
    } finally { preparo.close(); }
  } finally { await api?.close(); await rm(pasta, { recursive: true, force: true }); }
}, 30_000);
