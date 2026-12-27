import { and, eq, sql } from "drizzle-orm";
import { v7 } from "uuid";
import { patraoCadastroSchema, SLUG_PLATAFORMA } from "@gestao-campeira/contracts";
import { tenants, usuarios } from "@gestao-campeira/db";
import { apresentarLink, cancelarLinks, criarLink, linkGravadoSchema } from "../acesso/links.js";
import { comRecibo, ErroCadastro } from "../rodeios/mutacao.js";
import type { Banco } from "../rodeios/mutacao.js";
import { auditarEntidade } from "./auditoria.js";

/**
 * Cria a conta da administração e devolve o endereço para a pessoa definir a própria senha. Para quem já tem conta, só gera um link novo:
 * é assim que a administração recupera o acesso quando o envio de e-mail não está configurado.
 */
export async function liberarAdministrador(banco: Banco, { nome, email, segredo, webOrigin }: { nome: string; email: string; segredo: string; webOrigin: string }): Promise<{ endereco: string; nova: boolean }> {
  const pessoa = patraoCadastroSchema.parse({ nome, email }), client_mutation_id = v7();
  let plataformaId: string | undefined = (await banco.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, SLUG_PLATAFORMA)))[0]?.id;
  if (!plataformaId) {
    plataformaId = v7();
    const agora = new Date().toISOString();
    // O recibo pertence a uma entidade: ela precisa existir antes. Duas execuções ao mesmo tempo param no identificador único.
    await banco.insert(tenants).values({ id: plataformaId, nome_entidade: "Administração GestãoCampeira", slug: SLUG_PLATAFORMA, cidade: "Plataforma", uf: "RS", created_at: agora, updated_at: agora });
  }
  const tenantId = plataformaId;
  let nova = false;
  const link = await comRecibo(banco, { client_mutation_id, tenantId, resumo: ["liberar-administrador", pessoa], resultado: linkGravadoSchema }, async (tx, agora) => {
    const autor = { origem: "COMANDO", actorId: null } as const;
    let [conta] = await tx.select().from(usuarios).where(sql`lower(${usuarios.email}) = ${pessoa.email}`);
    if (conta && conta.tenant_id !== tenantId) throw new ErroCadastro(409, "Este e-mail já é de uma conta de CTG. A administração precisa de um e-mail próprio.");
    if (!conta) {
      const id = v7();
      await tx.insert(usuarios).values({ id, tenant_id: tenantId, nome: pessoa.nome, email: pessoa.email, role: "SUPER_ADMIN", ativo: 1, created_at: agora });
      [conta] = await tx.select().from(usuarios).where(and(eq(usuarios.id, id), eq(usuarios.tenant_id, tenantId)));
      if (!conta) throw new Error("Conta da administração não encontrada depois de gravar.");
      nova = true;
      await auditarEntidade(tx, { tenantId, autor, agora, entidade: "usuarios", id, acao: "CRIAR_ADMINISTRADOR", motivo: "Conta criada pela linha de comando do servidor.", anterior: null, novo: { nome: conta.nome, email: conta.email, papel: conta.role } });
    }
    if (conta.ativo !== 1) throw new ErroCadastro(409, "Esta conta da administração está desativada.");
    await cancelarLinks(tx, conta.id, agora);
    const gravado = await criarLink(tx, conta, { criadoPor: null, agora });
    await auditarEntidade(tx, { tenantId, autor, agora, entidade: "usuarios", id: conta.id, acao: "GERAR_LINK_ACESSO", motivo: "Link gerado pela linha de comando do servidor.", anterior: null, novo: { tipo: gravado.tipo, expira_em: gravado.expira_em } });
    return gravado;
  });
  return { endereco: `${webOrigin}${apresentarLink(segredo, link).caminho}`, nova };
}
