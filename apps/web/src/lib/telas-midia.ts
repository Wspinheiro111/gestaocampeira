import type { EquipeMidia, LinhaClassificacao, PatrocinadorMidia, RetratoOverlay } from "@gestao-campeira/contracts";

type Volta = NonNullable<RetratoOverlay["volta"]>;
type Brete = NonNullable<RetratoOverlay["brete"]>;
export type Marca = "POSITIVA" | "NEGATIVA" | "PENDENTE";
export const RESULTADOS = { POSITIVA: "POSITIVA", NEGATIVA: "NEGATIVA", REPETICAO: "REPETIÇÃO", FALTA: "FALTA", WO: "W.O." } as const;
const FASES = { FORCA_FINAL: "Final", MATA_MATA: "Mata-mata", DESEMPATE: "Desempate" } as const;

export const nomeForca = (forca: string | null) => forca && (/^for[cç]a\b/i.test(forca) ? forca : `Força ${forca}`);
export function rotuloVolta(volta: Pick<Volta, "numero" | "voltas_classificatorias" | "fase" | "forca">): string {
  const forca = nomeForca(volta.forca);
  if (volta.fase === "CLASSIFICATORIA") return volta.voltas_classificatorias > 1 ? `Volta ${volta.numero} de ${volta.voltas_classificatorias}` : `Volta ${volta.numero}`;
  return [FASES[volta.fase], forca, `volta ${volta.numero}`].filter(Boolean).join(" · ");
}
export const nomesEquipe = (equipe: EquipeMidia) => equipe.integrantes.map(({ nomeExibicao }) => nomeExibicao).join(" · ");

/** Casas da equipe na ordem em que laça. Repetição não ocupa casa: a armada é refeita. */
export function marcasDoIntegrante(integrante: Brete["integrantes"][number]): Marca[] {
  const feitas = integrante.armadas.filter(({ resultado }) => resultado !== "REPETICAO").map(({ resultado }): Marca => resultado === "POSITIVA" ? "POSITIVA" : "NEGATIVA");
  return [...feitas, ...Array.from({ length: Math.max(0, integrante.limite - feitas.length) }, (): Marca => "PENDENTE")];
}

/**
 * Rodízio por peso, sem repetir a mesma empresa em seguida quando há outra para mostrar: quem tem peso 3 aparece três vezes por ciclo, espalhado.
 * A posição sai do relógio, então todas as telas do parque mostram a mesma empresa.
 */
export function sequenciaPatrocinadores(patrocinadores: readonly PatrocinadorMidia[]): PatrocinadorMidia[] {
  // Peso muito alto só alongaria o ciclo até as empresas menores nunca aparecerem.
  const fila = patrocinadores.map((item) => ({ item, peso: Math.min(10, item.peso), saldo: 0 })), total = fila.reduce((soma, { peso }) => soma + peso, 0);
  const sequencia: PatrocinadorMidia[] = [];
  let anterior: string | null = null;
  for (let passo = 0; passo < total; passo++) {
    for (const candidato of fila) candidato.saldo += candidato.peso;
    const disponiveis = fila.filter(({ item }) => item.id !== anterior);
    const [escolhido] = (disponiveis.length ? disponiveis : fila).slice().sort((a, b) => b.saldo - a.saldo);
    if (!escolhido) break;
    escolhido.saldo -= total; anterior = escolhido.item.id; sequencia.push(escolhido.item);
  }
  return sequencia;
}
export const posicaoDaVez = (quantidade: number, segundos: number, agora: number) => Math.floor(agora / (Math.max(1, segundos) * 1000)) % Math.max(1, quantidade);

export function paginar<T>(itens: readonly T[], porPagina: number): T[][] {
  return Array.from({ length: Math.ceil(itens.length / porPagina) }, (_, pagina) => itens.slice(pagina * porPagina, (pagina + 1) * porPagina));
}

/** Imagem enviada pelo painel fica na API; as de demonstração, na própria página. */
export const enderecoImagem = (base: string, valor: string | null) => valor === null ? null : valor.startsWith("/api/") ? `${base}${valor}` : valor;

/** Armada que acabou de ser publicada. Ao abrir a tela, o que já estava lá não é novidade. */
export function armadaNova(anterior: RetratoOverlay | null, atual: RetratoOverlay): RetratoOverlay["ultimas"][number] | null {
  const [ultima] = atual.ultimas;
  if (!anterior || !ultima || anterior.volta?.id !== atual.volta?.id) return null;
  return anterior.ultimas.some(({ julgamento_id }) => julgamento_id === ultima.julgamento_id) ? null : ultima;
}

export const RESULTADO_LINHA = { SEGUE: "Segue", ELIMINADA: "Eliminada", CAMPEA: "Campeã" } as const;
export function situacaoLinha({ resultado, forca }: Pick<LinhaClassificacao, "resultado" | "forca">): string {
  if (!resultado) return "";
  return resultado === "SEGUE" && forca ? nomeForca(forca) ?? RESULTADO_LINHA.SEGUE : RESULTADO_LINHA[resultado];
}
