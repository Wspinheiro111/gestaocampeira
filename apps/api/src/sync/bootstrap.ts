import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import {
  audit_logs, canchas, categorias, competidores, entidades_tradicionalistas, homologacao_pin, inscricao_membros, inscricoes,
  modalidades, mutation_receipts, openDatabase, patrocinadores_midia, preflight_checklists, pre_inscricoes_fila,
  rodeios, tenants, transacoes_financeiras, usuarios,
} from "@gestao-campeira/db";
import { snapshotSchema } from "./contrato.js";
import { conferirToken } from "./snapshot.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
class ConflitoSnapshot extends Error {}
const resultadoSchema = z.strictObject({ rodeio_id: uuidV7Schema, tenant_id: uuidV7Schema });

export function registrarBootstrap(api: FastifyInstance, banco: Banco, cloudUrl?: string, token?: string, deviceId?: string): void {
  api.post("/api/v1/sync/bootstrap/:rodeioId", {
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    if (!cloudUrl || !token || !deviceId) return reply.code(503).send({ erro: "Sincronização do Hub não configurada." });
    if (!conferirToken(request.headers.authorization, token)) return reply.code(401).send({ erro: "Credencial de sincronização inválida." });
    const params = z.object({ rodeioId: uuidV7Schema }).safeParse(request.params);
    const body = z.strictObject({ client_mutation_id: uuidV7Schema }).safeParse(request.body);
    if (!params.success || !body.success) return reply.code(422).send({ erro: "Confira os dados da transferência." });
    const { rodeioId } = params.data;
    const { client_mutation_id } = body.data;
    const hash = createHash("sha256").update(JSON.stringify(["bootstrap", rodeioId])).digest("hex");
    const [anterior] = await banco.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
    if (anterior) {
      if (anterior.request_hash !== hash) return reply.code(409).send({ erro: "Identificador da solicitação já utilizado." });
      return reply.header("cache-control", "no-store").send(resultadoSchema.parse(JSON.parse(anterior.result_json)));
    }
    const [jaImportado] = await banco.select({ id: rodeios.id }).from(rodeios).where(eq(rodeios.id, rodeioId));
    if (jaImportado) return reply.code(409).send({ erro: "Este rodeio já existe no Hub. Preserve o banco para retomar a operação existente." });

    let resposta: Response;
    try {
      const autoridade = await fetch(new URL(`/api/v1/sync/claim/${rodeioId}`, cloudUrl), {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ client_mutation_id, device_id: deviceId }), redirect: "error", signal: AbortSignal.timeout(15_000),
      });
      if (autoridade.status === 409) return reply.code(409).send({ erro: "A nuvem recusou a autoridade deste Hub para o rodeio." });
      if (!autoridade.ok) return reply.code(502).send({ erro: "A nuvem não liberou a autoridade do Hub." });
      resposta = await fetch(new URL(`/api/v1/sync/snapshot/${rodeioId}`, cloudUrl), {
        headers: { authorization: `Bearer ${token}`, "x-hub-device-id": deviceId }, redirect: "error", signal: AbortSignal.timeout(15_000),
      });
    } catch {
      return reply.code(503).send({ erro: "Não foi possível acessar a nuvem para carregar o rodeio." });
    }
    if (!resposta.ok) return reply.code(502).send({ erro: "A nuvem não liberou o snapshot do rodeio." });
    let snapshot;
    try {
      snapshot = snapshotSchema.parse(await resposta.json());
      if (snapshot.rodeio.id !== rodeioId) throw new Error("Rodeio divergente.");
    } catch {
      return reply.code(502).send({ erro: "O snapshot recebido da nuvem é inválido." });
    }

    try {
      const dados = await banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
        if (recibo) {
          if (recibo.request_hash !== hash || recibo.tenant_id !== snapshot.tenant.id) throw new ConflitoSnapshot("Identificador da solicitação já utilizado.");
          return resultadoSchema.parse(JSON.parse(recibo.result_json));
        }
        const [existente] = await tx.select({ id: rodeios.id }).from(rodeios).where(eq(rodeios.id, rodeioId));
        if (existente) throw new ConflitoSnapshot("Este rodeio já existe no Hub. Preserve o banco para retomar a operação existente.");

        async function incluir<T extends { id: string }>(
          registros: readonly T[], consultar: (id: string) => Promise<T[]>, gravar: (row: T) => Promise<unknown>,
        ): Promise<void> {
          for (const registro of registros) {
            const [atual] = await consultar(registro.id);
            if (atual) {
              if (!isDeepStrictEqual(atual, registro)) throw new ConflitoSnapshot("O Hub contém um cadastro divergente. Revise os dados antes de importar.");
            } else {
              await gravar(registro);
            }
          }
        }
        await incluir([snapshot.tenant], async (id) => tx.select().from(tenants).where(eq(tenants.id, id)), async (row) => tx.insert(tenants).values(row));
        await incluir(snapshot.usuarios, async (id) => tx.select().from(usuarios).where(eq(usuarios.id, id)), async (row) => tx.insert(usuarios).values(row));
        await incluir(snapshot.entidades, async (id) => tx.select().from(entidades_tradicionalistas).where(eq(entidades_tradicionalistas.id, id)), async (row) => tx.insert(entidades_tradicionalistas).values(row));
        await incluir(snapshot.competidores, async (id) => tx.select().from(competidores).where(eq(competidores.id, id)), async (row) => tx.insert(competidores).values(row));
        await tx.insert(rodeios).values(snapshot.rodeio);
        if (snapshot.preflight) await tx.insert(preflight_checklists).values(snapshot.preflight);
        if (snapshot.canchas.length) await tx.insert(canchas).values(snapshot.canchas);
        if (snapshot.modalidades.length) await tx.insert(modalidades).values(snapshot.modalidades);
        if (snapshot.categorias.length) await tx.insert(categorias).values(snapshot.categorias);
        const pendentes = [...snapshot.inscricoes];
        const inseridas = new Set<string>();
        while (pendentes.length) {
          const indice = pendentes.findIndex((item) => item.inscricao_origem_id === null || inseridas.has(item.inscricao_origem_id));
          if (indice < 0) throw new ConflitoSnapshot("O snapshot contém uma cadeia de recompras inválida.");
          const [inscricao] = pendentes.splice(indice, 1);
          if (!inscricao) throw new ConflitoSnapshot("Inscrição ausente no snapshot.");
          await tx.insert(inscricoes).values(inscricao);
          inseridas.add(inscricao.id);
        }
        if (snapshot.membros.length) await tx.insert(inscricao_membros).values(snapshot.membros);
        if (snapshot.prefila.length) await tx.insert(pre_inscricoes_fila).values(snapshot.prefila);
        if (snapshot.pagamentos.length) await tx.insert(transacoes_financeiras).values(snapshot.pagamentos);
        if (snapshot.patrocinadores.length) await tx.insert(patrocinadores_midia).values(snapshot.patrocinadores);
        if (snapshot.auditorias.length) await tx.insert(audit_logs).values(snapshot.auditorias);
        if (snapshot.autorizacoes.length) await tx.insert(homologacao_pin).values(snapshot.autorizacoes);
        const resultado = { rodeio_id: rodeioId, tenant_id: snapshot.tenant.id };
        await tx.insert(mutation_receipts).values({
          client_mutation_id, tenant_id: snapshot.tenant.id, request_hash: hash,
          result_json: JSON.stringify(resultado), created_at: new Date().toISOString(),
        });
        return resultado;
      });
      return reply.header("cache-control", "no-store").send(dados);
    } catch (erro) {
      if (erro instanceof ConflitoSnapshot) return reply.code(409).send({ erro: erro.message });
      throw erro;
    }
  });
}
