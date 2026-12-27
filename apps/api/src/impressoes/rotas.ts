import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { documentoImpressoSchema, impressaoSchema, imprimirSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { impressoes, mutation_receipts, openDatabase, preflight_impressoes } from "@gestao-campeira/db";
import { renderizarDocumento } from "@gestao-campeira/thermal";
import type { LinhaImpressa, PerfilBobina } from "@gestao-campeira/thermal";
import { exigirSessao } from "../auth/sessao.js";
import { lerTurno } from "../caixa/turno.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { PAPEIS_CAIXA, PAPEIS_CONSULTA } from "../financeiro/premios.js";
import { documentoDaInscricao, documentoDaPremiacao, documentoDoTurno } from "./documentos.js";
import { gerarFolhaA4 } from "./folha.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Leitor = Pick<Banco, "select">;
type Sessao = Awaited<ReturnType<typeof exigirSessao>>;
type Documento = z.infer<typeof documentoImpressoSchema>;
/** Ponte da SPEC (ADR-03): quem fala com a impressora é o Hub, nunca o navegador. */
export type EnviarImpressora = (dados: Uint8Array) => Promise<{ estado: "ENVIADO" | "PRE_VISUALIZACAO" }>;
const rodeioSchema = z.strictObject({ id: uuidV7Schema });
const apresentar = (linha: typeof impressoes.$inferSelect) => impressaoSchema.parse({ client_mutation_id: linha.client_mutation_id, tipo: linha.tipo, registro_id: linha.registro_id, estado: linha.status, criado_em: linha.criado_em, atualizado_em: linha.atualizado_em });

/** O efeito físico não se desfaz nem se confirma sozinho: cada pedido vai à impressora no máximo uma vez, e a segunda via é outro pedido. */
export async function registrarImpressoes(api: FastifyInstance, banco: Banco, portalUrl: string | undefined, perfil: PerfilBobina, enviar?: EnviarImpressora): Promise<void> {
  // Só este processo imprime. O que ficou no meio quando ele caiu pode ou não ter saído, e só quem olha o papel sabe.
  await repetirTransacao(() => banco.update(impressoes).set({ status: "INCERTO", atualizado_em: new Date().toISOString() }).where(eq(impressoes.status, "EM_ENVIO")));

  const autorizar = (request: FastifyRequest, rodeioId: string, tipo: Documento["tipo"]) => exigirSessao(banco, request, tipo === "PREMIACAO" ? PAPEIS_CONSULTA : PAPEIS_CAIXA, rodeioId);
  async function montar(leitor: Leitor, sessao: Sessao, rodeio_id: string, { tipo, registro_id }: Documento): Promise<LinhaImpressa[]> {
    if (tipo === "TURNO_CAIXA") return documentoDoTurno(await lerTurno(leitor, sessao, rodeio_id, registro_id));
    const escopo = { tenant_id: sessao.tenantId, rodeio_id };
    return tipo === "INSCRICAO" ? documentoDaInscricao(leitor, escopo, registro_id, portalUrl) : (await documentoDaPremiacao(leitor, escopo, registro_id)).linhas;
  }

  api.post("/api/v1/rodeios/:id/impressoes", async (request, reply) => {
    const params = rodeioSchema.safeParse(request.params);
    const corpo = imprimirSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira o documento a imprimir." });
    const { client_mutation_id, device_id, ...documento } = corpo.data;
    const rodeio_id = params.data.id;
    const sessao = await autorizar(request, rodeio_id, documento.tipo);
    const hash = createHash("sha256").update(JSON.stringify(["impressao", rodeio_id, sessao.actorId, device_id, documento.tipo, documento.registro_id])).digest("hex");
    reply.header("cache-control", "no-store");
    try {
      const reserva = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [anterior] = await tx.select().from(impressoes).where(eq(impressoes.client_mutation_id, client_mutation_id));
        if (anterior) return anterior.tenant_id === sessao.tenantId && anterior.request_hash === hash ? { linha: anterior, bytes: null } : null;
        const [recibo] = await tx.select({ id: mutation_receipts.client_mutation_id }).from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
        const [ticket] = await tx.select({ id: preflight_impressoes.client_mutation_id }).from(preflight_impressoes).where(eq(preflight_impressoes.client_mutation_id, client_mutation_id));
        if (recibo || ticket) return null;
        const bytes = renderizarDocumento(perfil, await montar(tx, sessao, rodeio_id, documento));
        const agora = new Date().toISOString();
        const [linha] = await tx.insert(impressoes).values({ client_mutation_id, tenant_id: sessao.tenantId, rodeio_id, usuario_id: sessao.actorId, device_id, ...documento, request_hash: hash, criado_em: agora, atualizado_em: agora }).returning();
        if (!linha) throw new Error("Impressão não registrada.");
        return { linha, bytes };
      }));
      if (!reserva) return reply.code(409).send({ erro: "Identificador da solicitação já utilizado." });
      if (!reserva.bytes) return reply.send(apresentar(reserva.linha));
      let status: "ENVIADO" | "PREVIA" | "INCERTO" = "PREVIA";
      if (enviar) {
        try { status = (await enviar(reserva.bytes)).estado === "ENVIADO" ? "ENVIADO" : "PREVIA"; }
        catch { status = "INCERTO"; }
      }
      const [final] = await repetirTransacao(() => banco.update(impressoes).set({ status, atualizado_em: new Date().toISOString() })
        .where(and(eq(impressoes.client_mutation_id, client_mutation_id), eq(impressoes.status, "EM_ENVIO"))).returning());
      if (!final) throw new Error("Resultado da impressão não registrado.");
      return reply.send(apresentar(final));
    } catch (erro) {
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; repita a mesma solicitação." });
      throw erro;
    }
  });

  // Sem impressora térmica, ou com ela parada: o mesmo papel em A4.
  api.get("/api/v1/rodeios/:id/impressoes/pdf", async (request, reply) => {
    const params = rodeioSchema.safeParse(request.params);
    const query = documentoImpressoSchema.safeParse(request.query);
    if (!params.success || !query.success) return reply.code(422).send({ erro: "Confira o documento pedido." });
    const sessao = await autorizar(request, params.data.id, query.data.tipo);
    const pdf = await gerarFolhaA4(await banco.transaction((tx) => montar(tx, sessao, params.data.id, query.data)));
    return reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff").header("content-disposition", 'attachment; filename="comprovante.pdf"').type("application/pdf").send(Buffer.from(pdf));
  });
}
