import { and, asc, eq } from "drizzle-orm";
import { tiroDeLacoConfigSchema } from "@gestao-campeira/contracts";
import { inscricao_membros, inscricoes, openDatabase, ordem_chamada, voltas_baterias } from "@gestao-campeira/db";
import { possuiHomologacao } from "./evidencia.js";
import { inscricoesAssinadas } from "./decisao.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Modalidade = { id: string; tenant_id: string; rodeio_id: string; tamanho_equipe: number; tipo_motor: string; config_regras_json: string };
type Volta = typeof voltas_baterias.$inferSelect;
export class ErroOrdem extends Error {}

// Para uma volta posterior, só participam inscrições presentes na volta homologada anterior e ainda elegíveis.
export async function obterEntradas(tx: Transacao, modalidade: Modalidade, proxima: Volta | undefined) {
  let idsAnteriores: Set<string> | undefined;
  let forcaFinal: string | undefined;
  let faseAnterior = "CLASSIFICATORIA";
  let idsAssinados: Set<string> | undefined;
  if (proxima) {
    if (proxima.numero_volta < 2 || proxima.status !== "PENDENTE") throw new ErroOrdem("A volta pendente não está disponível para sorteio.");
    try {
      const regras = tiroDeLacoConfigSchema.parse(JSON.parse(modalidade.config_regras_json));
      if (!["TIRO_DE_LACO", "VACA_PARADA"].includes(modalidade.tipo_motor)) throw new Error("Motor indisponível.");
      if (proxima.fase === "CLASSIFICATORIA") {
        if (proxima.forca !== null || proxima.numero_volta > regras.voltas_classificatorias) throw new Error("Classificatória fora da configuração.");
      } else if (proxima.fase === "FORCA_FINAL") {
        if (regras.modo_avaliacao !== "ACUMULATIVO_FORCAS" || proxima.numero_volta !== regras.voltas_classificatorias + 1
          || !proxima.forca || !regras.forcas.some((forca) => forca.nome === proxima.forca)) throw new Error("Força fora da configuração.");
        forcaFinal = proxima.forca;
      } else if (proxima.fase === "MATA_MATA") {
        if (regras.modo_avaliacao !== "ACUMULATIVO_FORCAS" || regras.desempate !== "MATA_MATA_MORTE_SUBITA"
          || proxima.numero_volta <= regras.voltas_classificatorias + 1 || !proxima.forca
          || !regras.forcas.some((forca) => forca.nome === proxima.forca)) throw new Error("Mata-mata fora da configuração.");
        forcaFinal = proxima.forca;
        faseAnterior = proxima.numero_volta === regras.voltas_classificatorias + 2 ? "FORCA_FINAL" : "MATA_MATA";
      } else throw new Error("Fase indisponível.");
    } catch { throw new ErroOrdem("A volta não corresponde às regras da modalidade."); }
    const anteriores = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, modalidade.id), eq(voltas_baterias.tenant_id, modalidade.tenant_id), eq(voltas_baterias.numero_volta, proxima.numero_volta - 1), eq(voltas_baterias.fase, faseAnterior), proxima.fase === "MATA_MATA" && proxima.forca ? eq(voltas_baterias.forca, proxima.forca) : undefined, eq(voltas_baterias.status, "HOMOLOGADA")));
    if (anteriores.length !== 1 || !anteriores[0]) throw new ErroOrdem("A volta anterior não está homologada de forma única.");
    const anterior = anteriores[0];
    if (!await possuiHomologacao(tx, anterior, modalidade.rodeio_id)) throw new ErroOrdem("A volta anterior não possui evidência válida de homologação por PIN.");
    const filas = await tx.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, anterior.id));
    if (!filas.length || filas.some((item) => item.status !== "CONCLUIDO")) throw new ErroOrdem("A ordem anterior não está concluída.");
    idsAnteriores = new Set(filas.map((item) => item.inscricao_id));
    if (proxima.fase === "FORCA_FINAL" || proxima.fase === "MATA_MATA") {
      const assinadas = await inscricoesAssinadas(tx, anterior, proxima, modalidade.rodeio_id);
      if (!assinadas || assinadas.some((id) => !idsAnteriores?.has(id))) throw new ErroOrdem("A programação não corresponde à decisão homologada por PIN.");
      idsAssinados = new Set(assinadas);
    }
    const [jaGerada] = await tx.select({ id: ordem_chamada.id }).from(ordem_chamada).where(eq(ordem_chamada.volta_id, proxima.id)).limit(1);
    if (jaGerada) throw new ErroOrdem("A volta pendente já possui ordem de chamada.");
  }
  const inscritas = await tx.select().from(inscricoes).where(and(eq(inscricoes.modalidade_id, modalidade.id), eq(inscricoes.tenant_id, modalidade.tenant_id), eq(inscricoes.rodeio_id, modalidade.rodeio_id), eq(inscricoes.status_pagamento, "PAGO"), eq(inscricoes.eliminado, 0))).orderBy(asc(inscricoes.id));
  if (idsAnteriores && inscritas.some((item) => item.is_recompra === 1 && !idsAnteriores?.has(item.id))) {
    throw new ErroOrdem("Há recompra posterior à volta anterior; valide sua elegibilidade antes do sorteio.");
  }
  const candidatas = idsAnteriores ? inscritas.filter((item) => idsAnteriores?.has(item.id) && (!forcaFinal || item.forca_atribuida === forcaFinal)) : inscritas;
  if (idsAssinados && (candidatas.length !== idsAssinados.size || candidatas.some((item) => !idsAssinados?.has(item.id)))) throw new ErroOrdem("As inscrições elegíveis divergem da decisão homologada por PIN.");
  if (!candidatas.length) throw new ErroOrdem("Não há inscrições elegíveis para sortear.");
  const entradas = [];
  for (const inscricao of candidatas) {
    const membros = await tx.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricao.id)).orderBy(asc(inscricao_membros.ordem_na_equipe));
    if (membros.length !== modalidade.tamanho_equipe || membros.some((m, i) => m.ordem_na_equipe !== i + 1)) throw new ErroOrdem("Confira a formação e a ordem dos integrantes antes do sorteio.");
    entradas.push({ id: inscricao.id, membros });
  }
  return entradas;
}
