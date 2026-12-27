import type { EstadoNarrador } from "@gestao-campeira/contracts";
import { ErroHttp } from "./api";

const situacoes = { AGUARDANDO: "Aguardando", NA_BRETE: "Na brete", CONCLUIDO: "Concluído", PULADO: "Pulado" } as const;
const resultados = { POSITIVA: "Positiva", NEGATIVA: "Negativa", REPETICAO: "Repetição", FALTA: "Falta", WO: "W.O." } as const;
const limpar = (valor: string) => valor.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/gu, " ").trim();
// O apóstrofo impede fórmulas ao abrir o arquivo em planilhas, como na exportação do Hub.
function celula(valor: string | number | null): string {
  let texto = limpar(String(valor ?? ""));
  if (/^[\s]*[=+\-@]/u.test(texto)) texto = `'${texto}`;
  return `"${texto.replace(/"/gu, '""')}"`;
}
const carimbo = (data: Date) => data.toISOString().slice(0, 19).replace(/[-:]/gu, "").replace("T", "-");
export const nomeArquivo = (cancha: string, formato: string, data: Date, local = false) =>
  `contingencia${local ? "-NAO-CONFIRMADA" : ""}-${cancha.normalize("NFD").replace(/[\u0300-\u036f]/gu, "").replace(/[^a-z0-9]+/giu, "-").replace(/^-|-$/gu, "").toLowerCase()}-${carimbo(data)}z.${formato}`;

export async function buscarContingencia(canchaId: string, formato: "pdf" | "csv", token: string, hub: string): Promise<Blob> {
  return buscarArquivo(`/api/v1/canchas/${encodeURIComponent(canchaId)}/contingencia/export?formato=${formato}`, formato, token, hub, { semResposta: "O Hub não respondeu à exportação.", recusa: "O Hub não gerou a exportação." });
}

/** Baixa um arquivo gerado pelo Hub ou pela nuvem e confere se veio mesmo o que foi pedido, e não uma página de erro. */
export async function buscarArquivo(caminho: string, formato: "pdf" | "csv", token: string, hub: string, avisos: { semResposta: string; recusa: string; origem?: string } = { semResposta: "O Hub não respondeu.", recusa: "O Hub não gerou o arquivo." }): Promise<Blob> {
  let resposta: Response;
  try {
    resposta = await fetch(`${hub}${caminho}`, { headers: { authorization: `Bearer ${token}` }, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(20_000) });
  } catch { throw new Error(avisos.semResposta); }
  if (!resposta.ok) {
    const corpo: unknown = await resposta.json().catch(() => null);
    throw new ErroHttp(resposta.status, typeof corpo === "object" && corpo !== null && "erro" in corpo && typeof corpo.erro === "string" ? corpo.erro : avisos.recusa);
  }
  const tipo = resposta.headers.get("content-type") ?? "";
  if (!tipo.startsWith(formato === "pdf" ? "application/pdf" : "text/csv")) throw new Error(`${avisos.origem ?? "O Hub"} devolveu um arquivo inesperado.`);
  const arquivo = await resposta.blob();
  if (!arquivo.size) throw new Error(`${avisos.origem ?? "O Hub"} devolveu um arquivo vazio.`);
  return arquivo;
}

/** Último recurso com o Hub fora do ar: cada linha declara que o retrato é antigo e não foi confirmado. */
export function csvDoUltimoRetrato(estado: EstadoNarrador): string {
  const aviso = "RETRATO NÃO CONFIRMADO PELO HUB: confira com o jurado antes de usar";
  const linhas: (string | number | null)[][] = [["Aviso", "Retrato do Hub em UTC", "Cancha", "Modalidade", "Volta", "Posição", "Inscrição", "Situação na fila", "Ordem do integrante", "Laçador", "Na brete", "Tentativa", "Decisão"]];
  const base = [aviso, estado.gerado_em, estado.cancha_nome, estado.volta?.modalidade_nome ?? null, estado.volta?.numero ?? null];
  for (const item of estado.fila) for (const membro of item.membros) {
    const armadas = item.armadas.filter((armada) => armada.competidor_id === membro.competidor_id);
    for (const armada of armadas.length ? armadas : [null]) linhas.push([...base, item.posicao, item.codigo, situacoes[item.status], membro.ordem, membro.nome,
      item.ponteiro?.competidor_id === membro.competidor_id && item.status === "NA_BRETE" ? "Sim" : "Não", armada?.numero_tentativa ?? null, armada ? resultados[armada.resultado_binario] : null]);
  }
  if (linhas.length === 1) linhas.push([...base, null, null, null, null, null, null, null, null]);
  return `\uFEFF${linhas.map((linha) => linha.map(celula).join(";")).join("\r\n")}\r\n`;
}

export function salvarArquivo(arquivo: Blob, nome: string): void {
  const url = URL.createObjectURL(arquivo);
  const link = document.createElement("a");
  link.href = url; link.download = nome; link.hidden = true;
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
