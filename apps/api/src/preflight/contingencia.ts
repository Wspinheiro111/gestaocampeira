import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { unzipSync } from "fflate";
import { v7 } from "uuid";
import { z } from "zod";
import { utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, mutation_receipts, openDatabase, preflight_checklists } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { repetirTransacao } from "../db/transacao.js";
import { validarAutorizacaoColeta } from "./autorizacao-coleta.js";
import { conferirAtor, conferirProvaTecnica, ErroPreVoo, lerEmPreparacao } from "./conferencia.js";
import { executarEnsaio } from "./ensaio.js";
import type { CredenciaisHub } from "../sync/credenciais.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const PAPEIS = ["PATRAO", "DIRETOR_CAMPEIRO", "SECRETARIA"] as const;
const resumoSchema = z.string().regex(/^[0-9a-f]{64}$/);
const conteudoSchema = z.strictObject({ versao: z.literal(1), client_mutation_id: uuidV7Schema, tenant_id: uuidV7Schema, rodeio_id: uuidV7Schema, device_id: uuidV7Schema,
  codigo_hash: resumoSchema, pdf_sha256: resumoSchema, csv_sha256: resumoSchema, gerado_em: utcTimestampSchema });
export const provaContingenciaSchema = z.strictObject({ conteudo: conteudoSchema, assinatura: resumoSchema });
type Conteudo = z.infer<typeof conteudoSchema>;
const pedidoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, prova: provaContingenciaSchema, codigo_arquivo: z.string().trim().toUpperCase().regex(/^CG-[0-9A-F]{16}$/) });
const retornoSchema = z.strictObject({ rodeio_id: uuidV7Schema, contingencia_confirmada: z.literal(true), aprova_preflight: z.literal(false) });
const resumir = (dados: string | Uint8Array) => createHash("sha256").update(dados).digest("hex");
const assinar = (c: Conteudo, token: string) => createHmac("sha256", token).update(JSON.stringify(["gestao-campeira-preflight-contingencia-v1", c.versao, c.client_mutation_id, c.tenant_id, c.rodeio_id, c.device_id, c.codigo_hash, c.pdf_sha256, c.csv_sha256, c.gerado_em])).digest("hex");
export function verificarProvaContingencia(prova: z.infer<typeof provaContingenciaSchema>, token: string): boolean {
  return timingSafeEqual(Buffer.from(assinar(prova.conteudo, token), "hex"), Buffer.from(prova.assinatura, "hex"));
}

/** Gera os mesmos PDF e CSV do botão de pânico, com as cinco armadas do ensaio e um código que só aparece dentro dos arquivos. */
export function registrarTesteContingencia(api: FastifyInstance, diretorio: string, token?: string, deviceId?: string): void {
  api.post("/api/v1/preflight/contingencia/operador", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!token || !deviceId) return reply.code(503).send({ erro: "Hub não configurado." });
    const autorizacao = validarAutorizacaoColeta(request.body, token, deviceId);
    if (!autorizacao) return reply.code(403).send({ erro: "Autorização inválida ou expirada." });
    // O código sai do identificador da prova: quem perdeu a resposta e repete o pedido recebe arquivos com o mesmo código.
    const codigo = `CG-${createHmac("sha256", token).update(JSON.stringify(["gestao-campeira-preflight-contingencia-codigo-v1", autorizacao.coleta_id, autorizacao.rodeio_id, deviceId])).digest("hex").slice(0, 16).toUpperCase()}`;
    let pdf: Uint8Array | undefined, csv: Uint8Array | undefined;
    try {
      const arquivos = unzipSync(await executarEnsaio(diretorio, `Teste de contingência ${codigo}`));
      pdf = arquivos["contingencia.pdf"]; csv = arquivos["contingencia.csv"];
      if (!pdf || !csv) throw new Error("Arquivos de contingência do ensaio ausentes.");
    } catch {
      request.log.error({ id: request.id }, "Teste de contingência não concluído");
      return reply.code(503).send({ erro: "Não foi possível gerar os arquivos de contingência." });
    }
    const conteudo = conteudoSchema.parse({ versao: 1, client_mutation_id: autorizacao.coleta_id, tenant_id: autorizacao.tenant_id, rodeio_id: autorizacao.rodeio_id, device_id: deviceId,
      codigo_hash: resumir(codigo), pdf_sha256: resumir(pdf), csv_sha256: resumir(csv), gerado_em: new Date().toISOString() });
    return reply.header("cache-control", "no-store").send({ prova: { conteudo, assinatura: assinar(conteudo, token) },
      pdf_base64: Buffer.from(pdf).toString("base64"), csv_base64: Buffer.from(csv).toString("base64"), aprova_preflight: false });
  });
}

export function registrarConfirmacaoContingencia(api: FastifyInstance, banco: Banco, credenciais: CredenciaisHub): void {
  api.post("/api/v1/rodeios/:id/preflight/confirmar-contingencia", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params), pedido = pedidoSchema.safeParse(request.body);
    if (!params.success || !pedido.success) return reply.code(422).send({ erro: "Confira o código do arquivo e a solicitação." });
    const sessao = await exigirSessao(banco, request, [...PAPEIS], params.data.id);
    const emissor = await credenciais.doComputador(sessao.tenantId, pedido.data.prova.conteudo.device_id);
    if (!emissor) return reply.code(503).send({ erro: "Credencial de serviço do Hub não configurada." });
    const { prova, client_mutation_id, codigo_arquivo } = pedido.data, c = prova.conteudo, codigoHash = resumir(codigo_arquivo);
    const hash = resumir(JSON.stringify(["confirmar-contingencia-v1", params.data.id, sessao.actorId, prova, codigoHash]));
    try {
      const dados = await repetirTransacao(() => banco.transaction(async (tx) => {
        await conferirAtor(tx, sessao, PAPEIS);
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) throw new ErroPreVoo(409, "Identificador da solicitação já utilizado.");
          return retornoSchema.parse(JSON.parse(recibo.result_json));
        }
        if (client_mutation_id === c.client_mutation_id || c.rodeio_id !== params.data.id || c.tenant_id !== sessao.tenantId || !verificarProvaContingencia(prova, emissor.token)) throw new ErroPreVoo(403, "Prova de contingência inválida para este rodeio.");
        if (!timingSafeEqual(Buffer.from(codigoHash, "hex"), Buffer.from(c.codigo_hash, "hex"))) throw new ErroPreVoo(409, "O código não corresponde aos arquivos gerados pelo Hub.");
        const instante = Date.now(), idade = instante - Date.parse(c.gerado_em);
        if (idade < -60_000 || idade > 48 * 60 * 60_000) throw new ErroPreVoo(409, "Os arquivos de teste venceram ou possuem horário inválido.");
        const { rodeio, checklist: atual } = await lerEmPreparacao(tx, sessao.tenantId, params.data.id);
        const { checklist, detalhes, evidencia } = await conferirProvaTecnica(tx, sessao.tenantId, rodeio.id, atual, emissor.token);
        if (evidencia.device_id !== c.device_id) throw new ErroPreVoo(409, "Os arquivos não vieram do Hub das provas técnicas.");
        const [usada] = await tx.select({ id: mutation_receipts.client_mutation_id }).from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, c.client_mutation_id));
        if (usada) throw new ErroPreVoo(409, "Estes arquivos já foram confirmados.");
        const agora = new Date(instante).toISOString();
        await tx.update(preflight_checklists).set({ check_contingencia_pdf_ok: 1, executado_por: sessao.actorId, executado_em: agora,
          detalhes_diagnostico_json: JSON.stringify({ ...detalhes, prova_contingencia: { prova, confirmada_por: sessao.actorId, confirmada_em: agora, client_mutation_id } }) })
          .where(and(eq(preflight_checklists.id, checklist.id), eq(preflight_checklists.tenant_id, sessao.tenantId)));
        await tx.insert(audit_logs).values({ id: v7(), tenant_id: sessao.tenantId, rodeio_id: rodeio.id, entidade_alvo: "preflight_checklists", registro_id: checklist.id,
          acao: "CONFIRMAR_CONTINGENCIA_PREFLIGHT", usuario_id: sessao.actorId, pin_verificado: 0, motivo: "Código lido no arquivo de contingência baixado.",
          valor_novo_json: JSON.stringify({ client_mutation_id, codigo_hash: c.codigo_hash, pdf_sha256: c.pdf_sha256, csv_sha256: c.csv_sha256, gerado_em: c.gerado_em }), device_id: c.device_id, created_at: agora });
        const resposta = { rodeio_id: rodeio.id, contingencia_confirmada: true as const, aprova_preflight: false as const };
        await tx.insert(mutation_receipts).values([
          { client_mutation_id: c.client_mutation_id, tenant_id: sessao.tenantId, request_hash: resumir(JSON.stringify(["prova-contingencia-v1", prova])), result_json: JSON.stringify({ tipo: "PROVA_CONTINGENCIA", prova }), created_at: agora },
          { client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(resposta), created_at: agora },
        ]);
        return resposta;
      }));
      return reply.header("cache-control", "no-store").send(dados);
    } catch (erro) {
      if (erro instanceof ErroPreVoo) return reply.code(erro.status).send({ erro: erro.message });
      throw erro;
    }
  });
}
