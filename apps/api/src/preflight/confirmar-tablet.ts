import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, canchas, mutation_receipts, openDatabase, preflight_checklists, rodeios, tenants, usuarios } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { evidenciaSchema, hashEvidencia, verificarEvidencia } from "./evidencias.js";
import { provaTabletSchema, verificarProvaTablet } from "./tablet.js";
import type { CredenciaisHub } from "../sync/credenciais.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const pedidoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, prova: provaTabletSchema,
  codigo_exibido: z.string().trim().toUpperCase().regex(/^TC-[0-9A-F]{16}$/) });
const recuperacaoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, prova: provaTabletSchema });
const respostaSchema = z.strictObject({ rodeio_id: uuidV7Schema, conexao_jurado_confirmada: z.literal(true), tela_jurado_verificada: z.boolean(), contexto_seguro_confirmado: z.boolean().default(false), aprova_preflight: z.literal(false) });
const tecnicaSchema = z.object({ versao: z.literal(1), hub_device_id: uuidV7Schema, client_mutation_id: uuidV7Schema, assinatura: z.string().regex(/^[0-9a-f]{64}$/) });

export function registrarConfirmacaoTablet(api: FastifyInstance, banco: Banco, credenciais: CredenciaisHub): void {
  // Apenas consulta um recibo já confirmado; não cria uma confirmação nem depende do código ainda estar visível.
  api.post("/api/v1/rodeios/:id/preflight/recuperar-confirmacao-tablet", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params), pedido = recuperacaoSchema.safeParse(request.body);
    if (!params.success || !pedido.success) return reply.code(422).send({ erro: "Confira os dados da confirmação." });
    const sessao = await exigirSessao(banco, request, ["PATRAO", "DIRETOR_CAMPEIRO", "SECRETARIA"], params.data.id);
    const { prova, client_mutation_id } = pedido.data;
    if (prova.conteudo.tenant_id !== sessao.tenantId || prova.conteudo.rodeio_id !== params.data.id || prova.conteudo.client_mutation_id === client_mutation_id) return reply.code(409).send({ erro: "A prova não corresponde à confirmação solicitada." });
    const hash = createHash("sha256").update(JSON.stringify(["confirmar-tablet-v1", params.data.id, sessao.actorId, prova, prova.conteudo.codigo_hash])).digest("hex");
    const resultado = await banco.transaction(async (tx) => {
      const [ator] = await tx.select({ papel: usuarios.role }).from(usuarios).innerJoin(tenants, eq(tenants.id, usuarios.tenant_id))
        .where(and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1), eq(tenants.ativo, 1)));
      if (!ator || ator.papel !== sessao.papel || !["PATRAO", "DIRETOR_CAMPEIRO", "SECRETARIA"].includes(ator.papel)) return { status: 403, erro: "Perfil sem autorização para consultar a confirmação." } as const;
      const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
      if (!recibo) return { status: 404, erro: "A confirmação ainda não foi registrada." } as const;
      if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "A confirmação não corresponde à prova ou ao responsável." } as const;
      const dados = respostaSchema.parse(JSON.parse(recibo.result_json));
      if (dados.rodeio_id !== params.data.id) return { status: 409, erro: "A confirmação não corresponde ao rodeio." } as const;
      return { status: 200, dados } as const;
    });
    if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
    return reply.header("cache-control", "no-store").send(resultado.dados);
  });
  api.post("/api/v1/rodeios/:id/preflight/confirmar-tablet", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params), pedido = pedidoSchema.safeParse(request.body);
    if (!params.success || !pedido.success) return reply.code(422).send({ erro: "Confira o código e a solicitação." });
    const sessao = await exigirSessao(banco, request, ["PATRAO", "DIRETOR_CAMPEIRO", "SECRETARIA"], params.data.id);
    const emissor = await credenciais.doComputador(sessao.tenantId, pedido.data.prova.conteudo.device_id);
    if (!emissor) return reply.code(503).send({ erro: "Credencial de serviço do Hub não configurada." });
    const { prova, client_mutation_id, codigo_exibido } = pedido.data;
    const codigoHash = createHash("sha256").update(codigo_exibido).digest("hex");
    const hash = createHash("sha256").update(JSON.stringify(["confirmar-tablet-v1", params.data.id, sessao.actorId, prova, codigoHash])).digest("hex");
    try {
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [ator] = await tx.select({ papel: usuarios.role }).from(usuarios).innerJoin(tenants, eq(tenants.id, usuarios.tenant_id))
          .where(and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1), eq(tenants.ativo, 1)));
        if (!ator || ator.papel !== sessao.papel || !["PATRAO", "DIRETOR_CAMPEIRO", "SECRETARIA"].includes(ator.papel)) return { status: 403, erro: "Perfil sem autorização para confirmar o tablet." } as const;
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          return { status: 200, dados: respostaSchema.parse(JSON.parse(recibo.result_json)) } as const;
        }
        const c = prova.conteudo;
        if (client_mutation_id === c.client_mutation_id || c.rodeio_id !== params.data.id || c.tenant_id !== sessao.tenantId || !verificarProvaTablet(prova, emissor.token)) return { status: 403, erro: "Prova de conexão inválida para este rodeio." } as const;
        if (!timingSafeEqual(Buffer.from(codigoHash, "hex"), Buffer.from(c.codigo_hash, "hex"))) return { status: 409, erro: "O código não corresponde ao dispositivo conectado." } as const;
        const agoraMs = Date.now(), ping = Date.parse(c.ping_em), verificado = Date.parse(c.verificado_em);
        if (verificado < ping || verificado - ping > 60_000 || agoraMs - verificado > 15 * 60_000 || verificado > agoraMs + 60_000) return { status: 409, erro: "A conexão do jurado expirou ou possui horário inválido." } as const;
        const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, params.data.id), eq(rodeios.tenant_id, sessao.tenantId)));
        const [cancha] = await tx.select().from(canchas).where(and(eq(canchas.id, c.cancha_id), eq(canchas.rodeio_id, params.data.id), eq(canchas.tenant_id, sessao.tenantId), eq(canchas.ativa, 1)));
        const [juiz] = await tx.select().from(usuarios).where(and(eq(usuarios.id, c.usuario_id), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1)));
        if (!rodeio || !cancha || !juiz || !["JUIZ", "JUIZ_CHEFE"].includes(juiz.role)) return { status: 409, erro: "Jurado ou cancha não estão disponíveis." } as const;
        if (!["RASCUNHO", "INSCRICOES_ABERTAS"].includes(rodeio.status)) return { status: 409, erro: "O rodeio não está em preparação." } as const;
        const [checklist] = await tx.select().from(preflight_checklists).where(and(eq(preflight_checklists.rodeio_id, rodeio.id), eq(preflight_checklists.tenant_id, sessao.tenantId)));
        if (!checklist || checklist.aprovado === 1 || checklist.check_banco_wal_ok !== 1 || checklist.check_ensaio_5_armadas_ok !== 1) return { status: 409, erro: "Execute as provas técnicas antes de confirmar o dispositivo." } as const;
        let detalhes: Record<string, unknown>;
        try { detalhes = z.record(z.string(), z.unknown()).parse(JSON.parse(checklist.detalhes_diagnostico_json)); }
        catch { return { status: 409, erro: "Os detalhes do pré-voo precisam de conferência." } as const; }
        const tecnica = tecnicaSchema.safeParse(detalhes.provas_tecnicas);
        if (!tecnica.success || tecnica.data.hub_device_id !== c.device_id) return { status: 409, erro: "A conexão não pertence ao Hub das provas técnicas." } as const;
        if (detalhes.prova_tablet !== undefined) {
          const anterior = z.object({ prova: provaTabletSchema }).safeParse(detalhes.prova_tablet);
          if (!anterior.success || anterior.data.prova.conteudo.device_id !== c.device_id) return { status: 409, erro: "A confirmação anterior precisa de conferência." } as const;
          if (anterior.data.prova.conteudo.codigo_hash === c.codigo_hash) return { status: 409, erro: "Este código já foi confirmado." } as const;
          if (Date.parse(anterior.data.prova.conteudo.ping_em) >= ping) return { status: 409, erro: "A conexão não é posterior à prova já confirmada." } as const;
        }
        const [registro] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, tecnica.data.client_mutation_id));
        let evidencia: z.infer<typeof evidenciaSchema>;
        try { if (!registro || registro.tenant_id !== sessao.tenantId) throw new Error("Recibo ausente."); evidencia = z.object({ evidencia: evidenciaSchema }).parse(JSON.parse(registro.result_json)).evidencia; }
        catch { return { status: 409, erro: "A evidência técnica precisa de conferência." } as const; }
        if (!registro || registro.request_hash !== hashEvidencia(evidencia) || evidencia.assinatura !== tecnica.data.assinatura
          || evidencia.conteudo.client_mutation_id !== tecnica.data.client_mutation_id || evidencia.conteudo.rodeio_id !== rodeio.id
          || evidencia.conteudo.device_id !== c.device_id || !verificarEvidencia(evidencia.conteudo, evidencia.assinatura, emissor.token)) return { status: 409, erro: "A evidência técnica precisa de conferência." } as const;
        const [reciboProva] = await tx.select({ id: mutation_receipts.client_mutation_id }).from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, c.client_mutation_id));
        if (reciboProva) return { status: 409, erro: "O identificador da prova já foi utilizado." } as const;
        const agora = new Date(agoraMs).toISOString();
        // O código só existe na tela /jurado aberta no aparelho. O item de HTTPS segue o último aparelho testado: um tablet sem uso offline volta a deixá-lo pendente.
        const contextoSeguro = Object.values(c.ambiente).every(Boolean);
        const [atualizado] = await tx.update(preflight_checklists).set({ check_tablet_jurado_ok: 1, check_https_lan_ok: contextoSeguro ? 1 : 0, executado_por: sessao.actorId, executado_em: agora,
          detalhes_diagnostico_json: JSON.stringify({ ...detalhes, prova_tablet: { prova, confirmada_por: sessao.actorId, confirmada_em: agora, client_mutation_id } }) })
          .where(and(eq(preflight_checklists.id, checklist.id), eq(preflight_checklists.tenant_id, sessao.tenantId), eq(preflight_checklists.aprovado, 0))).returning({ id: preflight_checklists.id });
        if (!atualizado) return { status: 409, erro: "O pré-voo mudou; confira novamente." } as const;
        await tx.insert(audit_logs).values({ id: v7(), tenant_id: sessao.tenantId, rodeio_id: rodeio.id, entidade_alvo: "preflight_checklists", registro_id: checklist.id,
          acao: "CONFIRMAR_CONEXAO_JURADO_PREFLIGHT", usuario_id: sessao.actorId, pin_verificado: 0, motivo: "Confirmação visual do dispositivo de jurado conectado.",
          valor_novo_json: JSON.stringify({ client_mutation_id, juiz_id: c.usuario_id, cancha_id: c.cancha_id, device_id: c.device_id, codigo_hash: c.codigo_hash, ambiente: c.ambiente, ping_em: c.ping_em }), device_id: c.device_id, created_at: agora });
        const dados = { rodeio_id: rodeio.id, conexao_jurado_confirmada: true as const, tela_jurado_verificada: true, contexto_seguro_confirmado: contextoSeguro, aprova_preflight: false as const };
        await tx.insert(mutation_receipts).values({ client_mutation_id: c.client_mutation_id, tenant_id: sessao.tenantId,
          request_hash: createHash("sha256").update(JSON.stringify(["prova-tablet-v1", prova])).digest("hex"), result_json: JSON.stringify({ tipo: "PROVA_TABLET", prova }), created_at: agora });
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
