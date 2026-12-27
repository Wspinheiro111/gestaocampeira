import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, mutation_receipts, openDatabase, preflight_checklists, rodeios, tenants, usuarios } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { evidenciaSchema, hashEvidencia, verificarEvidencia } from "./evidencias.js";
import { provaImpressoraSchema, verificarProvaImpressora } from "./impressora.js";
import type { CredenciaisHub } from "../sync/credenciais.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const pedidoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, prova: provaImpressoraSchema,
  codigo_impresso: z.string().trim().toUpperCase().regex(/^PV-[0-9A-F]{16}$/) });
const retornoSchema = z.strictObject({ rodeio_id: uuidV7Schema, impressora_confirmada: z.literal(true), aprova_preflight: z.literal(false) });
const tecnicaSchema = z.object({ versao: z.literal(1), hub_device_id: uuidV7Schema, client_mutation_id: uuidV7Schema, assinatura: z.string().regex(/^[0-9a-f]{64}$/) });
const reciboTecnicoSchema = z.object({ evidencia: evidenciaSchema });

export function registrarConfirmacaoImpressora(api: FastifyInstance, banco: Banco, credenciais: CredenciaisHub): void {
  api.post("/api/v1/rodeios/:id/preflight/confirmar-impressora", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params);
    const pedido = pedidoSchema.safeParse(request.body);
    if (!params.success || !pedido.success) return reply.code(422).send({ erro: "Confira o ticket impresso e a solicitação." });
    const sessao = await exigirSessao(banco, request, ["PATRAO", "DIRETOR_CAMPEIRO", "SECRETARIA"], params.data.id);
    const emissor = await credenciais.doComputador(sessao.tenantId, pedido.data.prova.conteudo.device_id);
    if (!emissor) return reply.code(503).send({ erro: "Credencial de serviço do Hub não configurada." });
    const { prova, client_mutation_id, codigo_impresso } = pedido.data;
    const codigoHash = createHash("sha256").update(codigo_impresso).digest("hex");
    const hash = createHash("sha256").update(JSON.stringify(["confirmar-impressora-v1", params.data.id, sessao.actorId, prova, codigoHash])).digest("hex");
    try {
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [ator] = await tx.select({ papel: usuarios.role }).from(usuarios).innerJoin(tenants, eq(tenants.id, usuarios.tenant_id))
          .where(and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1), eq(tenants.ativo, 1)));
        if (!ator || ator.papel !== sessao.papel || !["PATRAO", "DIRETOR_CAMPEIRO", "SECRETARIA"].includes(ator.papel)) return { status: 403, erro: "Perfil sem autorização para confirmar a impressora." } as const;
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          return { status: 200, dados: retornoSchema.parse(JSON.parse(recibo.result_json)) } as const;
        }
        if (client_mutation_id === prova.conteudo.client_mutation_id || prova.conteudo.rodeio_id !== params.data.id || !verificarProvaImpressora(prova, emissor.token)) return { status: 403, erro: "Ticket de teste inválido para este rodeio." } as const;
        if (!timingSafeEqual(Buffer.from(codigoHash, "hex"), Buffer.from(prova.conteudo.referencia_hash, "hex"))) return { status: 409, erro: "O código não corresponde ao ticket impresso." } as const;
        const instante = Date.now(), diferenca = instante - Date.parse(prova.conteudo.enviado_em);
        if (diferenca < -60_000 || diferenca > 48 * 60 * 60_000) return { status: 409, erro: "O ticket de teste expirou ou possui horário inválido." } as const;
        const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, params.data.id), eq(rodeios.tenant_id, sessao.tenantId)));
        if (!rodeio) return { status: 404, erro: "Rodeio não encontrado." } as const;
        if (!["RASCUNHO", "INSCRICOES_ABERTAS"].includes(rodeio.status)) return { status: 409, erro: "O rodeio não está em preparação." } as const;
        const [tenant] = await tx.select().from(tenants).where(and(eq(tenants.id, sessao.tenantId), eq(tenants.ativo, 1)));
        if (!tenant) return { status: 404, erro: "Entidade não encontrada." } as const;
        const esperado = createHash("sha256").update(JSON.stringify(["preflight-impressora-v1", prova.conteudo.device_id,
          { client_mutation_id: prova.conteudo.client_mutation_id, rodeio_id: rodeio.id, entidade: tenant.nome_entidade.trim(), evento: rodeio.nome.trim() }])).digest("hex");
        if (esperado !== prova.conteudo.pedido_hash) return { status: 409, erro: "O ticket não identifica esta entidade e este rodeio." } as const;
        const [checklist] = await tx.select().from(preflight_checklists).where(and(eq(preflight_checklists.rodeio_id, rodeio.id), eq(preflight_checklists.tenant_id, sessao.tenantId)));
        if (!checklist || checklist.aprovado === 1 || checklist.check_banco_wal_ok !== 1 || checklist.check_ensaio_5_armadas_ok !== 1) return { status: 409, erro: "Execute as provas técnicas antes de confirmar a impressora." } as const;
        let detalhes: Record<string, unknown>;
        try { detalhes = z.record(z.string(), z.unknown()).parse(JSON.parse(checklist.detalhes_diagnostico_json)); }
        catch { return { status: 409, erro: "Os detalhes do pré-voo precisam de conferência." } as const; }
        const tecnica = tecnicaSchema.safeParse(detalhes.provas_tecnicas);
        if (!tecnica.success || tecnica.data.hub_device_id !== prova.conteudo.device_id) return { status: 409, erro: "O ticket não pertence ao Hub das provas técnicas." } as const;
        if (detalhes.prova_impressora !== undefined) {
          const anterior = z.object({ prova: provaImpressoraSchema }).safeParse(detalhes.prova_impressora);
          if (!anterior.success || anterior.data.prova.conteudo.device_id !== prova.conteudo.device_id) return { status: 409, erro: "A confirmação anterior precisa de conferência." } as const;
          if (anterior.data.prova.conteudo.client_mutation_id === prova.conteudo.client_mutation_id) return { status: 409, erro: "Este ticket já foi confirmado." } as const;
          if (Date.parse(anterior.data.prova.conteudo.enviado_em) > Date.parse(prova.conteudo.enviado_em)) return { status: 409, erro: "O ticket é anterior ao teste já confirmado." } as const;
        }
        const [registro] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, tecnica.data.client_mutation_id));
        let evidencia: z.infer<typeof evidenciaSchema>;
        try { if (!registro || registro.tenant_id !== sessao.tenantId) throw new Error("Recibo ausente."); evidencia = reciboTecnicoSchema.parse(JSON.parse(registro.result_json)).evidencia; }
        catch { return { status: 409, erro: "A evidência técnica precisa de conferência." } as const; }
        if (!registro || registro.request_hash !== hashEvidencia(evidencia) || evidencia.assinatura !== tecnica.data.assinatura || evidencia.conteudo.client_mutation_id !== tecnica.data.client_mutation_id
          || evidencia.conteudo.rodeio_id !== rodeio.id || evidencia.conteudo.device_id !== prova.conteudo.device_id
          || !verificarEvidencia(evidencia.conteudo, evidencia.assinatura, emissor.token)) return { status: 409, erro: "A evidência técnica precisa de conferência." } as const;
        const [reciboTicket] = await tx.select({ id: mutation_receipts.client_mutation_id }).from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, prova.conteudo.client_mutation_id));
        if (reciboTicket) return { status: 409, erro: "O identificador do ticket já foi utilizado." } as const;
        const agora = new Date(instante).toISOString();
        const [atualizado] = await tx.update(preflight_checklists).set({ check_impressora_ok: 1, executado_por: sessao.actorId, executado_em: agora,
          detalhes_diagnostico_json: JSON.stringify({ ...detalhes, prova_impressora: { prova, confirmada_por: sessao.actorId, confirmada_em: agora, client_mutation_id } }) })
          .where(and(eq(preflight_checklists.id, checklist.id), eq(preflight_checklists.tenant_id, sessao.tenantId), eq(preflight_checklists.aprovado, 0))).returning({ id: preflight_checklists.id });
        if (!atualizado) return { status: 409, erro: "O pré-voo mudou; confira novamente." } as const;
        await tx.insert(audit_logs).values({ id: v7(), tenant_id: sessao.tenantId, rodeio_id: rodeio.id, entidade_alvo: "preflight_checklists", registro_id: checklist.id,
          acao: "CONFIRMAR_IMPRESSORA_PREFLIGHT", usuario_id: sessao.actorId, pin_verificado: 0, motivo: "Confirmação visual do ticket de teste.",
          valor_novo_json: JSON.stringify({ client_mutation_id, device_id: prova.conteudo.device_id, referencia_hash: prova.conteudo.referencia_hash, enviado_em: prova.conteudo.enviado_em }), device_id: prova.conteudo.device_id, created_at: agora });
        const dados = { rodeio_id: rodeio.id, impressora_confirmada: true as const, aprova_preflight: false as const };
        await tx.insert(mutation_receipts).values({ client_mutation_id: prova.conteudo.client_mutation_id, tenant_id: sessao.tenantId,
          request_hash: createHash("sha256").update(JSON.stringify(["prova-impressora-v1", prova])).digest("hex"), result_json: JSON.stringify({ tipo: "PROVA_IMPRESSORA", prova }), created_at: agora });
        await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: agora });
        return { status: 200, dados } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
      return reply.header("cache-control", "no-store").send(resultado.dados);
    } catch (erro) {
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      throw erro;
    }
  });
}
