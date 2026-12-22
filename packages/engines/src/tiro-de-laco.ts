import { tiroDeLacoConfigSchema } from "@gestao-campeira/contracts";
import type { resultadoBinarioSchema, TiroDeLacoConfig } from "@gestao-campeira/contracts";

type Resultado = ReturnType<typeof resultadoBinarioSchema.parse>;

export interface Armada {
  competidor_id: string;
  numero_tentativa: number;
  resultado_binario: Resultado;
  is_superseded: 0 | 1;
}

export interface MembroNaVolta {
  competidor_id: string;
  limite: number;
  lancadas: number;
  positivas: number;
  consumidas: number;
}

export interface EvaluationEngine {
  avaliarVolta(membros: readonly string[], armadas: readonly Armada[], numeroVolta: number): AvaliacaoVolta;
}

export interface AvaliacaoVolta {
  membros: MembroNaVolta[];
  positivas: number;
  concluida: boolean;
  classificacao: "AGUARDANDO" | "CLASSIFICA" | "NAO_CLASSIFICA" | "PONTUA";
}

export function resolveNextPointer(membros: readonly MembroNaVolta[]) {
  const index = membros.findIndex((membro) => membro.consumidas < membro.limite);
  const membro = membros[index];
  if (!membro) return { status: "CONCLUIDO" } as const;
  return {
    status: "NA_BRETE",
    ordem_membro_atual: index + 1,
    competidor_atual_id: membro.competidor_id,
    numero_tentativa: membro.lancadas + 1,
  } as const;
}

export class TiroDeLacoEngine implements EvaluationEngine {
  protected readonly config: TiroDeLacoConfig;

  constructor(config: TiroDeLacoConfig) {
    this.config = tiroDeLacoConfigSchema.parse(config);
  }

  avaliarVolta(membros: readonly string[], armadas: readonly Armada[], numeroVolta: number): AvaliacaoVolta {
    if (!Number.isSafeInteger(numeroVolta) || numeroVolta < 1) throw new RangeError("Volta inválida.");
    if (membros.length < 1 || membros.length > 10 || new Set(membros).size !== membros.length) {
      throw new RangeError("Informe integrantes distintos na ordem da inscrição.");
    }
    const limites = this.config.armadas_por_integrante;
    if (limites && limites.length !== membros.length) throw new RangeError("Distribuição de armadas incompatível com a equipe.");

    const membrosDaVolta = membros.map((competidor_id, index): MembroNaVolta => ({
      competidor_id,
      limite: limites?.[index] ?? this.config.armadas_por_volta,
      lancadas: 0,
      positivas: 0,
      consumidas: 0,
    }));
    const porId = new Map(membrosDaVolta.map((membro) => [membro.competidor_id, membro]));
    const ativas = armadas.filter((armada) => armada.is_superseded === 0)
      .sort((a, b) => a.numero_tentativa - b.numero_tentativa);
    for (const armada of ativas) {
      const membro = porId.get(armada.competidor_id);
      if (!membro || membro.consumidas >= membro.limite || armada.numero_tentativa !== membro.lancadas + 1) {
        throw new RangeError("Sequência de armadas inválida para a inscrição.");
      }
      membro.lancadas++;
      if (armada.resultado_binario !== "REPETICAO") membro.consumidas++;
      if (armada.resultado_binario === "POSITIVA") membro.positivas++;
    }

    const positivas = membrosDaVolta.reduce((total, membro) => total + membro.positivas, 0);
    const concluida = membrosDaVolta.every((membro) => membro.consumidas === membro.limite);
    const eliminacao = this.config.eliminacao_direta;
    let classificacao: AvaliacaoVolta["classificacao"] = concluida ? "PONTUA" : "AGUARDANDO";
    if (eliminacao) {
      const regra = eliminacao.regras_por_volta?.find((item) => item.numero_volta === numeroVolta);
      const minimo = regra?.min_armadas_para_seguir ?? eliminacao.min_armadas_por_volta_para_seguir;
      const criterio = regra?.criterio_positivas ?? eliminacao.criterio_positivas ?? "TOTAL_EQUIPE";
      const porLacador = criterio === "POR_LACADOR";
      const maximo = porLacador
        ? Math.min(...membrosDaVolta.map((membro) => membro.limite))
        : membrosDaVolta.reduce((total, membro) => total + membro.limite, 0);
      if (minimo > maximo) throw new RangeError("O mínimo de positivas excede as armadas da volta.");
      if (concluida) {
        const classifica = porLacador
          ? membrosDaVolta.every((membro) => membro.positivas >= minimo)
          : positivas >= minimo;
        classificacao = classifica ? "CLASSIFICA" : "NAO_CLASSIFICA";
      }
    }
    return { membros: membrosDaVolta, positivas, concluida, classificacao };
  }

  sugerirForca(voltas: readonly AvaliacaoVolta[]): string | null {
    if (this.config.modo_avaliacao !== "ACUMULATIVO_FORCAS") return null;
    if (voltas.length !== this.config.voltas_classificatorias || voltas.some((volta) => !volta.concluida)) return null;
    const total = voltas.reduce((soma, volta) => soma + volta.positivas, 0);
    return this.config.forcas.find(({ min_armadas, max_armadas }) => total >= min_armadas && total <= max_armadas)?.nome ?? null;
  }

  permiteRecompra(input: {
    eliminada: boolean;
    porteiraFechada: boolean;
    habilitada: boolean;
    numeroVolta: number;
    recompras: number;
    maxRecompras: number;
  }): boolean {
    const corte = this.config.eliminacao_direta?.volta_corte_recompra ?? 0;
    return input.eliminada && input.habilitada && !input.porteiraFechada
      && Number.isSafeInteger(input.numeroVolta) && input.numeroVolta >= 1 && input.numeroVolta <= corte
      && Number.isSafeInteger(input.recompras) && input.recompras >= 0
      && Number.isSafeInteger(input.maxRecompras) && input.recompras < input.maxRecompras;
  }
}

export class VacaParadaEngine extends TiroDeLacoEngine {
  override avaliarVolta(membros: readonly string[], armadas: readonly Armada[], numeroVolta: number): AvaliacaoVolta {
    if (membros.length !== 1) throw new RangeError("Vaca Parada exige inscrição individual.");
    return super.avaliarVolta(membros, armadas, numeroVolta);
  }
}

export function avaliarMataMata(subtotais: readonly { inscricao_id: string; positivas: number }[]) {
  if (subtotais.length < 2 || new Set(subtotais.map(({ inscricao_id }) => inscricao_id)).size !== subtotais.length
      || subtotais.some(({ positivas }) => !Number.isSafeInteger(positivas) || positivas < 0)) {
    throw new RangeError("Informe subtotais válidos de pelo menos dois finalistas distintos.");
  }
  const maior = subtotais.reduce((max, item) => Math.max(max, item.positivas), 0);
  const finalistas = subtotais.filter((item) => item.positivas === maior).map((item) => item.inscricao_id);
  const status = maior === 0 ? "REPETIR_RODADA_TODOS_ERRARAM" : finalistas.length === 1 ? "CAMPEAO_DEFINIDO" : "MATA_MATA_CONTINUA";
  return { status, finalistas } as const;
}

export function buildNarratorInsight(volta: AvaliacaoVolta): string {
  const proximo = resolveNextPointer(volta.membros);
  if (proximo.status === "CONCLUIDO") return `Volta concluída. Total de positivas: ${volta.positivas}.`;
  const ordem = proximo.ordem_membro_atual;
  const total = volta.membros.reduce((soma, integrante) => soma + integrante.limite, 0);
  const feitas = volta.membros.reduce((soma, integrante) => soma + integrante.consumidas, 0);
  const fechaPerfeita = feitas + 1 === total && volta.positivas === feitas;
  const inicio = `Laçador ${ordem} de ${volta.membros.length} na brete.`;
  return fechaPerfeita ? `${inicio} Se laçar agora, fecha a volta com 100%.` : `${inicio} Positivas até agora: ${volta.positivas}.`;
}
