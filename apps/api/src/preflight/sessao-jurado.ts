import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { canchas, mutation_receipts, openDatabase, preflight_checklists, rodeios, tenants, usuarios } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { evidenciaSchema, hashEvidencia, verificarEvidencia } from "./evidencias.js";
import type { CredenciaisHub } from "../sync/credenciais.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const pedidoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, cancha_id: uuidV7Schema });
const conteudoSchema = z.strictObject({ versao: z.literal(1), client_mutation_id: uuidV7Schema, tenant_id: uuidV7Schema, rodeio_id: uuidV7Schema,
  cancha_id: uuidV7Schema, usuario_id: uuidV7Schema, papel: z.enum(["JUIZ", "JUIZ_CHEFE"]), hub_device_id: uuidV7Schema,
  emitida_em: utcTimestampSchema, expira_em: utcTimestampSchema });
export const sessaoJuradoSchema = z.strictObject({ conteudo: conteudoSchema, assinatura: z.string().regex(/^[0-9a-f]{64}$/) });
type Conteudo = z.infer<typeof conteudoSchema>;
const serializar = (c: Conteudo) => JSON.stringify(["gestao-campeira-preflight-jurado-v1", c.versao, c.client_mutation_id, c.tenant_id, c.rodeio_id, c.cancha_id, c.usuario_id, c.papel, c.hub_device_id, c.emitida_em, c.expira_em]);
const assinar = (c: Conteudo, token: string) => createHmac("sha256", token).update(serializar(c)).digest("hex");
export function validarSessaoJurado(entrada: unknown, token: string, deviceId: string): Conteudo | null {
  const sessao = sessaoJuradoSchema.safeParse(entrada);
  if (!sessao.success) return null;
  const { conteudo, assinatura } = sessao.data;
  if (!timingSafeEqual(Buffer.from(assinar(conteudo, token), "hex"), Buffer.from(assinatura, "hex")) || conteudo.hub_device_id !== deviceId) return null;
  const agora = Date.now(), inicio = Date.parse(conteudo.emitida_em), fim = Date.parse(conteudo.expira_em);
  if (inicio > agora + 60_000 || fim <= agora || fim <= inicio || fim - inicio > 5 * 60_000) return null;
  return conteudo;
}

// Sessão efêmera limitada ao pré-voo: não autoriza julgamento nem acesso às salas do rodeio.
export function registrarSessaoJurado(api: FastifyInstance, banco: Banco, credenciais: CredenciaisHub): void {
  api.post("/api/v1/rodeios/:id/preflight/sessao-jurado", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params);
    const pedido = pedidoSchema.safeParse(request.body);
    if (!params.success || !pedido.success) return reply.code(422).send({ erro: "Confira os dados da cancha." });
    const sessao = await exigirSessao(banco, request, ["JUIZ", "JUIZ_CHEFE"], params.data.id);
    const emissor = await credenciais.doPreVoo(sessao.tenantId, params.data.id);
    if (!emissor) return reply.code(503).send({ erro: "Credencial de serviço do Hub não configurada." });
    const hash = createHash("sha256").update(JSON.stringify(["sessao-jurado-preflight-v1", params.data.id, pedido.data.cancha_id, sessao.actorId])).digest("hex");
    try {
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [ator] = await tx.select({ papel: usuarios.role }).from(usuarios).innerJoin(tenants, eq(tenants.id, usuarios.tenant_id))
          .where(and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1), eq(tenants.ativo, 1)));
        if (!ator || ator.papel !== sessao.papel || !["JUIZ", "JUIZ_CHEFE"].includes(ator.papel)) return { status: 403, erro: "O jurado não está autorizado." } as const;
        const [anterior] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, pedido.data.client_mutation_id));
        if (anterior) {
          if (anterior.tenant_id !== sessao.tenantId || anterior.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          const dados = sessaoJuradoSchema.parse(JSON.parse(anterior.result_json));
          if (!validarSessaoJurado(dados, emissor.token, dados.conteudo.hub_device_id)) return { status: 409, erro: "A sessão de pré-voo expirou ou não pode mais ser validada; solicite outra." } as const;
          return { status: 200, dados } as const;
        }
        const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, params.data.id), eq(rodeios.tenant_id, sessao.tenantId)));
        const [cancha] = await tx.select().from(canchas).where(and(eq(canchas.id, pedido.data.cancha_id), eq(canchas.rodeio_id, params.data.id), eq(canchas.tenant_id, sessao.tenantId), eq(canchas.ativa, 1)));
        if (!rodeio || !cancha) return { status: 404, erro: "Cancha não encontrada neste rodeio." } as const;
        if (!["RASCUNHO", "INSCRICOES_ABERTAS"].includes(rodeio.status)) return { status: 409, erro: "O rodeio não está em preparação." } as const;
        const [checklist] = await tx.select().from(preflight_checklists).where(and(eq(preflight_checklists.rodeio_id, rodeio.id), eq(preflight_checklists.tenant_id, sessao.tenantId)));
        if (!checklist || checklist.aprovado === 1 || checklist.check_banco_wal_ok !== 1 || checklist.check_ensaio_5_armadas_ok !== 1) return { status: 409, erro: "Execute as provas técnicas antes de conectar o jurado." } as const;
        const detalhesSchema = z.object({ provas_tecnicas: z.object({ hub_device_id: uuidV7Schema, client_mutation_id: uuidV7Schema, assinatura: z.string().regex(/^[0-9a-f]{64}$/) }) });
        let detalhes: z.infer<typeof detalhesSchema>;
        try { detalhes = detalhesSchema.parse(JSON.parse(checklist.detalhes_diagnostico_json)); }
        catch { return { status: 409, erro: "A evidência técnica precisa de conferência." } as const; }
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, detalhes.provas_tecnicas.client_mutation_id));
        let evidencia: z.infer<typeof evidenciaSchema>;
        try { if (!recibo || recibo.tenant_id !== sessao.tenantId) throw new Error("Recibo ausente."); evidencia = z.object({ evidencia: evidenciaSchema }).parse(JSON.parse(recibo.result_json)).evidencia; }
        catch { return { status: 409, erro: "A evidência técnica precisa de conferência." } as const; }
        if (!recibo || recibo.request_hash !== hashEvidencia(evidencia) || evidencia.assinatura !== detalhes.provas_tecnicas.assinatura
          || evidencia.conteudo.client_mutation_id !== detalhes.provas_tecnicas.client_mutation_id || evidencia.conteudo.rodeio_id !== rodeio.id
          || evidencia.conteudo.device_id !== detalhes.provas_tecnicas.hub_device_id || !verificarEvidencia(evidencia.conteudo, evidencia.assinatura, emissor.token)) return { status: 409, erro: "A evidência técnica precisa de conferência." } as const;
        const inicio = Date.now();
        const conteudo = conteudoSchema.parse({ versao: 1, client_mutation_id: pedido.data.client_mutation_id, tenant_id: sessao.tenantId, rodeio_id: rodeio.id,
          cancha_id: cancha.id, usuario_id: sessao.actorId, papel: sessao.papel, hub_device_id: detalhes.provas_tecnicas.hub_device_id,
          emitida_em: new Date(inicio).toISOString(), expira_em: new Date(inicio + 5 * 60_000).toISOString() });
        const dados = { conteudo, assinatura: assinar(conteudo, emissor.token) };
        await tx.insert(mutation_receipts).values({ client_mutation_id: pedido.data.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: conteudo.emitida_em });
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
