import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { openDatabase, voltas_baterias } from "@gestao-campeira/db";
import { obterHomologacao } from "./evidencia.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Volta = typeof voltas_baterias.$inferSelect;

// A decisão auditada vincula a rodada seguinte e seus participantes; o estado mutável da inscrição não substitui a assinatura.
export async function inscricoesAssinadas(tx: Transacao, anterior: Volta, proxima: Volta, rodeioId: string): Promise<string[] | null> {
  const evidencia = await obterHomologacao(tx, anterior, rodeioId);
  if (!evidencia?.valor_novo_json || !proxima.forca) return null;
  let registro: unknown;
  try { registro = JSON.parse(evidencia.valor_novo_json); } catch { return null; }
  if (proxima.fase === "FORCA_FINAL") {
    const schema = z.object({ finais: z.array(z.object({ volta_id: uuidV7Schema, forca: z.string() })), classificacoes: z.array(z.object({ inscricao_id: uuidV7Schema, forca: z.string().nullable(), situacao: z.enum(["CLASSIFICADA_EM_FORCA", "SEM_FORCA"]) })) });
    const resultado = schema.safeParse(registro);
    if (!resultado.success || resultado.data.finais.filter((item) => item.volta_id === proxima.id && item.forca === proxima.forca).length !== 1) return null;
    const classificacoes = resultado.data.classificacoes;
    if (new Set(classificacoes.map((item) => item.inscricao_id)).size !== classificacoes.length
      || classificacoes.some((item) => item.situacao === "CLASSIFICADA_EM_FORCA" ? !item.forca : item.forca !== null)) return null;
    const ids = classificacoes.filter((item) => item.situacao === "CLASSIFICADA_EM_FORCA" && item.forca === proxima.forca).map((item) => item.inscricao_id);
    return ids.length ? ids : null;
  }
  if (proxima.fase === "MATA_MATA") {
    const schema = z.object({ proxima_volta_id: uuidV7Schema, forca: z.string(), apuracao_final: z.object({ status: z.enum(["REPETIR_RODADA_TODOS_ERRARAM", "MATA_MATA_CONTINUA"]), finalistas: z.array(uuidV7Schema).min(2) }) });
    const resultado = schema.safeParse(registro);
    if (!resultado.success || resultado.data.proxima_volta_id !== proxima.id || resultado.data.forca !== proxima.forca
      || new Set(resultado.data.apuracao_final.finalistas).size !== resultado.data.apuracao_final.finalistas.length) return null;
    return resultado.data.apuracao_final.finalistas;
  }
  return null;
}

/** A rodada homologada por PIN que abriu esta final e as inscrições que ela deixou na disputa. */
export async function origemDaRodada(tx: Transacao, volta: Volta, voltasClassificatorias: number, rodeioId: string): Promise<{ anterior: Volta; assinadas: string[] } | null> {
  const etapa = volta.numero_volta - voltasClassificatorias;
  if (volta.fase === "FORCA_FINAL" ? etapa !== 1 : volta.fase !== "MATA_MATA" || etapa < 2) return null;
  const faseAnterior = etapa === 1 ? "CLASSIFICATORIA" : etapa === 2 ? "FORCA_FINAL" : "MATA_MATA";
  const candidatas = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, volta.modalidade_id), eq(voltas_baterias.tenant_id, volta.tenant_id),
    eq(voltas_baterias.numero_volta, volta.numero_volta - 1), eq(voltas_baterias.fase, faseAnterior), eq(voltas_baterias.status, "HOMOLOGADA")));
  const [anterior, ...outras] = etapa === 1 ? candidatas : candidatas.filter((item) => item.forca === volta.forca);
  if (!anterior || outras.length) return null;
  const assinadas = await inscricoesAssinadas(tx, anterior, volta, rodeioId);
  return assinadas ? { anterior, assinadas } : null;
}
