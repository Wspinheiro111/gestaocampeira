import Dexie from "dexie";
import type { Table } from "dexie";
import { z } from "zod";
import { estadoJuradoSchema, julgamentoSchema, resultadoBinarioSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { resolveNextPointer, TiroDeLacoEngine, VacaParadaEngine } from "@gestao-campeira/engines";
import { v7 } from "uuid";

export type EstadoJurado = z.infer<typeof estadoJuradoSchema>;
export type Julgamento = z.infer<typeof julgamentoSchema>;
export type EscopoJurado = Pick<EstadoJurado, "tenant_id" | "rodeio_id" | "cancha_id" | "usuario_id">;
type EstadoGuardado = { chave: string; tenant_id: string; rodeio_id: string; cancha_id: string; usuario_id: string; retrato: EstadoJurado; precisa_reconciliar: boolean };
type Configuracao = { chave: string; valor: string };
export type ItemOutbox = { ordem?: number; client_mutation_id: string; tenant_id: string; rodeio_id: string; cancha_id: string; usuario_id: string;
  julgamento: Julgamento; estado: "PENDENTE" | "BLOQUEADO" | "CONFLITO"; tentativas: number; tentar_apos: number; mensagem: string | null;
  conflito_detalhes: { julgamento_id: string; julgamento_ativo_id: string } | null;
  primeiro_envio_iniciado_em?: string | null };
const respostaSchema = z.strictObject({ julgamento_id: uuidV7Schema, conflito: z.boolean(), julgamento_ativo_id: uuidV7Schema, proxima_inscricao_id: uuidV7Schema.nullable() })
  .refine((r) => r.conflito ? r.julgamento_id !== r.julgamento_ativo_id && r.proxima_inscricao_id === null : r.julgamento_id === r.julgamento_ativo_id);
const escopoSchema = estadoJuradoSchema.pick({ tenant_id: true, rodeio_id: true, cancha_id: true, usuario_id: true });
const chaveEstado = (e: EscopoJurado) => [e.tenant_id, e.rodeio_id, e.cancha_id, e.usuario_id].join(":");
const chaveCancha = (e: EscopoJurado): [string, string, string] => [e.tenant_id, e.rodeio_id, e.cancha_id];

export class ErroFilaLocal extends Error {}
export class BancoJurado extends Dexie {
  estados!: Table<EstadoGuardado, string>;
  local_outbox!: Table<ItemOutbox, number>;
  configuracoes!: Table<Configuracao, string>;
  constructor(nome = "gestaocampeira-jurado-v1") {
    super(nome);
    this.version(1).stores({ estados: "&chave,[tenant_id+rodeio_id+cancha_id]", local_outbox: "++ordem,&client_mutation_id,[tenant_id+rodeio_id+cancha_id]", configuracoes: "&chave" });
  }
}

function conferirRetrato(entrada: unknown): EstadoJurado {
  const estado = estadoJuradoSchema.parse(entrada);
  if (!estado.volta) {
    if (estado.fila.length) throw new ErroFilaLocal("A fila não corresponde à volta ativa.");
    return estado;
  }
  if (new Set(estado.fila.map((item) => item.inscricao_id)).size !== estado.fila.length || new Set(estado.fila.map((item) => item.posicao)).size !== estado.fila.length
    || estado.fila.some((item, i) => i > 0 && item.posicao <= (estado.fila[i - 1]?.posicao ?? 0)) || estado.fila.filter((item) => item.status === "NA_BRETE").length > 1) throw new ErroFilaLocal("A ordem da cancha precisa de conferência.");
  const engine = estado.volta.tipo_motor === "VACA_PARADA" ? new VacaParadaEngine(estado.volta.regras) : new TiroDeLacoEngine(estado.volta.regras);
  for (const item of estado.fila) {
    if (new Set(item.membros.map((m) => m.competidor_id)).size !== item.membros.length || item.membros.some((m, i) => m.ordem !== i + 1)) throw new ErroFilaLocal("A formação da equipe precisa de conferência.");
    let ponteiro: ReturnType<typeof resolveNextPointer>;
    try { ponteiro = resolveNextPointer(engine.avaliarVolta(item.membros.map((m) => m.competidor_id), item.armadas.map((a) => ({ ...a, is_superseded: 0 })), estado.volta.numero).membros); }
    catch { throw new ErroFilaLocal("A sequência de armadas precisa de conferência."); }
    if (["NA_BRETE", "AGUARDANDO"].includes(item.status)) {
      if (ponteiro.status !== "NA_BRETE" || !item.ponteiro || item.ponteiro.competidor_id !== ponteiro.competidor_atual_id || item.ponteiro.ordem_membro !== ponteiro.ordem_membro_atual || item.ponteiro.numero_tentativa !== ponteiro.numero_tentativa) throw new ErroFilaLocal("O ponteiro da equipe precisa de conferência.");
    } else if (item.ponteiro !== null || (item.status === "CONCLUIDO" && ponteiro.status !== "CONCLUIDO")) throw new ErroFilaLocal("A situação da equipe precisa de conferência.");
  }
  return estado;
}

export async function guardarRetrato(db: BancoJurado, entrada: unknown): Promise<EstadoJurado> {
  const estado = conferirRetrato(entrada);
  await db.transaction("rw", db.estados, db.local_outbox, async () => {
    const pendentes = await db.local_outbox.where("[tenant_id+rodeio_id+cancha_id]").equals(chaveCancha(estado)).count();
    if (pendentes) throw new ErroFilaLocal("Há armadas locais pendentes; sincronize ou confira a fila antes de atualizar o retrato.");
    const anterior = await db.estados.get(chaveEstado(estado));
    if (anterior && (estado.cursor_seq < anterior.retrato.cursor_seq || (anterior.precisa_reconciliar && estado.cursor_seq <= anterior.retrato.cursor_seq))) throw new ErroFilaLocal("O retrato recebido ainda não reflete as armadas confirmadas; consulte o Hub novamente.");
    await db.estados.put({ chave: chaveEstado(estado), tenant_id: estado.tenant_id, rodeio_id: estado.rodeio_id, cancha_id: estado.cancha_id, usuario_id: estado.usuario_id, retrato: estado, precisa_reconciliar: false });
  });
  return estado;
}

export async function lerRetrato(db: BancoJurado, entrada: EscopoJurado): Promise<{ retrato: EstadoJurado; precisa_reconciliar: boolean } | null> {
  const escopo = escopoSchema.parse(entrada);
  const registro = await db.estados.get(chaveEstado(escopo));
  if (!registro) return null;
  const retrato = conferirRetrato(registro.retrato);
  if (chaveEstado(retrato) !== chaveEstado(escopo)) throw new ErroFilaLocal("O retrato local pertence a outro usuário ou cancha.");
  return { retrato, precisa_reconciliar: registro.precisa_reconciliar };
}

export async function registrarArmadaLocal(db: BancoJurado, entrada: EscopoJurado, resultado: z.infer<typeof resultadoBinarioSchema>): Promise<{ julgamento: Julgamento; retrato: EstadoJurado }> {
  const escopo = escopoSchema.parse(entrada), decisao = resultadoBinarioSchema.parse(resultado);
  return db.transaction("rw", db.estados, db.local_outbox, db.configuracoes, async () => {
    const registro = await db.estados.get(chaveEstado(escopo));
    if (!registro || registro.precisa_reconciliar) throw new ErroFilaLocal("Atualize o retrato da cancha antes de lançar outra armada.");
    const estado = conferirRetrato(registro.retrato);
    if (chaveEstado(estado) !== chaveEstado(escopo) || !estado.volta) throw new ErroFilaLocal("Não há volta disponível nesta cancha.");
    const filaLocal = await db.local_outbox.where("[tenant_id+rodeio_id+cancha_id]").equals(chaveCancha(escopo)).toArray();
    if (filaLocal.some((item) => item.usuario_id !== escopo.usuario_id || item.estado !== "PENDENTE")) throw new ErroFilaLocal("A fila local exige conferência antes de novos lançamentos.");
    const atual = estado.fila.find((item) => item.status === "NA_BRETE");
    if (!atual?.ponteiro) throw new ErroFilaLocal("Não há integrante na brete.");
    let dispositivo = await db.configuracoes.get("device_id");
    if (!dispositivo) { dispositivo = { chave: "device_id", valor: v7() }; await db.configuracoes.add(dispositivo); }
    const julgamento = julgamentoSchema.parse({ client_mutation_id: v7(), volta_id: estado.volta.id, inscricao_id: atual.inscricao_id,
      competidor_id: atual.ponteiro.competidor_id, numero_tentativa: atual.ponteiro.numero_tentativa, resultado_binario: decisao,
      device_id: dispositivo.valor, occurred_at: new Date().toISOString() });
    atual.armadas.push({ competidor_id: julgamento.competidor_id, numero_tentativa: julgamento.numero_tentativa, resultado_binario: julgamento.resultado_binario });
    const engine = estado.volta.tipo_motor === "VACA_PARADA" ? new VacaParadaEngine(estado.volta.regras) : new TiroDeLacoEngine(estado.volta.regras);
    let proximo: ReturnType<typeof resolveNextPointer>;
    try { proximo = resolveNextPointer(engine.avaliarVolta(atual.membros.map((m) => m.competidor_id), atual.armadas.map((a) => ({ ...a, is_superseded: 0 })), estado.volta.numero).membros); }
    catch { throw new ErroFilaLocal("Não foi possível calcular a próxima armada."); }
    if (proximo.status === "NA_BRETE") atual.ponteiro = { competidor_id: proximo.competidor_atual_id, ordem_membro: proximo.ordem_membro_atual, numero_tentativa: proximo.numero_tentativa };
    else {
      atual.status = "CONCLUIDO"; atual.ponteiro = null;
      const seguinte = estado.fila.find((item) => item.status === "AGUARDANDO");
      if (seguinte) { if (!seguinte.ponteiro) throw new ErroFilaLocal("A próxima equipe precisa de conferência."); seguinte.status = "NA_BRETE"; }
    }
    conferirRetrato(estado);
    await db.local_outbox.add({ client_mutation_id: julgamento.client_mutation_id, ...escopo, julgamento, estado: "PENDENTE", tentativas: 0, tentar_apos: 0, mensagem: null, conflito_detalhes: null, primeiro_envio_iniciado_em: null });
    await db.estados.put({ ...registro, retrato: estado });
    return { julgamento, retrato: estado };
  });
}

export async function listarFilaLocal(db: BancoJurado, entrada: EscopoJurado): Promise<ItemOutbox[]> {
  const escopo = escopoSchema.parse(entrada);
  const itens = await db.local_outbox.where("[tenant_id+rodeio_id+cancha_id]").equals(chaveCancha(escopo)).toArray();
  return itens.sort((a, b) => (a.ordem ?? 0) - (b.ordem ?? 0));
}

export type EnviarArmada = (item: Readonly<ItemOutbox>) => Promise<{ status: number; corpo: unknown }>;
export type ResultadoDrenagem = { estado: "VAZIA" | "OCUPADA" | "AGUARDAR" | "AUTENTICACAO" | "OUTRO_USUARIO" | "BLOQUEADA" | "CONFLITO"; enviados: number };
export async function drenarFilaLocal(db: BancoJurado, entrada: EscopoJurado, enviar: EnviarArmada): Promise<ResultadoDrenagem> {
  const escopo = escopoSchema.parse(entrada);
  if (typeof navigator === "undefined" || !navigator.locks) throw new ErroFilaLocal("Este navegador não oferece a proteção necessária para sincronizar. Use conexão segura e navegador atualizado.");
  return navigator.locks.request(`gestaocampeira:outbox:${chaveCancha(escopo).join(":")}`, { ifAvailable: true }, async (trava) => {
    if (!trava) return { estado: "OCUPADA", enviados: 0 };
    let enviados = 0;
    for (;;) {
      const item = (await listarFilaLocal(db, escopo))[0];
      if (!item) return { estado: "VAZIA", enviados };
      if (item.usuario_id !== escopo.usuario_id) return { estado: "OUTRO_USUARIO", enviados };
      if (item.estado === "CONFLITO") return { estado: "CONFLITO", enviados };
      if (item.estado !== "PENDENTE") return { estado: "BLOQUEADA", enviados };
      if (!item.ordem || item.client_mutation_id !== item.julgamento.client_mutation_id || !julgamentoSchema.safeParse(item.julgamento).success) throw new ErroFilaLocal("A fila local contém uma armada inválida; preserve os dados para conferência.");
      if (item.tentar_apos > Date.now()) return { estado: "AGUARDAR", enviados };
      // Antes de qualquer requisição, registre a possibilidade de o Hub ter recebido a armada.
      // Registros antigos sem o campo permanecem com histórico de envio desconhecido.
      if (item.primeiro_envio_iniciado_em === null) {
        const instante = new Date().toISOString();
        const ordemAtual = item.ordem;
        await db.transaction("rw", db.local_outbox, async () => {
          const atual = await db.local_outbox.get(ordemAtual);
          if (!atual || atual.client_mutation_id !== item.client_mutation_id || atual.estado !== "PENDENTE" || atual.primeiro_envio_iniciado_em !== null) throw new ErroFilaLocal("A fila local mudou antes do envio.");
          await db.local_outbox.update(ordemAtual, { primeiro_envio_iniciado_em: instante });
        });
        item.primeiro_envio_iniciado_em = instante;
      }
      let resposta: { status: number; corpo: unknown } | undefined;
      try { resposta = await enviar(item); } catch { /* preserva a armada para reenvio */ }
      if (resposta?.status === 401 || resposta?.status === 403) return { estado: "AUTENTICACAO", enviados };
      if (resposta?.status === 201) {
        const dados = respostaSchema.safeParse(resposta.corpo);
        if (dados.success) {
          const ordem = item.ordem;
          await db.transaction("rw", db.estados, db.local_outbox, async () => {
            const atual = await db.local_outbox.get(ordem);
            if (!atual || atual.client_mutation_id !== item.client_mutation_id || atual.estado !== "PENDENTE") throw new ErroFilaLocal("A fila local mudou durante a sincronização.");
            if (dados.data.conflito) await db.local_outbox.update(ordem, { estado: "CONFLITO", mensagem: "O Hub registrou um conflito; solicite revisão da comissão.", conflito_detalhes: { julgamento_id: dados.data.julgamento_id, julgamento_ativo_id: dados.data.julgamento_ativo_id } });
            else {
              await db.local_outbox.delete(ordem);
              if (!await db.local_outbox.where("[tenant_id+rodeio_id+cancha_id]").equals(chaveCancha(escopo)).count()) await db.estados.where("[tenant_id+rodeio_id+cancha_id]").equals(chaveCancha(escopo)).modify({ precisa_reconciliar: true });
            }
          });
          if (dados.data.conflito) return { estado: "CONFLITO", enviados };
          enviados++; continue;
        }
      }
      const ordem = item.ordem;
      if (resposta && resposta.status >= 400 && resposta.status < 500 && resposta.status !== 408 && resposta.status !== 429) {
        await db.local_outbox.update(ordem, { estado: "BLOQUEADO", mensagem: "O Hub recusou a armada; preserve a fila e solicite conferência." });
        return { estado: "BLOQUEADA", enviados };
      }
      const tentativas = item.tentativas + 1;
      await db.local_outbox.update(ordem, { tentativas, tentar_apos: Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(tentativas - 1, 6)), mensagem: "Aguardando conexão ou confirmação do Hub." });
      return { estado: "AGUARDAR", enviados };
    }
  });
}
