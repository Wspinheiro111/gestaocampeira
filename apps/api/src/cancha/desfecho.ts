import { and, eq, isNotNull } from "drizzle-orm";
import type { DecisaoComissao, TiroDeLacoConfig } from "@gestao-campeira/contracts";
import { inscricoes, julgamentos, openDatabase, voltas_baterias } from "@gestao-campeira/db";
import { origemDaRodada } from "../voltas/decisao.js";
import type { calcularPrevia } from "./previa.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Previa = Extract<Awaited<ReturnType<typeof calcularPrevia>>, { dados: unknown }>["dados"];
/** `decisoes` lista o que a comissão pode escolher. Vazia, a homologação segue sem escolha. */
export type Desfecho = { situacao: "SEGUE" | "EQUIPE_UNICA" | "NINGUEM_PASSOU"; inscricoes: string[]; decisoes: DecisaoComissao[] };

/** Inscrições que já deram lugar a uma recompra paga: quem segue na disputa é a inscrição nova. */
export async function trocadasPorRecompra(tx: Transacao, modalidadeId: string, tenantId: string): Promise<Set<string | null>> {
  const recompras = await tx.select({ origem: inscricoes.inscricao_origem_id }).from(inscricoes)
    .where(and(eq(inscricoes.modalidade_id, modalidadeId), eq(inscricoes.tenant_id, tenantId), eq(inscricoes.status_pagamento, "PAGO"), isNotNull(inscricoes.inscricao_origem_id)));
  return new Set(recompras.map(({ origem }) => origem));
}

/**
 * O que a volta deixou na disputa quando a apuração comum de finais não responde: voltas de eliminação direta e final com uma equipe só.
 * Onde a SPEC não diz o que fazer, o sistema para e devolve as opções; quem decide assina com PIN.
 */
export async function calcularDesfecho(tx: Transacao, volta: typeof voltas_baterias.$inferSelect, regras: TiroDeLacoConfig, previa: Previa, rodeioId: string): Promise<Desfecho | null> {
  if (volta.status === "HOMOLOGADA") return null;
  if (volta.fase === "CLASSIFICATORIA") {
    if (regras.modo_avaliacao !== "ELIMINACAO_DIRETA" || !previa.pronta_para_conferencia || volta.numero_volta > regras.voltas_classificatorias) return null;
    const passaram = previa.resultados.filter((item) => item.classificacao_sugerida === "CLASSIFICA").map((item) => item.inscricao_id);
    if (passaram.length > 1) return { situacao: "SEGUE", inscricoes: passaram, decisoes: [] };
    if (passaram.length === 1) return { situacao: "EQUIPE_UNICA", inscricoes: passaram, decisoes: volta.numero_volta < regras.voltas_classificatorias ? ["DECLARAR_CAMPEA", "SEGUIR_DISPUTA"] : ["DECLARAR_CAMPEA"] };
    const trocadas = await trocadasPorRecompra(tx, volta.modalidade_id, volta.tenant_id);
    return { situacao: "NINGUEM_PASSOU", inscricoes: previa.resultados.map((item) => item.inscricao_id).filter((id) => !trocadas.has(id)), decisoes: ["MANTER_TODAS"] };
  }
  const origem = await origemDaRodada(tx, volta, regras, rodeioId);
  if (origem?.assinadas.length !== 1) return null;
  const [armada] = await tx.select({ id: julgamentos.id }).from(julgamentos).where(eq(julgamentos.volta_id, volta.id)).limit(1);
  // A equipe pode ser declarada sem laçar ou depois de concluir a volta, nunca com armadas pela metade.
  return !armada || previa.pronta_para_conferencia ? { situacao: "EQUIPE_UNICA", inscricoes: origem.assinadas, decisoes: ["DECLARAR_CAMPEA"] } : null;
}
