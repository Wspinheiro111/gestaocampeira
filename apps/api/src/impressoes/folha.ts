import type { LinhaImpressa } from "@gestao-campeira/thermal";
import { criarFolha } from "../documentos/pdf.js";

/** Reserva da SPEC (ADR-03): o mesmo conteúdo da bobina em A4, para qualquer impressora que o computador da secretaria alcance. */
export async function gerarFolhaA4(linhas: readonly LinhaImpressa[]): Promise<Uint8Array> {
  const { escrever, salvar } = await criarFolha("GESTÃO CAMPEIRA — COMPROVANTE");
  escrever("");
  for (const linha of linhas) {
    if ("texto" in linha) escrever(linha.texto, linha.destaque);
    else escrever(linha.elemento === "qr" ? `Acompanhe pelo celular: ${linha.destino}` : "");
  }
  return salvar();
}
