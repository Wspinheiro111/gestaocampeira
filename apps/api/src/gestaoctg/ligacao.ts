import { eq } from "drizzle-orm";
import type { GestaoCtg, LigacaoCtg } from "@gestao-campeira/contracts";
import { lacadores_entidade, ligacoes_gestaoctg, tenants } from "@gestao-campeira/db";
import type { CtgExterno } from "../adapters/gestaoctg.js";
import { auditarEntidade } from "../plataforma/auditoria.js";
import { ErroCadastro } from "../rodeios/mutacao.js";
import type { Leitor, Transacao } from "../rodeios/mutacao.js";

export type Ligacao = typeof ligacoes_gestaoctg.$inferSelect;
type Assinatura = { tx: Transacao; actorId: string; entidadeId: string; agora: string };

export async function lerLigacao(leitor: Leitor, tenantId: string): Promise<Ligacao | null> {
  const [linha] = await leitor.select().from(ligacoes_gestaoctg).where(eq(ligacoes_gestaoctg.tenant_id, tenantId));
  return linha ?? null;
}
/** Há um pedido que nenhuma busca atendeu ainda. */
export const buscaPendente = ({ lacadores_pedido_em: pedido, lacadores_tentado_em: tentado }: Pick<Ligacao, "lacadores_pedido_em" | "lacadores_tentado_em">) => pedido !== null && (tentado === null || tentado < pedido);
export async function apresentarGestaoCtg(leitor: Leitor, tenantId: string, disponivel: boolean): Promise<GestaoCtg> {
  const linha = await lerLigacao(leitor, tenantId);
  const lacadores: LigacaoCtg["lacadores"] = linha?.lacadores_autorizado_em ? { buscando: buscaPendente(linha), atualizado_em: linha.lacadores_em, total: linha.lacadores_total, sem_cpf: linha.lacadores_sem_cpf, sem_maioridade: linha.lacadores_sem_maioridade, sem_autorizacao_desde: linha.lacadores_recusado_em, falha: linha.lacadores_falha } : null;
  return { disponivel, ligacao: linha && { ctg: linha.ctg_nome, ligado_em: linha.ligado_em, lacadores } };
}

const SEM_COPIA = { lacadores_em: null, lacadores_total: 0, lacadores_sem_cpf: 0, lacadores_sem_maioridade: 0, lacadores_falha: null } as const;
const SEM_LACADORES = { ...SEM_COPIA, lacadores_autorizado_por: null, lacadores_autorizado_em: null, lacadores_pedido_em: null, lacadores_tentado_em: null, lacadores_recusado_em: null } as const;
/** Apaga da nuvem a cópia do quadro social e a autorização. Quem já virou cadastro em uma inscrição continua: aquele registro é do rodeio. */
export async function retirarLacadores(tx: Transacao, tenantId: string): Promise<void> {
  await tx.delete(lacadores_entidade).where(eq(lacadores_entidade.tenant_id, tenantId));
  await tx.update(ligacoes_gestaoctg).set(SEM_LACADORES).where(eq(ligacoes_gestaoctg.tenant_id, tenantId));
}
/** O GestãoCTG recusou por falta de autorização: a cópia sai já, e ninguém pergunta de novo até o patrão pedir aqui. O pedido dele continua registrado. */
export async function apagarSemAutorizacao(tx: Transacao, { tenant_id, ctg_nome, ctg_id, lacadores_em, lacadores_total, lacadores_recusado_em }: Ligacao, lacadores_tentado_em: string, agora: string): Promise<void> {
  await tx.delete(lacadores_entidade).where(eq(lacadores_entidade.tenant_id, tenant_id));
  await tx.update(ligacoes_gestaoctg).set({ ...SEM_COPIA, lacadores_tentado_em, lacadores_recusado_em: lacadores_recusado_em ?? agora }).where(eq(ligacoes_gestaoctg.tenant_id, tenant_id));
  if (lacadores_em === null) return;
  await auditarEntidade(tx, { tenantId: tenant_id, autor: { origem: "PROVEDOR", actorId: null }, agora, entidade: "ligacoes_gestaoctg", id: tenant_id, acao: "LACADORES_SEM_AUTORIZACAO", motivo: "O patrão retirou a autorização no GestãoCTG, e a cópia dos laçadores foi apagada.",
    anterior: { ctg_no_gestaoctg: ctg_nome, codigo_no_gestaoctg: ctg_id, lacadores: lacadores_total }, novo: { ctg_no_gestaoctg: ctg_nome, codigo_no_gestaoctg: ctg_id, lacadores: 0 } });
}

/** `cnpj` é o da entidade daqui: com CNPJ dos dois lados, precisam ser o mesmo, ou os laçadores de um CTG iriam para o balcão de outro. */
export async function ligar({ tx, actorId, entidadeId, agora }: Assinatura, ctg: CtgExterno, cnpj: string | null, motivo: string): Promise<void> {
  if (ctg.cnpj && cnpj && ctg.cnpj !== cnpj) throw new ErroCadastro(409, "O CNPJ deste CTG no GestãoCTG é outro. Confira se é o mesmo CTG e corrija o cadastro antes de ligar.");
  if (await lerLigacao(tx, entidadeId)) throw new ErroCadastro(409, "Este CTG já está ligado ao GestãoCTG. Desligue antes de trocar.");
  const [dono] = await tx.select({ nome: tenants.nome_entidade }).from(ligacoes_gestaoctg).innerJoin(tenants, eq(tenants.id, ligacoes_gestaoctg.tenant_id)).where(eq(ligacoes_gestaoctg.ctg_id, ctg.id));
  if (dono) throw new ErroCadastro(409, `Este CTG do GestãoCTG já está ligado a ${dono.nome}.`);
  await tx.insert(ligacoes_gestaoctg).values({ tenant_id: entidadeId, ctg_id: ctg.id, ctg_nome: ctg.nome, ligado_por: actorId, ligado_em: agora });
  await auditarEntidade(tx, { tenantId: entidadeId, autor: { origem: "ADMINISTRACAO", actorId }, agora, entidade: "ligacoes_gestaoctg", id: entidadeId, acao: "LIGAR_GESTAOCTG", motivo, anterior: null, novo: { ctg_no_gestaoctg: ctg.nome, codigo_no_gestaoctg: ctg.id } });
}
export async function desligar({ tx, actorId, entidadeId, agora }: Assinatura, motivo: string): Promise<void> {
  const atual = await lerLigacao(tx, entidadeId);
  if (!atual) throw new ErroCadastro(409, "Este CTG não está ligado ao GestãoCTG.");
  await retirarLacadores(tx, entidadeId);
  await tx.delete(ligacoes_gestaoctg).where(eq(ligacoes_gestaoctg.tenant_id, entidadeId));
  await auditarEntidade(tx, { tenantId: entidadeId, autor: { origem: "ADMINISTRACAO", actorId }, agora, entidade: "ligacoes_gestaoctg", id: entidadeId, acao: "DESLIGAR_GESTAOCTG", motivo,
    anterior: { ctg_no_gestaoctg: atual.ctg_nome, codigo_no_gestaoctg: atual.ctg_id, lacadores: atual.lacadores_total }, novo: null });
}
