import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { v7 } from "uuid";
import { z } from "zod";
import { linkAcessoSchema, tipoLinkAcessoSchema, utcTimestampSchema, uuidV7Schema, VALIDADE_CONVITE_DIAS, VALIDADE_REDEFINICAO_HORAS } from "@gestao-campeira/contracts";
import type { LinkAcesso } from "@gestao-campeira/contracts";
import { links_acesso } from "@gestao-campeira/db";
import type { usuarios } from "@gestao-campeira/db";
import type { Transacao } from "../rodeios/mutacao.js";

type Pessoa = Pick<typeof usuarios.$inferSelect, "id" | "tenant_id" | "email" | "password_hash" | "ativo">;
/** O que fica no recibo e no banco. O código que abre o link nunca é gravado. */
export const linkGravadoSchema = z.strictObject({ link_id: uuidV7Schema, tipo: tipoLinkAcessoSchema, expira_em: utcTimestampSchema });
export type LinkGravado = z.infer<typeof linkGravadoSchema>;

const assinar = (segredo: string, id: string) => createHmac("sha256", segredo).update(`link-de-acesso:${id}`).digest();
/** O código é o identificador do link assinado com o segredo do servidor: quem lê o banco não consegue montar um, e repetir a mesma solicitação devolve o mesmo. Só letras e números no fim: um traço ali ficaria fora do link no WhatsApp e no e-mail. */
export const apresentarLink = (segredo: string, { link_id, tipo, expira_em }: LinkGravado): LinkAcesso =>
  linkAcessoSchema.parse({ tipo, expira_em, caminho: `/acesso#${link_id}.${assinar(segredo, link_id).toString("hex")}` });
/** Devolve o identificador do link, ou nulo se o código não foi feito por este servidor. */
export function abrirCodigo(segredo: string, codigo: string): string | null {
  const [id = "", assinatura = "", ...resto] = codigo.split(".");
  if (resto.length || !uuidV7Schema.safeParse(id).success) return null;
  const recebida = Buffer.from(assinatura, "hex"), esperada = assinar(segredo, id);
  return recebida.length === esperada.length && timingSafeEqual(recebida, esperada) ? id : null;
}

/** Quem corrige o e-mail, desativa a pessoa ou manda outro link não quer o anterior funcionando. */
export async function cancelarLinks(tx: Transacao, usuarioId: string, agora: string): Promise<void> {
  await tx.update(links_acesso).set({ cancelado_em: agora }).where(and(eq(links_acesso.usuario_id, usuarioId), isNull(links_acesso.usado_em), isNull(links_acesso.cancelado_em)));
}
const HORA = 3_600_000;
/** Sem senha é convite; com senha é redefinição. `validadeMs` só muda no pedido feito pela própria pessoa. */
export async function criarLink(tx: Transacao, pessoa: Pessoa, pedido: { criadoPor: string | null; agora: string; validadeMs?: number }): Promise<LinkGravado> {
  const tipo = pessoa.password_hash === null ? "CONVITE" : "REDEFINIR_SENHA";
  const validade = pedido.validadeMs ?? (tipo === "CONVITE" ? VALIDADE_CONVITE_DIAS * 24 * HORA : VALIDADE_REDEFINICAO_HORAS * HORA);
  const link = { link_id: v7(), tipo, expira_em: new Date(Date.parse(pedido.agora) + validade).toISOString() } as const;
  await tx.insert(links_acesso).values({ id: link.link_id, tenant_id: pessoa.tenant_id, usuario_id: pessoa.id, tipo, criado_por: pedido.criadoPor, expira_em: link.expira_em, created_at: pedido.agora });
  return link;
}
