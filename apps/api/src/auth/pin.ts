import { createHmac } from "node:crypto";
import { compare } from "bcryptjs";
import { and, eq } from "drizzle-orm";
import { openDatabase, usuarios } from "@gestao-campeira/db";
import type { exigirSessao } from "./sessao.js";
import { tentarPin } from "./tentativas.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Sessao = Awaited<ReturnType<typeof exigirSessao>>;

/** Impressão do PIN para compor o hash da solicitação; o PIN nunca é gravado nem entra em eventos. */
export function resumoDoPin(segredo: string, pin: string): string { return createHmac("sha256", segredo).update(pin).digest("hex"); }

/**
 * Confere o PIN de quem assina a decisão. Os erros contam por pessoa, somando todas as decisões e todos os aparelhos. O bcrypt é lento e roda fora da trava de escrita;
 * a função devolvida revalida, dentro da transação, que a conta, o perfil e o PIN continuam os mesmos.
 */
export async function conferirPin(banco: Banco, sessao: Sessao, pin: string, papeis: readonly string[]): Promise<(tx: Transacao) => Promise<boolean>> {
  const conta = and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1));
  const [antes] = await banco.select({ pin: usuarios.pin_cancha_hash, papel: usuarios.role }).from(usuarios).where(conta);
  const guardado = antes?.pin && papeis.includes(antes.papel) ? antes.pin : null;
  const confere = guardado !== null && await tentarPin(banco, `assinatura:${sessao.actorId}`, "peça a assinatura de outra pessoa da comissão.", () => compare(pin, guardado));
  return async (tx) => {
    const [agora] = await tx.select({ pin: usuarios.pin_cancha_hash, papel: usuarios.role }).from(usuarios).where(conta);
    return confere && !!agora?.pin && agora.pin === antes?.pin && agora.papel === antes.papel;
  };
}
