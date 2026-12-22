import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { mutation_receipts, openDatabase, preflight_impressoes } from "@gestao-campeira/db";
import { imprimirPreVoo } from "@gestao-campeira/thermal";
import type { PerfilBobina } from "@gestao-campeira/thermal";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import type { EnviarImpressora } from "../impressoes/rotas.js";
import { conferirToken } from "../sync/snapshot.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const nome = z.string().trim().min(1).max(100).refine((texto) => !/[\u0000-\u001f\u007f-\u009f]/u.test(texto));
const pedidoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, rodeio_id: uuidV7Schema, entidade: nome, evento: nome });
const conteudoSchema = z.strictObject({ versao: z.literal(1), client_mutation_id: uuidV7Schema, rodeio_id: uuidV7Schema,
  device_id: uuidV7Schema, pedido_hash: z.string().regex(/^[0-9a-f]{64}$/), referencia_hash: z.string().regex(/^[0-9a-f]{64}$/), enviado_em: utcTimestampSchema });
export const provaImpressoraSchema = z.strictObject({ conteudo: conteudoSchema, assinatura: z.string().regex(/^[0-9a-f]{64}$/) });
type Conteudo = z.infer<typeof conteudoSchema>;
const serializar = (c: Conteudo) => JSON.stringify(["gestao-campeira-preflight-impressora-v1", c.versao, c.client_mutation_id, c.rodeio_id, c.device_id, c.pedido_hash, c.referencia_hash, c.enviado_em]);
const assinar = (c: Conteudo, token: string) => createHmac("sha256", token).update(serializar(c)).digest("hex");
export function verificarProvaImpressora(prova: z.infer<typeof provaImpressoraSchema>, token: string): boolean {
  return timingSafeEqual(Buffer.from(assinar(prova.conteudo, token), "hex"), Buffer.from(prova.assinatura, "hex"));
}

// O recibo é gravado ANTES do efeito físico. EM_ENVIO após queda é resultado incerto, nunca reenvio automático.
export function registrarTesteImpressora(api: FastifyInstance, banco: Banco, perfil: PerfilBobina, portalUrl: string | undefined, enviar?: EnviarImpressora, token?: string, deviceId?: string): void {
  api.post("/api/v1/preflight/impressora/enviar", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!token || !deviceId) return reply.code(503).send({ erro: "Identidade ou credencial do Hub não configurada." });
    if (!conferirToken(request.headers.authorization, token)) return reply.code(401).send({ erro: "Credencial de serviço inválida." });
    const pedido = pedidoSchema.safeParse(request.body);
    if (!pedido.success) return reply.code(422).send({ erro: "Confira os dados do ticket de teste." });
    const hash = createHash("sha256").update(JSON.stringify(["preflight-impressora-v1", deviceId, pedido.data])).digest("hex");
    const agora = new Date().toISOString();
    const referencia = `PV-${randomBytes(8).toString("hex").toUpperCase()}`;
    try {
      const reserva = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [anterior] = await tx.select().from(preflight_impressoes).where(eq(preflight_impressoes.client_mutation_id, pedido.data.client_mutation_id));
        if (anterior) {
          if (anterior.request_hash !== hash || anterior.device_id !== deviceId || anterior.rodeio_id !== pedido.data.rodeio_id) return { conflito: true } as const;
          return { conflito: false, registro: anterior, novo: false } as const;
        }
        const [outro] = await tx.select({ id: mutation_receipts.client_mutation_id }).from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, pedido.data.client_mutation_id));
        if (outro) return { conflito: true } as const;
        if (!enviar) return { conflito: false, indisponivel: "Impressora não configurada neste Hub." } as const;
        // O ticket de teste não leva QR Code, mas o comprovante da inscrição leva. Sem o endereço, a secretaria só descobriria com a fila na frente.
        if (!portalUrl) return { conflito: false, indisponivel: "O Hub está sem o endereço público do portal, que vai no comprovante da inscrição. Configure PUBLIC_PORTAL_URL e repita o teste." } as const;
        const [registro] = await tx.insert(preflight_impressoes).values({ client_mutation_id: pedido.data.client_mutation_id, rodeio_id: pedido.data.rodeio_id,
          device_id: deviceId, request_hash: hash, referencia, status: "EM_ENVIO", criado_em: agora, atualizado_em: agora }).returning();
        if (!registro) throw new Error("Não foi possível reservar o ticket.");
        return { conflito: false, registro, novo: true } as const;
      }));
      if (reserva.conflito) return reply.code(409).send({ erro: "Identificador da solicitação já utilizado." });
      if ("indisponivel" in reserva) return reply.code(503).send({ erro: reserva.indisponivel });
      let registro = reserva.registro;
      if (reserva.novo) {
        let estado: "ENVIADO" | "PREVIA" | "INCERTO";
        try {
          if (!enviar) throw new Error("Impressora não configurada.");
          const bytes = imprimirPreVoo(perfil, { entidade: pedido.data.entidade, evento: pedido.data.evento, referencia: registro.referencia, solicitadoEm: registro.criado_em });
          const resultado = await enviar(bytes);
          estado = resultado.estado === "ENVIADO" ? "ENVIADO" : "PREVIA";
        } catch { estado = "INCERTO"; }
        const [atualizado] = await repetirTransacao(() => banco.update(preflight_impressoes).set({ status: estado, atualizado_em: new Date().toISOString() })
          .where(and(eq(preflight_impressoes.client_mutation_id, registro.client_mutation_id), eq(preflight_impressoes.status, "EM_ENVIO"))).returning());
        if (!atualizado) throw new Error("Recibo de impressão não atualizado.");
        registro = atualizado;
      }
      const conteudo = registro.status === "ENVIADO" ? conteudoSchema.parse({ versao: 1, client_mutation_id: registro.client_mutation_id,
        rodeio_id: registro.rodeio_id, device_id: registro.device_id, pedido_hash: registro.request_hash,
        referencia_hash: createHash("sha256").update(registro.referencia).digest("hex"), enviado_em: registro.atualizado_em }) : null;
      const prova = conteudo ? { conteudo, assinatura: assinar(conteudo, token) } : null;
      return reply.header("cache-control", "no-store").send({ client_mutation_id: registro.client_mutation_id, rodeio_id: registro.rodeio_id,
        hub_device_id: registro.device_id, estado: registro.status, prova,
        comprovada_fisicamente: false, aprova_preflight: false });
    } catch (erro) {
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; repita a mesma solicitação." });
      request.log.error({ id: request.id }, "Não foi possível confirmar o recibo do ticket");
      return reply.code(503).send({ erro: "Não foi possível confirmar o envio; repita a mesma solicitação." });
    }
  });
}
