import { and, asc, eq, sql } from "drizzle-orm";
import { formatPublicDisplayName, resultadoBinarioSchema } from "@gestao-campeira/contracts";
import { canchas, competidores, inscricao_membros, inscricoes, julgamentos, modalidades, openDatabase, ordem_chamada, rodeios, voltas_baterias } from "@gestao-campeira/db";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Armada = { tentativa: number; resultado: string; versao: "ATIVA" | "ATIVA_COM_CONFLITO" | "CONFLITO"; ocorrida_em: string };
type Membro = { id: string; ordem: number; nome: string; na_brete: boolean; armadas: Armada[] };
type Inscricao = { id: string; posicao: number; codigo: string; situacao: string; positivas: number; conflitos: number; membros: Membro[] };
export type Contingencia = { gerado_em: string; rodeio: string; cancha: string; modalidade: string | null; fase: string | null; forca: string | null; numero_volta: number | null; status_volta: string | null; inscricoes: Inscricao[] };
export class ErroContingencia extends Error {}

// A leitura termina antes da renderização: PDF e CSV usam exatamente o mesmo retrato.
export async function lerContingencia(tx: Transacao, escopo: { canchaId: string; tenantId: string; rodeioId: string }): Promise<Contingencia> {
  const [cabecalho] = await tx.select({ cancha: canchas.nome, volta_id: canchas.volta_ativa_id, rodeio: rodeios.nome }).from(canchas)
    .innerJoin(rodeios, and(eq(rodeios.id, canchas.rodeio_id), eq(rodeios.tenant_id, canchas.tenant_id)))
    .where(and(eq(canchas.id, escopo.canchaId), eq(canchas.tenant_id, escopo.tenantId), eq(canchas.rodeio_id, escopo.rodeioId)));
  if (!cabecalho) throw new ErroContingencia("Cancha não encontrada no rodeio.");
  const base = { gerado_em: new Date().toISOString(), rodeio: cabecalho.rodeio, cancha: cabecalho.cancha };
  if (!cabecalho.volta_id) return { ...base, modalidade: null, fase: null, forca: null, numero_volta: null, status_volta: null, inscricoes: [] };
  const [volta] = await tx.select({ id: voltas_baterias.id, numero: voltas_baterias.numero_volta, fase: voltas_baterias.fase, forca: voltas_baterias.forca,
    status: voltas_baterias.status, modalidade_id: modalidades.id, modalidade: modalidades.nome, motor: modalidades.tipo_motor, tamanho: modalidades.tamanho_equipe }).from(voltas_baterias)
    .innerJoin(modalidades, and(eq(modalidades.id, voltas_baterias.modalidade_id), eq(modalidades.tenant_id, voltas_baterias.tenant_id), eq(modalidades.rodeio_id, escopo.rodeioId)))
    .where(and(eq(voltas_baterias.id, cabecalho.volta_id), eq(voltas_baterias.cancha_id, escopo.canchaId), eq(voltas_baterias.tenant_id, escopo.tenantId)));
  if (!volta) throw new ErroContingencia("A volta ativa não corresponde à cancha.");
  if (!["TIRO_DE_LACO", "VACA_PARADA"].includes(volta.motor)) throw new ErroContingencia("A exportação desta modalidade ainda não está disponível.");
  const fila = await tx.select({ id: inscricoes.id, codigo: inscricoes.codigo_formacao, posicao: ordem_chamada.posicao, situacao: ordem_chamada.status, atual: ordem_chamada.competidor_atual_id, ordem_atual: ordem_chamada.ordem_membro_atual }).from(ordem_chamada)
    .innerJoin(inscricoes, and(eq(inscricoes.id, ordem_chamada.inscricao_id), eq(inscricoes.tenant_id, escopo.tenantId), eq(inscricoes.rodeio_id, escopo.rodeioId), eq(inscricoes.modalidade_id, volta.modalidade_id)))
    .where(eq(ordem_chamada.volta_id, volta.id)).orderBy(asc(ordem_chamada.posicao));
  const [total] = await tx.select({ quantidade: sql<number>`count(*)` }).from(ordem_chamada).where(eq(ordem_chamada.volta_id, volta.id));
  if (Number(total?.quantidade ?? 0) !== fila.length) throw new ErroContingencia("Há inscrição fora do escopo da volta.");
  const linhas = await tx.select({ inscricao: inscricao_membros.inscricao_id, id: competidores.id, ordem: inscricao_membros.ordem_na_equipe,
    nome: competidores.nome, apelido: competidores.apelido_cancha, mascarar: competidores.mascarar_nome_publico }).from(ordem_chamada)
    .innerJoin(inscricao_membros, eq(inscricao_membros.inscricao_id, ordem_chamada.inscricao_id)).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id))
    .where(eq(ordem_chamada.volta_id, volta.id)).orderBy(asc(ordem_chamada.posicao), asc(inscricao_membros.ordem_na_equipe));
  const itens = new Map<string, Inscricao>(fila.map((item) => [item.id, { id: item.id, posicao: item.posicao, codigo: item.codigo, situacao: item.situacao, positivas: 0, conflitos: 0, membros: [] }]));
  const ponteiros = new Map(fila.map((item) => [item.id, item.atual]));
  for (const membro of linhas) {
    const item = itens.get(membro.inscricao);
    if (!item || (membro.mascarar !== 0 && membro.mascarar !== 1)) throw new ErroContingencia("A formação da fila exige conferência.");
    item.membros.push({ id: membro.id, ordem: membro.ordem, nome: formatPublicDisplayName(membro.nome, membro.apelido, membro.mascarar === 1, membro.mascarar === 1), na_brete: item.situacao === "NA_BRETE" && ponteiros.get(membro.inscricao) === membro.id, armadas: [] });
  }
  if ([...itens.values()].some((item) => item.membros.length !== volta.tamanho || item.membros.some((m, i) => m.ordem !== i + 1))) throw new ErroContingencia("A formação da fila exige conferência.");
  if (fila.filter((item) => item.situacao === "NA_BRETE").length > 1 || fila.some((item) => item.situacao === "NA_BRETE"
    && !itens.get(item.id)?.membros.some((membro) => membro.id === item.atual && membro.ordem === item.ordem_atual))) throw new ErroContingencia("O ponteiro da brete exige conferência.");
  const registros = await tx.select({ inscricao: julgamentos.inscricao_id, competidor: julgamentos.competidor_id, tentativa: julgamentos.numero_tentativa,
    resultado: julgamentos.resultado_binario, superseded: julgamentos.is_superseded, conflito: julgamentos.conflict_review_required, ocorrida: julgamentos.occurred_at }).from(julgamentos)
    .where(and(eq(julgamentos.volta_id, volta.id), eq(julgamentos.cancha_id, escopo.canchaId), eq(julgamentos.tenant_id, escopo.tenantId), eq(julgamentos.rodeio_id, escopo.rodeioId)))
    .orderBy(asc(julgamentos.numero_tentativa), asc(julgamentos.created_at), asc(julgamentos.id));
  const [totalJulgamentos] = await tx.select({ quantidade: sql<number>`count(*)` }).from(julgamentos).where(eq(julgamentos.volta_id, volta.id));
  if (Number(totalJulgamentos?.quantidade ?? 0) !== registros.length) throw new ErroContingencia("Há julgamento fora do escopo da cancha.");
  for (const registro of registros) {
    if (registro.superseded === 1 && registro.conflito !== 1) continue;
    const item = itens.get(registro.inscricao);
    const membro = item?.membros.find((m) => m.id === registro.competidor);
    const resultado = resultadoBinarioSchema.safeParse(registro.resultado);
    if (!item || !membro || !resultado.success) throw new ErroContingencia("Há julgamento fora da fila ou resultado inválido; confira a cancha.");
    const conflito = registro.conflito === 1;
    if (conflito) item.conflitos++;
    if (registro.superseded === 0 && resultado.data === "POSITIVA") item.positivas++;
    membro.armadas.push({ tentativa: registro.tentativa, resultado: resultado.data, versao: registro.superseded === 0 ? (conflito ? "ATIVA_COM_CONFLITO" : "ATIVA") : "CONFLITO", ocorrida_em: registro.ocorrida });
  }
  return { ...base, modalidade: volta.modalidade, fase: volta.fase, forca: volta.forca, numero_volta: volta.numero, status_volta: volta.status, inscricoes: [...itens.values()] };
}
