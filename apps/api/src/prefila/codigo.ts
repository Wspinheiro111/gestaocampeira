import { randomInt } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { v7 } from "uuid";
import { pre_inscricoes_fila } from "@gestao-campeira/db";
import { ErroInscricao } from "../inscricoes/equipe.js";
import type { Transacao } from "../inscricoes/equipe.js";
import { anotarEntrada } from "../sync/entradas.js";

const alfabeto = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const VALIDADE_MS = 12 * 3_600_000;
const novoCodigo = () => Array.from({ length: 4 }, () => alfabeto.charAt(randomInt(alfabeto.length))).join("");
type Reserva = Pick<typeof pre_inscricoes_fila.$inferInsert, "tenant_id" | "rodeio_id" | "modalidade_id" | "categoria_id" | "inscricao_origem_id" | "termo_aceite_versao" | "termo_aceite_ip"> & { membros: readonly unknown[] };

/** Reserva o código curto e avisa o Hub na mesma transação: com o rodeio em andamento, o balcão só conhece o código por esse aviso. */
export async function reservarCodigo(tx: Transacao, { membros, ...reserva }: Reserva, agora: Date): Promise<{ codigo_curto: string; expira_em: string }> {
  const { tenant_id, rodeio_id } = reserva, created_at = agora.toISOString();
  for (let tentativa = 0; tentativa < 12; tentativa++) {
    const codigo_curto = novoCodigo();
    const [existente] = await tx.select({ id: pre_inscricoes_fila.id }).from(pre_inscricoes_fila)
      .where(and(eq(pre_inscricoes_fila.tenant_id, tenant_id), eq(pre_inscricoes_fila.rodeio_id, rodeio_id), eq(pre_inscricoes_fila.codigo_curto, codigo_curto)));
    if (existente) continue;
    const id = v7(), expira_em = new Date(agora.getTime() + VALIDADE_MS).toISOString();
    await tx.insert(pre_inscricoes_fila).values({ id, ...reserva, codigo_curto, payload_membros_json: JSON.stringify(membros), expira_em, created_at, termo_aceite_em: created_at });
    await anotarEntrada(tx, { tenant_id, rodeio_id, tipo: "PRE_FILA", registro_id: id, criado_em: created_at });
    return { codigo_curto, expira_em };
  }
  throw new ErroInscricao(503, "Não foi possível reservar um código. Tente novamente.");
}
