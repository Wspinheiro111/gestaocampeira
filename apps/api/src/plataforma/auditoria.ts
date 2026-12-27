import { v7 } from "uuid";
import { auditoria_entidades } from "@gestao-campeira/db";
import type { ACOES_ENTIDADE } from "@gestao-campeira/contracts";
import type { Transacao } from "../rodeios/mutacao.js";

type Autor = { origem: "ADMINISTRACAO" | "ENTIDADE"; actorId: string } | { origem: "PROPRIA_PESSOA" | "COMANDO" | "PROVEDOR"; actorId: null };
type Registro = { tenantId: string; autor: Autor; agora: string; entidade: "tenants" | "usuarios" | "ligacoes_gestaoctg" | "contas_recebimento" | "cobrancas_teste" | "codigos_instalacao" | "computadores_parque"; id: string; acao: keyof typeof ACOES_ENTIDADE; motivo: string; anterior: unknown; novo: unknown };

/** Registra o que muda na entidade fora de um rodeio. Dentro de um rodeio, o lugar é `audit_logs`. */
export async function auditarEntidade(tx: Transacao, { tenantId, autor, agora, entidade, id, acao, motivo, anterior, novo }: Registro): Promise<void> {
  await tx.insert(auditoria_entidades).values({
    id: v7(), tenant_id: tenantId, origem: autor.origem, usuario_id: autor.actorId, entidade_alvo: entidade, registro_id: id, acao,
    valor_anterior_json: anterior === null ? null : JSON.stringify(anterior), valor_novo_json: novo === null ? null : JSON.stringify(novo), motivo, created_at: agora,
  });
}
