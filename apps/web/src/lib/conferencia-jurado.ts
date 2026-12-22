import { v7 } from "uuid";
import type { SituacaoArmada } from "@gestao-campeira/contracts";
import { arquivarArmada, chaveAncora, chaveCancha, ErroFilaLocal, lerAncora, listarFilaLocal, montarAncora } from "./offline-db";
import type { BancoJurado, EscopoJurado, EstadoJurado, ItemArquivo, ItemOutbox } from "./offline-db";

/** Consulta o Hub sobre armadas pelo identificador; nenhuma conclusão daqui vem de suposição do aparelho. */
export type ConsultarArmadas = (ids: string[]) => Promise<SituacaoArmada[]>;
export const ARMADAS_POR_CONSULTA = 40;
const ESCOPO = "[tenant_id+rodeio_id+cancha_id]";

async function consultarTodas(ids: string[], consultar: ConsultarArmadas): Promise<Map<string, SituacaoArmada["situacao"]>> {
  const situacoes = new Map<string, SituacaoArmada["situacao"]>();
  for (let inicio = 0; inicio < ids.length; inicio += ARMADAS_POR_CONSULTA) {
    const lote = ids.slice(inicio, inicio + ARMADAS_POR_CONSULTA), resposta = await consultar(lote);
    if (resposta.length !== lote.length || lote.some((id) => !resposta.some((item) => item.client_mutation_id === id))) throw new ErroFilaLocal("O Hub não respondeu sobre todas as armadas. Tente conferir de novo.");
    for (const item of resposta) situacoes.set(item.client_mutation_id, item.situacao);
  }
  return situacoes;
}
/** Uma decisão humana nunca concorre com o envio nem com um lançamento em outra aba. */
async function comFilaParada<T>(escopo: EscopoJurado, executar: () => Promise<T>): Promise<T> {
  if (typeof navigator === "undefined" || !navigator.locks) throw new ErroFilaLocal("Este navegador não oferece proteção para alterar a fila com segurança.");
  const sufixo = chaveCancha(escopo).join(":"), ocupada = () => new ErroFilaLocal("A sincronização está em andamento; aguarde um instante e tente de novo.");
  return navigator.locks.request(`gestaocampeira:sync:${sufixo}`, { ifAvailable: true }, async (sync) => {
    if (!sync) throw ocupada();
    return navigator.locks.request(`gestaocampeira:outbox:${sufixo}`, { ifAvailable: true }, async (edicao) => { if (!edicao) throw ocupada(); return executar(); });
  });
}

/**
 * Conclui, conforme o Hub informa, o que a comissão já decidiu: armada desconsiderada ou conflito revisto.
 * Serve também para retomar uma decisão cuja resposta se perdeu. Devolve quantas armadas saíram da fila.
 */
export async function concluirDecididas(db: BancoJurado, escopo: EscopoJurado, consultar: ConsultarArmadas): Promise<number> {
  const paradas = (await listarFilaLocal(db, escopo)).filter((item) => item.estado !== "PENDENTE");
  if (!paradas.length) return 0;
  const situacoes = await consultarTodas(paradas.map((item) => item.client_mutation_id), consultar);
  return comFilaParada(escopo, () => db.transaction("rw", db.estados, db.local_outbox, db.arquivo, async () => {
    let concluidas = 0;
    for (const { ordem, client_mutation_id } of paradas) {
      const item = ordem && await db.local_outbox.get(ordem), situacao = situacoes.get(client_mutation_id);
      if (!item || item.client_mutation_id !== client_mutation_id) continue;
      const destino = item.estado === "BLOQUEADO" && situacao === "DESCONSIDERADA" ? "DESCONSIDERADA" : item.estado === "CONFLITO" && situacao === "REGISTRADA" ? "CONFLITO_REVISADO" : null;
      if (!destino) continue;
      await arquivarArmada(db, item, destino); await db.local_outbox.delete(ordem); concluidas++;
    }
    // A projeção do aparelho contava com a armada; só o Hub sabe como a fila ficou depois da decisão.
    if (concluidas) await db.estados.where(ESCOPO).equals(chaveCancha(escopo)).modify({ precisa_reconciliar: true });
    return concluidas;
  }));
}

/** Reenvia a mesma armada recusada, com o mesmo identificador; o Hub decide de novo. */
export async function tentarNovamente(db: BancoJurado, escopo: EscopoJurado, id: string): Promise<void> {
  await comFilaParada(escopo, () => db.transaction("rw", db.local_outbox, async () => {
    const [item] = await listarFilaLocal(db, escopo);
    if (!item?.ordem || item.client_mutation_id !== id || item.estado !== "BLOQUEADO") throw new ErroFilaLocal("Esta armada não está mais aguardando conferência.");
    await db.local_outbox.update(item.ordem, { estado: "PENDENTE", tentar_apos: 0, mensagem: null });
  }));
}

/** Armadas que o Hub já tinha confirmado a este aparelho e que não existem mais nele. */
export async function localizarAusentes(db: BancoJurado, escopo: EscopoJurado, consultar: ConsultarArmadas): Promise<ItemArquivo[]> {
  const confirmadas = (await db.arquivo.where(ESCOPO).equals(chaveCancha(escopo)).toArray()).filter((item) => item.situacao === "CONFIRMADA" || item.situacao === "CONFLITO_REVISADO").sort((a, b) => a.ordem_fila - b.ordem_fila);
  const situacoes = await consultarTodas(confirmadas.map((item) => item.client_mutation_id), consultar);
  return confirmadas.filter((item) => situacoes.get(item.client_mutation_id) === "DESCONHECIDA");
}

/**
 * Decisão humana diante de um Hub que voltou de uma cópia antiga: as armadas ausentes retornam ao lugar original da fila,
 * com os mesmos dados e identificadores, e o histórico atual do Hub vira a nova referência. O Hub valida cada uma de novo.
 */
export async function adotarHistoricoDoHub(db: BancoJurado, escopo: EscopoJurado, retrato: EstadoJurado, ausentes: readonly ItemArquivo[]): Promise<void> {
  await comFilaParada(escopo, () => db.transaction("rw", [db.estados, db.local_outbox, db.arquivo, db.ancoras, db.ocorrencias], async () => {
    const anterior = await lerAncora(db, escopo), conferida = retrato.ancora_conferida;
    if (!anterior?.divergente_em || conferida?.reconhecida !== false || conferida.seq !== anterior.seq || conferida.client_mutation_id !== anterior.client_mutation_id
      || retrato.usuario_id !== escopo.usuario_id || chaveAncora(retrato) !== chaveAncora(escopo)) throw new ErroFilaLocal("A situação do Hub mudou durante a conferência. Confira de novo.");
    for (const { client_mutation_id, ordem_fila, item } of ausentes) {
      const arquivada = await db.arquivo.get(client_mutation_id);
      if (!arquivada || arquivada.ordem_fila !== ordem_fila || arquivada.situacao === "REENVIO") throw new ErroFilaLocal("O arquivo de armadas mudou durante a conferência. Confira de novo.");
      await db.local_outbox.add(paraReenvio(item));
      await db.arquivo.update(client_mutation_id, { situacao: "REENVIO" });
    }
    // Recusas e conflitos anteriores foram dados por um histórico que não existe mais.
    for (const item of await listarFilaLocal(db, escopo)) if (item.estado !== "PENDENTE") await db.local_outbox.put(paraReenvio(item));
    await db.ocorrencias.add({ tenant_id: escopo.tenant_id, rodeio_id: escopo.rodeio_id, cancha_id: escopo.cancha_id, usuario_id: escopo.usuario_id, tipo: "HISTORICO_DO_HUB_TROCADO", registrado_em: new Date().toISOString(),
      ancora_anterior: { seq: anterior.seq, client_mutation_id: anterior.client_mutation_id }, ancora_adotada: retrato.ancora, armadas_reenviadas: ausentes.map((item) => item.client_mutation_id) });
    if (retrato.ancora) await db.ancoras.put(montarAncora(escopo, retrato.ancora)); else await db.ancoras.delete(anterior.chave);
    // Os retratos são projeções do histórico antigo; a tela volta a lançar somente com um retrato deste Hub.
    await db.estados.where(ESCOPO).equals(chaveCancha(escopo)).delete();
  }));
}
const paraReenvio = (item: ItemOutbox): ItemOutbox => ({ ...item, estado: "PENDENTE", tentativas: 0, tentar_apos: 0, mensagem: null, conflito_detalhes: null });

/** Corpo do pedido da comissão; o identificador nasce com a decisão e é repetido se a resposta se perder. */
export function montarDesconsideracao(itens: readonly ItemOutbox[], pin: string, motivo: string) {
  const [primeira] = itens;
  if (!primeira) throw new ErroFilaLocal("Escolha ao menos uma armada.");
  return { client_mutation_id: v7(), pin, motivo: motivo.trim(), device_id: primeira.julgamento.device_id, armadas: itens.map((item) => ({ juiz_id: item.usuario_id, julgamento: item.julgamento, cancelamento: item.cancelamento ?? null })) };
}
