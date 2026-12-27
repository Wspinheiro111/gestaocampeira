import { and, eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { computadores_parque, preflight_checklists } from "@gestao-campeira/db";
import type { SegredosParque } from "../parque/segredos.js";
import type { Banco } from "../rodeios/mutacao.js";
import { conferirToken } from "./snapshot.js";

/** `deviceId` é nulo na credencial escrita à mão no ambiente da nuvem, que vale para a entidade inteira. */
export type CredencialHub = { tenantId: string; token: string; deviceId: string | null };
export type CredenciaisHub = ReturnType<typeof criarCredenciais>;

/** Recusa que depende do computador, e não do pedido. Quem responde é o tratador de erros da API. */
export class ErroDeComputador extends Error {
  constructor(readonly statusCode: 401 | 403 | 409, mensagem: string) { super(mensagem); }
}
const provasSchema = z.object({ provas_tecnicas: z.object({ hub_device_id: uuidV7Schema }) });
const lerProvas = (json: string) => { try { return provasSchema.safeParse(JSON.parse(json)).data?.provas_tecnicas.hub_device_id ?? null; } catch { return null; } };

/** Computador instalado com código tem senha só dele, e a nuvem para de aceitar quando a direção o retira. O configurado à mão usa a credencial da entidade. */
export function criarCredenciais(banco: Banco, doAmbiente: readonly { tenantId: string; token: string }[], segredos: SegredosParque | null) {
  const daEntidade = (tenantId: string): CredencialHub | null => { const credencial = doAmbiente.find((item) => item.tenantId === tenantId); return credencial ? { ...credencial, deviceId: null } : null; };

  /** Credencial com que este computador assina as provas dele. Nulo quando a nuvem não tem credencial nenhuma para a entidade. */
  async function doComputador(tenantId: string, deviceId: string): Promise<CredencialHub | null> {
    if (!segredos) return daEntidade(tenantId);
    const [computador] = await banco.select({ nome: computadores_parque.nome, retirado_em: computadores_parque.retirado_em }).from(computadores_parque).where(and(eq(computadores_parque.device_id, deviceId), eq(computadores_parque.tenant_id, tenantId)));
    if (computador?.retirado_em) throw new ErroDeComputador(409, `A direção retirou o computador ${computador.nome}. Use outro ou instale este de novo com um código novo.`);
    if (computador) return { tenantId, token: segredos.token(tenantId, deviceId), deviceId };
    const manual = daEntidade(tenantId);
    if (!manual) throw new ErroDeComputador(409, "Este computador não está instalado para este CTG. Gere um código no painel e instale por ele.");
    return manual;
  }

  return {
    configurada: doAmbiente.length > 0 || segredos !== null,
    async porToken(request: FastifyRequest): Promise<CredencialHub | null> {
      const { authorization } = request.headers, manual = doAmbiente.find((item) => conferirToken(authorization, item.token));
      if (manual) return { ...manual, deviceId: null };
      const deviceId = segredos?.declarado(authorization);
      if (!segredos || !deviceId) return null;
      const [computador] = await banco.select({ tenant_id: computadores_parque.tenant_id, retirado_em: computadores_parque.retirado_em }).from(computadores_parque).where(eq(computadores_parque.device_id, deviceId));
      if (!computador || !segredos.confere(authorization, computador.tenant_id, deviceId)) return null;
      if (computador.retirado_em) throw new ErroDeComputador(401, "Este computador foi retirado pela direção. Gere um código novo no painel e instale de novo.");
      const credencial = { tenantId: computador.tenant_id, token: segredos.token(computador.tenant_id, deviceId), deviceId };
      const informado = request.headers["x-hub-device-id"];
      if (informado !== undefined) mesmoComputador(credencial, String(informado));
      return credencial;
    },
    doComputador,
    /** Nas decisões do pré-voo que não trazem uma prova, o computador é o que fez as provas técnicas. */
    async doPreVoo(tenantId: string, rodeioId: string): Promise<CredencialHub | null> {
      const [checklist] = await banco.select({ detalhes: preflight_checklists.detalhes_diagnostico_json }).from(preflight_checklists).where(and(eq(preflight_checklists.rodeio_id, rodeioId), eq(preflight_checklists.tenant_id, tenantId)));
      const deviceId = checklist ? lerProvas(checklist.detalhes) : null;
      if (deviceId) return doComputador(tenantId, deviceId);
      const manual = daEntidade(tenantId);
      if (!manual && segredos) throw new ErroDeComputador(409, "Execute as provas técnicas no computador do parque primeiro.");
      return manual;
    },
  };
}

/** A senha é de um computador só: ela não reserva, não envia e não prova nada em nome de outro. */
export function mesmoComputador({ deviceId }: CredencialHub, informado: string): void {
  if (deviceId !== null && deviceId !== informado) throw new ErroDeComputador(403, "Esta credencial é de outro computador do parque.");
}
