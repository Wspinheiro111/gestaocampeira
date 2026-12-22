import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { desc, eq, ne, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import {
  audit_logs, canchas, categorias, competidores, creditos_competidores, entidades_tradicionalistas, homologacao_pin, inscricao_membros, inscricoes,
  local_event_store, modalidades, mutation_receipts, openDatabase, patrocinadores_midia, preflight_checklists, pre_inscricoes_fila,
  rodeios, tenants, transacoes_financeiras, usuarios,
} from "@gestao-campeira/db";
import { snapshotSchema } from "./contrato.js";
import { conferirToken } from "./snapshot.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
class ConflitoSnapshot extends Error {}
const resultadoSchema = z.strictObject({ rodeio_id: uuidV7Schema, tenant_id: uuidV7Schema });

/** A nuvem explica o que fazer; sem uma explicação legível, vale o aviso genérico. */
async function motivoDaRecusa(resposta: Response): Promise<string> {
  const corpo = z.object({ erro: z.string().min(1).max(500) }).safeParse(await resposta.json().catch(() => null));
  return corpo.success ? corpo.data.erro : "A nuvem recusou a autoridade deste Hub para o rodeio.";
}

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

    // Registro ainda não enviado pode mudar cadastro ou criar crédito que este rodeio precisa levar.
    const [porEnviar] = await banco.select({ seq: local_event_store.seq }).from(local_event_store).where(ne(local_event_store.sync_status, "SENT")).limit(1);
    if (porEnviar) return reply.code(409).send({ erro: "Este Hub ainda tem registros que a nuvem não recebeu. Espere o envio terminar e tente de novo." });
    const [ultimo] = await banco.select({ seq: local_event_store.seq }).from(local_event_store).orderBy(desc(local_event_store.seq)).limit(1);

    let resposta: Response;
    try {
      const autoridade = await fetch(new URL(`/api/v1/sync/claim/${rodeioId}`, cloudUrl), {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ client_mutation_id, device_id: deviceId, ultima_seq: ultimo?.seq ?? 0 }), redirect: "error", signal: AbortSignal.timeout(15_000),
      });
      if (autoridade.status === 409) return reply.code(409).send({ erro: await motivoDaRecusa(autoridade) });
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

        // Um Hub que já fez outro rodeio tem cadastros antigos. Vale o da nuvem, que já recebeu tudo o que saiu daqui, menos com uma prova correndo.
        const [correndo] = await tx.select({ nome: rodeios.nome }).from(rodeios).where(eq(rodeios.status, "EM_ANDAMENTO")).limit(1);
        const exigirHubLivre = () => { if (correndo) throw new ConflitoSnapshot(`Os cadastros da nuvem mudaram e este Hub ainda opera "${correndo.nome}". Encerre a operação dele antes de carregar outro rodeio.`); };
        async function incluir<T extends { id: string }>(registros: readonly T[], tabela: { consultar: (id: string) => Promise<T[]>; gravar: (row: T) => Promise<unknown>; atualizar: (row: T) => Promise<unknown> }): Promise<void> {
          for (const registro of registros) {
            const [atual] = await tabela.consultar(registro.id);
            if (!atual) { await tabela.gravar(registro); continue; }
            if (isDeepStrictEqual(atual, registro)) continue;
            exigirHubLivre();
            await tabela.atualizar(registro);
          }
        }
        await incluir([snapshot.tenant], { consultar: async (id) => tx.select().from(tenants).where(eq(tenants.id, id)), gravar: async (row) => tx.insert(tenants).values(row), atualizar: async (row) => tx.update(tenants).set(row).where(eq(tenants.id, row.id)) });
        await incluir(snapshot.usuarios, { consultar: async (id) => tx.select().from(usuarios).where(eq(usuarios.id, id)), gravar: async (row) => tx.insert(usuarios).values(row), atualizar: async (row) => tx.update(usuarios).set(row).where(eq(usuarios.id, row.id)) });
        await incluir(snapshot.entidades, { consultar: async (id) => tx.select().from(entidades_tradicionalistas).where(eq(entidades_tradicionalistas.id, id)), gravar: async (row) => tx.insert(entidades_tradicionalistas).values(row),
          atualizar: async (row) => tx.update(entidades_tradicionalistas).set(row).where(eq(entidades_tradicionalistas.id, row.id)) });
        // Quem foi cadastrado neste balcão pode ter outro identificador na nuvem. Aqui continua valendo o do Hub, que a nuvem sabe traduzir.
        const idNoHub = new Map<string, string>();
        for (const pessoa of snapshot.competidores) {
          const encontradas = await tx.select().from(competidores).where(or(eq(competidores.id, pessoa.id), eq(competidores.cpf, pessoa.cpf)));
          const [atual] = encontradas;
          if (!atual) { await tx.insert(competidores).values(pessoa); continue; }
          if (encontradas.length > 1 || atual.cpf !== pessoa.cpf) throw new ConflitoSnapshot("O Hub e a nuvem têm CPFs diferentes para o mesmo competidor. Revise o cadastro antes de carregar o rodeio.");
          if (atual.id !== pessoa.id) idNoHub.set(pessoa.id, atual.id);
          const esperado = { ...pessoa, id: atual.id, created_at: atual.created_at };
          if (isDeepStrictEqual(atual, esperado)) continue;
          exigirHubLivre();
          await tx.update(competidores).set(esperado).where(eq(competidores.id, atual.id));
        }
        const comIdDoHub = <T extends { competidor_id: string }>(linha: T): T => ({ ...linha, competidor_id: idNoHub.get(linha.competidor_id) ?? linha.competidor_id });
        await tx.insert(rodeios).values(snapshot.rodeio);
        for (const origem of snapshot.origens_creditos) {
          const [conhecida] = await tx.select({ tenant_id: rodeios.tenant_id }).from(rodeios).where(eq(rodeios.id, origem.id));
          if (!conhecida) await tx.insert(rodeios).values(origem);
          else if (conhecida.tenant_id !== origem.tenant_id) throw new ConflitoSnapshot("O rodeio de origem de um crédito é de outra entidade neste Hub.");
        }
        for (const credito of snapshot.creditos.map(comIdDoHub)) {
          const [atual] = await tx.select().from(creditos_competidores).where(eq(creditos_competidores.id, credito.id));
          if (!atual) { await tx.insert(creditos_competidores).values(credito); continue; }
          if (atual.reservado_rodeio_id !== null || !isDeepStrictEqual({ ...atual, reservado_rodeio_id: rodeioId }, credito)) throw new ConflitoSnapshot("Um crédito deste Hub diverge do que a nuvem informou. Confira os rodeios anteriores antes de carregar este.");
          await tx.update(creditos_competidores).set({ reservado_rodeio_id: rodeioId }).where(eq(creditos_competidores.id, credito.id));
        }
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
        if (snapshot.membros.length) await tx.insert(inscricao_membros).values(snapshot.membros.map(comIdDoHub));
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
