import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, mutation_receipts, openDatabase, preflight_checklists, rodeios } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { repetirTransacao } from "../db/transacao.js";
import { conferirAtor, conferirProvaTecnica, ErroPreVoo, ITENS_PREVOO, lerEmPreparacao } from "./conferencia.js";
import type { Checklist, Transacao } from "./conferencia.js";
import { provaContingenciaSchema, verificarProvaContingencia } from "./contingencia.js";
import { provaImpressoraSchema, verificarProvaImpressora } from "./impressora.js";
import { provaTabletSchema, verificarProvaTablet } from "./tablet.js";
import type { CredenciaisHub } from "../sync/credenciais.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
// Liberar o rodeio é decisão da direção; a secretaria pode executar e registrar os testes.
const PAPEIS = ["PATRAO", "DIRETOR_CAMPEIRO"] as const;
// O pré-voo é de D-2: testes feitos na quinta ainda valem na abertura de sábado.
const VALIDADE_MS = 72 * 60 * 60_000;
const paramsSchema = z.strictObject({ id: uuidV7Schema });
const liberarSchema = z.strictObject({ client_mutation_id: uuidV7Schema });
const reabrirSchema = z.strictObject({ client_mutation_id: uuidV7Schema, motivo: z.string().trim().min(10).max(1000) });
const liberadoSchema = z.strictObject({ rodeio_id: uuidV7Schema, aprovado: z.literal(true), aprovado_em: utcTimestampSchema, hub_device_id: uuidV7Schema });
const reabertoSchema = z.strictObject({ rodeio_id: uuidV7Schema, aprovado: z.literal(false) });
const provasSchema = z.object({
  prova_impressora: z.object({ prova: provaImpressoraSchema }), prova_tablet: z.object({ prova: provaTabletSchema }), prova_contingencia: z.object({ prova: provaContingenciaSchema }),
});
const campos = Object.keys(ITENS_PREVOO).filter((campo): campo is keyof typeof ITENS_PREVOO => campo in ITENS_PREVOO);
const resumir = (partes: unknown[]) => createHash("sha256").update(JSON.stringify(partes)).digest("hex");

async function reciboAnterior(tx: Transacao, id: string, tenantId: string, hash: string): Promise<unknown> {
  const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, id));
  if (!recibo) return null;
  if (recibo.tenant_id !== tenantId || recibo.request_hash !== hash) throw new ErroPreVoo(409, "Identificador da solicitação já utilizado.");
  return JSON.parse(recibo.result_json);
}

/** Cada item precisa da prova assinada pelo mesmo Hub e ainda dentro da validade; a marca no checklist, sozinha, não libera. */
function conferirProvas(checklist: Checklist, detalhes: Record<string, unknown>, tecnica: { client_mutation_id: string; device_id: string; concluido_em: string }, rodeioId: string, segredo: string, agora: number) {
  const pendentes = campos.filter((campo) => checklist[campo] !== 1);
  if (pendentes.length) throw new ErroPreVoo(409, `Faltam itens do pré-voo: ${pendentes.map((campo) => ITENS_PREVOO[campo]).join(", ")}.`);
  const provas = provasSchema.safeParse(detalhes);
  if (!provas.success) throw new ErroPreVoo(409, "As provas do pré-voo precisam de conferência. Reabra o pré-voo e repita os testes.");
  const impressora = provas.data.prova_impressora.prova, tablet = provas.data.prova_tablet.prova, contingencia = provas.data.prova_contingencia.prova;
  if (!verificarProvaImpressora(impressora, segredo) || !verificarProvaTablet(tablet, segredo) || !verificarProvaContingencia(contingencia, segredo) || !Object.values(tablet.conteudo.ambiente).every(Boolean)
    || [impressora, tablet, contingencia].some(({ conteudo }) => conteudo.rodeio_id !== rodeioId || conteudo.device_id !== tecnica.device_id))
    throw new ErroPreVoo(409, "As provas do pré-voo precisam de conferência. Reabra o pré-voo e repita os testes.");
  const horarios = [["banco e ensaio", tecnica.concluido_em], ["impressora térmica", impressora.conteudo.enviado_em], ["tablet do jurado", tablet.conteudo.ping_em], ["contingência PDF e CSV", contingencia.conteudo.gerado_em]] as const;
  const vencidas = horarios.filter(([, instante]) => agora - Date.parse(instante) > VALIDADE_MS).map(([nome]) => nome);
  if (vencidas.length) throw new ErroPreVoo(409, `Testes com mais de 72 horas precisam ser repetidos: ${vencidas.join(", ")}.`);
  return { tecnica: tecnica.client_mutation_id, impressora: impressora.conteudo.client_mutation_id, tablet: tablet.conteudo.client_mutation_id, contingencia: contingencia.conteudo.client_mutation_id };
}

export function registrarLiberacao(api: FastifyInstance, banco: Banco, credenciais: CredenciaisHub): void {
  const limite = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } };
  api.post("/api/v1/rodeios/:id/preflight", limite, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params), pedido = liberarSchema.safeParse(request.body);
    if (!params.success || !pedido.success) return reply.code(422).send({ erro: "Confira os dados da liberação." });
    const sessao = await exigirSessao(banco, request, PAPEIS, params.data.id);
    const emissor = await credenciais.doPreVoo(sessao.tenantId, params.data.id);
    if (!emissor) return reply.code(503).send({ erro: "Credencial de serviço do Hub não configurada." });
    const { client_mutation_id } = pedido.data, hash = resumir(["liberar-preflight-v1", params.data.id, sessao.actorId]);
    try {
      const dados = await repetirTransacao(() => banco.transaction(async (tx) => {
        await conferirAtor(tx, sessao, PAPEIS);
        const anterior = await reciboAnterior(tx, client_mutation_id, sessao.tenantId, hash);
        if (anterior) return liberadoSchema.parse(anterior);
        const { rodeio, checklist: atual } = await lerEmPreparacao(tx, sessao.tenantId, params.data.id);
        const { checklist, detalhes, evidencia } = await conferirProvaTecnica(tx, sessao.tenantId, rodeio.id, atual, emissor.token);
        const instante = Date.now(), agora = new Date(instante).toISOString();
        const provas = conferirProvas(checklist, detalhes, evidencia, rodeio.id, emissor.token, instante);
        await tx.update(preflight_checklists).set({ aprovado: 1, executado_por: sessao.actorId, executado_em: agora })
          .where(and(eq(preflight_checklists.id, checklist.id), eq(preflight_checklists.tenant_id, sessao.tenantId)));
        await tx.update(rodeios).set({ preflight_aprovado_em: agora, preflight_aprovado_por: sessao.actorId, updated_at: agora })
          .where(and(eq(rodeios.id, rodeio.id), eq(rodeios.tenant_id, sessao.tenantId)));
        await tx.insert(audit_logs).values({ id: v7(), tenant_id: sessao.tenantId, rodeio_id: rodeio.id, entidade_alvo: "preflight_checklists", registro_id: checklist.id,
          acao: "LIBERAR_PREFLIGHT", usuario_id: sessao.actorId, pin_verificado: 0, motivo: "Liberação do pré-voo com os seis itens conferidos.",
          valor_anterior_json: JSON.stringify({ aprovado: 0 }), valor_novo_json: JSON.stringify({ aprovado: 1, client_mutation_id, provas }), device_id: evidencia.device_id, created_at: agora });
        const resposta = { rodeio_id: rodeio.id, aprovado: true as const, aprovado_em: agora, hub_device_id: evidencia.device_id };
        await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(resposta), created_at: agora });
        return resposta;
      }));
      return reply.header("cache-control", "no-store").send(dados);
    } catch (erro) {
      if (erro instanceof ErroPreVoo) return reply.code(erro.status).send({ erro: erro.message });
      throw erro;
    }
  });

  // Trocar o Hub, a impressora ou um aparelho depois dos testes invalida o que foi conferido. Reabrir zera os seis itens e guarda o estado anterior na auditoria.
  api.post("/api/v1/rodeios/:id/preflight/reabrir", limite, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params), pedido = reabrirSchema.safeParse(request.body);
    if (!params.success || !pedido.success) return reply.code(422).send({ erro: "Informe o motivo da reabertura, com pelo menos dez caracteres." });
    const sessao = await exigirSessao(banco, request, PAPEIS, params.data.id);
    const { client_mutation_id, motivo } = pedido.data, hash = resumir(["reabrir-preflight-v1", params.data.id, sessao.actorId, motivo]);
    try {
      const dados = await repetirTransacao(() => banco.transaction(async (tx) => {
        await conferirAtor(tx, sessao, PAPEIS);
        const anterior = await reciboAnterior(tx, client_mutation_id, sessao.tenantId, hash);
        if (anterior) return reabertoSchema.parse(anterior);
        const { rodeio, checklist } = await lerEmPreparacao(tx, sessao.tenantId, params.data.id);
        if (!checklist) throw new ErroPreVoo(409, "Ainda não há testes registrados neste pré-voo.");
        const agora = new Date().toISOString();
        await tx.update(preflight_checklists).set({ check_banco_wal_ok: 0, check_https_lan_ok: 0, check_impressora_ok: 0, check_tablet_jurado_ok: 0, check_ensaio_5_armadas_ok: 0, check_contingencia_pdf_ok: 0,
          aprovado: 0, detalhes_diagnostico_json: "{}", executado_por: sessao.actorId, executado_em: agora }).where(and(eq(preflight_checklists.id, checklist.id), eq(preflight_checklists.tenant_id, sessao.tenantId)));
        await tx.update(rodeios).set({ preflight_aprovado_em: null, preflight_aprovado_por: null, updated_at: agora }).where(and(eq(rodeios.id, rodeio.id), eq(rodeios.tenant_id, sessao.tenantId)));
        await tx.insert(audit_logs).values({ id: v7(), tenant_id: sessao.tenantId, rodeio_id: rodeio.id, entidade_alvo: "preflight_checklists", registro_id: checklist.id,
          acao: "REABRIR_PREFLIGHT", usuario_id: sessao.actorId, pin_verificado: 0, motivo,
          valor_anterior_json: JSON.stringify({ checklist, preflight_aprovado_em: rodeio.preflight_aprovado_em, preflight_aprovado_por: rodeio.preflight_aprovado_por }),
          valor_novo_json: JSON.stringify({ aprovado: 0, client_mutation_id }), device_id: null, created_at: agora });
        const resposta = { rodeio_id: rodeio.id, aprovado: false as const };
        await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(resposta), created_at: agora });
        return resposta;
      }));
      return reply.header("cache-control", "no-store").send(dados);
    } catch (erro) {
      if (erro instanceof ErroPreVoo) return reply.code(erro.status).send({ erro: erro.message });
      throw erro;
    }
  });
}
