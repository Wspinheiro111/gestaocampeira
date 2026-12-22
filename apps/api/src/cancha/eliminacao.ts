import { and, asc, eq, ne } from "drizzle-orm";
import { resultadoBinarioSchema, tiroDeLacoConfigSchema } from "@gestao-campeira/contracts";
import { TiroDeLacoEngine, VacaParadaEngine } from "@gestao-campeira/engines";
import { ErroApuracao } from "./apurar.js";
import { inscricao_membros, inscricoes, julgamentos, modalidades, openDatabase, voltas_baterias } from "@gestao-campeira/db";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Alvo = { modalidade: typeof modalidades.$inferSelect; volta: typeof voltas_baterias.$inferSelect; inscricao_id: string; quando: string };

/**
 * Na eliminação direta, a equipe sai assim que conclui a volta abaixo do corte: é o que libera a recompra ainda na mesma volta.
 * A marca acompanha o desfazer e a revisão. O resultado oficial continua sendo a homologação, assinada com PIN.
 */
export async function atualizarEliminacao(tx: Transacao, { modalidade, volta, inscricao_id, quando }: Alvo): Promise<void> {
  if (modalidade.modo_avaliacao !== "ELIMINACAO_DIRETA" || volta.fase !== "CLASSIFICATORIA") return;
  const membros = await tx.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricao_id)).orderBy(asc(inscricao_membros.ordem_na_equipe));
  const ativas = await tx.select().from(julgamentos).where(and(eq(julgamentos.volta_id, volta.id), eq(julgamentos.inscricao_id, inscricao_id), eq(julgamentos.is_superseded, 0)));
  let eliminado: 0 | 1;
  try {
    const regras = tiroDeLacoConfigSchema.parse(JSON.parse(modalidade.config_regras_json));
    const engine = modalidade.tipo_motor === "VACA_PARADA" ? new VacaParadaEngine(regras) : new TiroDeLacoEngine(regras);
    const avaliacao = engine.avaliarVolta(membros.map((m) => m.competidor_id), ativas.map((j) => ({
      competidor_id: j.competidor_id, numero_tentativa: j.numero_tentativa, resultado_binario: resultadoBinarioSchema.parse(j.resultado_binario), is_superseded: 0,
    })), volta.numero_volta);
    eliminado = avaliacao.classificacao === "NAO_CLASSIFICA" ? 1 : 0;
  } catch { throw new ErroApuracao("A sequência de armadas exige conferência."); }
  await tx.update(inscricoes).set({ eliminado, updated_at: quando }).where(and(eq(inscricoes.id, inscricao_id), eq(inscricoes.tenant_id, volta.tenant_id), ne(inscricoes.eliminado, eliminado)));
}
