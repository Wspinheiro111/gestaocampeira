import { createHash, createHmac } from "node:crypto";
import { compare } from "bcryptjs";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { pinSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, homologacao_pin, mutation_receipts, openDatabase, preflight_checklists, rodeios, tenants, usuarios } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { impedimentoDaCarga } from "../inscricoes/elegibilidade.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const entradaSchema = z.strictObject({
  client_mutation_id: uuidV7Schema,
  override: z.strictObject({ pin: pinSchema, motivo: z.string().trim().min(10).max(1000) }).optional(),
});

export function registrarInicioRodeio(api: FastifyInstance, banco: Banco, segredo: string): void {
  api.post("/api/v1/rodeios/:id/iniciar-operacao", {
    config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    const params = z.object({ id: uuidV7Schema }).safeParse(request.params);
    const entrada = entradaSchema.safeParse(request.body);
    if (!params.success || !entrada.success) return reply.code(422).send({ erro: "Confira os dados da solicitação." });
    const { id } = params.data;
    const sessao = await exigirSessao(banco, request, ["PATRAO", "DIRETOR_CAMPEIRO"], id);
    const { client_mutation_id, override } = entrada.data;
    const pinHash = override ? createHmac("sha256", segredo).update(override.pin).digest("hex") : null;
    const hash = createHash("sha256").update(JSON.stringify(["iniciar-operacao", id, sessao.actorId, override?.motivo ?? null, pinHash])).digest("hex");

    const [atorAntes] = override ? await banco.select({ pin: usuarios.pin_cancha_hash, papel: usuarios.role }).from(usuarios)
      .where(and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1))) : [];
    const pinConfere = !!override && !!atorAntes?.pin && await compare(override.pin, atorAntes.pin);
    try {
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [ator] = await tx.select({ pin: usuarios.pin_cancha_hash, papel: usuarios.role }).from(usuarios)
          .innerJoin(tenants, eq(tenants.id, usuarios.tenant_id))
          .where(and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1), eq(tenants.ativo, 1)));
        if (!ator || !["PATRAO", "DIRETOR_CAMPEIRO"].includes(ator.papel)) return { status: 403, erro: "Perfil sem autorização para iniciar o rodeio." } as const;
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          return { status: 200, dados: z.object({ status: z.literal("EM_ANDAMENTO") }).parse(JSON.parse(recibo.result_json)) } as const;
        }
        const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, id), eq(rodeios.tenant_id, sessao.tenantId)));
        if (!rodeio) return { status: 404, erro: "Rodeio não encontrado." } as const;
        if (rodeio.status !== "INSCRICOES_ABERTAS") return { status: 409, erro: "O rodeio precisa estar com inscrições abertas." } as const;
        const [checklist] = await tx.select().from(preflight_checklists).where(and(eq(preflight_checklists.rodeio_id, id), eq(preflight_checklists.tenant_id, sessao.tenantId)));
        const preVooAprovado = checklist?.aprovado === 1 && checklist.check_banco_wal_ok === 1 && checklist.check_https_lan_ok === 1
          && checklist.check_impressora_ok === 1 && checklist.check_tablet_jurado_ok === 1
          && checklist.check_ensaio_5_armadas_ok === 1 && checklist.check_contingencia_pdf_ok === 1;
        if (!preVooAprovado && !override) return { status: 409, erro: "O pré-voo precisa ser aprovado antes do início." } as const;
        // Depois daqui a nuvem para de aceitar mudanças. O que o parque recusaria precisa aparecer agora.
        const impedimento = await impedimentoDaCarga(tx, rodeio);
        if (impedimento) return { status: 409, erro: impedimento } as const;

        const agora = new Date().toISOString();
        if (!preVooAprovado && override) {
          if (!pinConfere || !ator.pin || ator.pin !== atorAntes?.pin || ator.papel !== atorAntes.papel) return { status: 403, erro: "PIN inválido ou perfil alterado." } as const;
          const auditoriaId = v7();
          await tx.insert(audit_logs).values({
            id: auditoriaId, tenant_id: sessao.tenantId, rodeio_id: id, entidade_alvo: "rodeios", registro_id: id,
            acao: "OVERRIDE_PREFLIGHT", usuario_id: sessao.actorId, pin_verificado: 1,
            valor_anterior_json: JSON.stringify({ status: rodeio.status }), valor_novo_json: JSON.stringify({ status: "EM_ANDAMENTO" }),
            motivo: override.motivo, device_id: null, created_at: agora,
          });
          await tx.insert(homologacao_pin).values({
            id: v7(), client_mutation_id, tenant_id: sessao.tenantId, rodeio_id: id, usuario_id: sessao.actorId,
            audit_log_id: auditoriaId, acao: "OVERRIDE_PREFLIGHT", verificado_em: agora,
          });
        }
        // Com o pré-voo aprovado não há PIN, mas quem começou o rodeio também fica registrado.
        if (preVooAprovado) await tx.insert(audit_logs).values({
          id: v7(), tenant_id: sessao.tenantId, rodeio_id: id, entidade_alvo: "rodeios", registro_id: id, acao: "INICIAR_OPERACAO", usuario_id: sessao.actorId, pin_verificado: 0,
          valor_anterior_json: JSON.stringify({ status: rodeio.status }), valor_novo_json: JSON.stringify({ status: "EM_ANDAMENTO" }), motivo: "Início do rodeio com o pré-voo aprovado.", device_id: null, created_at: agora,
        });
        await tx.update(rodeios).set({ status: "EM_ANDAMENTO", updated_at: agora })
          .where(and(eq(rodeios.id, id), eq(rodeios.tenant_id, sessao.tenantId)));
        const dados = { status: "EM_ANDAMENTO" as const };
        await tx.insert(mutation_receipts).values({
          client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: agora,
        });
        return { status: 200, dados } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
      return reply.header("cache-control", "no-store").code(resultado.status).send(resultado.dados);
    } catch (erro) {
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      throw erro;
    }
  });
}
