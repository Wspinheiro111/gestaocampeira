import { and, asc, eq, isNull } from "drizzle-orm";
import { resultadoBinarioSchema, tiroDeLacoConfigSchema } from "@gestao-campeira/contracts";
import { resolveNextPointer, TiroDeLacoEngine, VacaParadaEngine } from "@gestao-campeira/engines";
import type { Armada } from "@gestao-campeira/engines";
import { inscricao_membros, inscricoes, julgamentos, openDatabase, ordem_chamada } from "@gestao-campeira/db";
import { ErroApuracao } from "./apurar.js";
import { filaAvancouDesde } from "./fila.js";
import { ordensComWo } from "./wo-assinado.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Julgamento = typeof julgamentos.$inferSelect;
type Entrada = { ativo: Julgamento; resultado: Armada["resultado_binario"]; regras: string; motor: string; numeroVolta: number; tenantId: string; rodeioId: string; revisadoEm: string };

// Mudanças de consumo só são seguras quando não há lançamentos posteriores a reordenar.
export async function recalcularRevisao(tx: Transacao, entrada: Entrada): Promise<void> {
  const { ativo } = entrada;
  const [fila] = await tx.select().from(ordem_chamada).where(and(eq(ordem_chamada.volta_id, ativo.volta_id), eq(ordem_chamada.inscricao_id, ativo.inscricao_id)));
  if (!fila) throw new ErroApuracao("Inscrição fora da ordem desta volta.");
  if ((await ordensComWo(tx, ativo.volta_id)).has(fila.id)) throw new ErroApuracao("Esta equipe saiu por W.O. e não volta para a brete. Registre o resultado de cada armada em vez de pedir repetição.");
  const membros = await tx.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, ativo.inscricao_id)).orderBy(asc(inscricao_membros.ordem_na_equipe));
  const registros = await tx.select().from(julgamentos).where(and(eq(julgamentos.volta_id, ativo.volta_id), eq(julgamentos.inscricao_id, ativo.inscricao_id), eq(julgamentos.is_superseded, 0)));
  const indiceAlvo = membros.findIndex((m) => m.competidor_id === ativo.competidor_id);
  if (indiceAlvo < 0 || registros.some((j) => {
    const indice = membros.findIndex((m) => m.competidor_id === j.competidor_id);
    return indice < 0 || indice > indiceAlvo || (indice === indiceAlvo && j.numero_tentativa > ativo.numero_tentativa);
  })) throw new ErroApuracao("A mudança de consumo exige revisar primeiro os lançamentos posteriores.");
  const config = tiroDeLacoConfigSchema.safeParse(JSON.parse(entrada.regras));
  if (!config.success) throw new ErroApuracao("Configuração esportiva inválida.");
  const engine = entrada.motor === "VACA_PARADA" ? new VacaParadaEngine(config.data) : new TiroDeLacoEngine(config.data);
  const armadas: Armada[] = registros.map((j) => ({ competidor_id: j.competidor_id, numero_tentativa: j.numero_tentativa, resultado_binario: resultadoBinarioSchema.parse(j.resultado_binario), is_superseded: 0 }));
  let antes; let depois;
  try {
    antes = resolveNextPointer(engine.avaliarVolta(membros.map((m) => m.competidor_id), armadas, entrada.numeroVolta).membros);
    const alteradas = armadas.map((a) => a.competidor_id === ativo.competidor_id && a.numero_tentativa === ativo.numero_tentativa ? { ...a, resultado_binario: entrada.resultado } : a);
    depois = resolveNextPointer(engine.avaliarVolta(membros.map((m) => m.competidor_id), alteradas, entrada.numeroVolta).membros);
  } catch { throw new ErroApuracao("A revisão produziria uma sequência inválida de armadas."); }
  if (antes.status === "NA_BRETE") {
    if (fila.status !== "NA_BRETE" || fila.competidor_atual_id !== antes.competidor_atual_id || fila.ordem_membro_atual !== antes.ordem_membro_atual) throw new ErroApuracao("A brete foi alterada após o julgamento.");
  } else {
    if (fila.status !== "CONCLUIDO" || !fila.concluido_em) throw new ErroApuracao("A fila foi alterada após o julgamento.");
    if (await filaAvancouDesde(tx, ativo.volta_id, fila.id, fila.concluido_em)) throw new ErroApuracao("A fila avançou após o julgamento.");
    const [brete] = await tx.select().from(ordem_chamada).where(and(eq(ordem_chamada.volta_id, ativo.volta_id), eq(ordem_chamada.status, "NA_BRETE")));
    if (brete) {
      if (brete.chamado_em !== fila.concluido_em) throw new ErroApuracao("Outra inscrição já foi chamada.");
      const [lancamento] = await tx.select({ id: julgamentos.id }).from(julgamentos).where(and(eq(julgamentos.volta_id, ativo.volta_id), eq(julgamentos.inscricao_id, brete.inscricao_id))).limit(1);
      if (lancamento) throw new ErroApuracao("A equipe seguinte já possui julgamento.");
      if (depois.status === "NA_BRETE") await tx.update(ordem_chamada).set({ status: "AGUARDANDO", chamado_em: null }).where(eq(ordem_chamada.id, brete.id));
    }
  }
  if (depois.status === "NA_BRETE") {
    await tx.update(ordem_chamada).set({ status: "NA_BRETE", concluido_em: null, ordem_membro_atual: depois.ordem_membro_atual, competidor_atual_id: depois.competidor_atual_id }).where(eq(ordem_chamada.id, fila.id));
  } else if (antes.status === "NA_BRETE") {
    await tx.update(ordem_chamada).set({ status: "CONCLUIDO", concluido_em: entrada.revisadoEm }).where(eq(ordem_chamada.id, fila.id));
    const [seguinte] = await tx.select().from(ordem_chamada).where(and(eq(ordem_chamada.volta_id, ativo.volta_id), eq(ordem_chamada.status, "AGUARDANDO"))).orderBy(asc(ordem_chamada.posicao)).limit(1);
    if (seguinte) {
      if (!seguinte.competidor_atual_id) throw new ErroApuracao("Próxima inscrição não possui integrante válido.");
      await tx.update(ordem_chamada).set({ status: "NA_BRETE", chamado_em: entrada.revisadoEm }).where(eq(ordem_chamada.id, seguinte.id));
      await tx.update(inscricoes).set({ check_in_cancha_em: entrada.revisadoEm }).where(and(eq(inscricoes.id, seguinte.inscricao_id), eq(inscricoes.tenant_id, entrada.tenantId), eq(inscricoes.rodeio_id, entrada.rodeioId), isNull(inscricoes.check_in_cancha_em)));
    }
  }
}
