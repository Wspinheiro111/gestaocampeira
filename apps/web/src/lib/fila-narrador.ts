import { v7, validate } from "uuid";
import type { EstadoNarrador } from "@gestao-campeira/contracts";
import { ErroHttp, requisitar } from "./api";

export type ItemNarrador = EstadoNarrador["fila"][number];
export type AcaoFila = "chamar-proximo" | "pular" | "rechamar";
export type PedidoFila = {
  acao: AcaoFila; codigo: string;
  corpo: { client_mutation_id: string; device_id: string } & ({ esperada: { volta_id: string; inscricao_id: string } } | { volta_id: string; inscricao_id: string; motivo: string });
};
export type RespostaFila = { tipo: "CONFIRMADO" } | { tipo: "RECUSADO"; status: number; mensagem: string } | { tipo: "INCERTO"; mensagem: string };

export const MOTIVOS: Record<"pular" | "rechamar", readonly string[]> = {
  pular: ["Não se apresentou na brete", "Problema com o animal", "Problema com o equipamento", "Pedido da própria equipe"],
  rechamar: ["Equipe se apresentou", "Pulada por engano", "Decisão da direção campeira"],
};
export const PROXIMAS_VISIVEIS = 5;

/** Traduz o retrato do Hub nos três blocos da SPEC 9.4; não decide nada que o Hub não confirme de novo. */
export function montarPainel(estado: EstadoNarrador) {
  const naBrete = estado.fila.find((item) => item.status === "NA_BRETE") ?? null;
  const aguardando = estado.fila.filter((item) => item.status === "AGUARDANDO");
  const puladas = estado.fila.filter((item) => item.status === "PULADO");
  const concluidas = estado.fila.filter((item) => item.status === "CONCLUIDO").length;
  return {
    naBrete, puladas, concluidas, total: estado.fila.length,
    membro: naBrete?.membros.find((membro) => membro.competidor_id === naBrete.ponteiro?.competidor_id) ?? null,
    proximas: aguardando.slice(0, PROXIMAS_VISIVEIS), restantes: Math.max(0, aguardando.length - PROXIMAS_VISIVEIS),
    podeChamar: !naBrete && aguardando.length > 0,
    podePularBrete: naBrete !== null && naBrete.armadas.length === 0,
  };
}

export function idDispositivo(): string {
  const chave = "gestaocampeira:dispositivo";
  try {
    const guardado = localStorage.getItem(chave);
    if (guardado && validate(guardado)) return guardado;
    const novo = v7(); localStorage.setItem(chave, novo); return novo;
  } catch { return v7(); }
}

/** O identificador nasce com o pedido e é repetido em toda nova tentativa: o Hub nunca aplica a mesma decisão duas vezes. */
export function criarPedido(acao: AcaoFila, voltaId: string, item: Pick<ItemNarrador, "inscricao_id" | "codigo">, dispositivo: string, motivo?: string): PedidoFila {
  const alvo = { volta_id: voltaId, inscricao_id: item.inscricao_id };
  const base = { client_mutation_id: v7(), device_id: dispositivo };
  if (acao === "chamar-proximo") return { acao, codigo: item.codigo, corpo: { ...base, esperada: alvo } };
  const texto = motivo?.trim() ?? "";
  if (texto.length < 3 || texto.length > 300) throw new Error("Informe o motivo com pelo menos três letras.");
  return { acao, codigo: item.codigo, corpo: { ...base, ...alvo, motivo: texto } };
}

export async function enviarPedido(pedido: PedidoFila, canchaId: string, token: string, hub: string, limiteMs = 8000): Promise<RespostaFila> {
  try {
    await requisitar(`/api/v1/canchas/${encodeURIComponent(canchaId)}/${pedido.acao}`, token, pedido.corpo, hub, AbortSignal.timeout(limiteMs));
    return { tipo: "CONFIRMADO" };
  } catch (falha) {
    if (falha instanceof ErroHttp && falha.status < 500 && falha.status !== 408 && falha.status !== 429) return { tipo: "RECUSADO", status: falha.status, mensagem: falha.message };
    // Sem resposta não dá para saber se o Hub aplicou; só a repetição do mesmo pedido esclarece.
    return { tipo: "INCERTO", mensagem: falha instanceof ErroHttp && falha.status === 503 ? "O Hub está ocupado." : "O Hub não confirmou o pedido." };
  }
}
