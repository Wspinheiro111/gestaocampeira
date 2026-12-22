import Dexie from "dexie";
import type { Table } from "dexie";
import { z } from "zod";
import { estadoJuradoSchema, julgamentoSchema, resultadoBinarioSchema, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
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
  primeiro_envio_iniciado_em?: string | null;
  pode_desfazer_ate?: number;
  inscricao_chamada?: string | null;
  cancelamento?: { client_mutation_id: string; ocorrido_no_dispositivo_em: string } };
const respostaBase = z.strictObject({ julgamento_id: uuidV7Schema, conflito: z.boolean(), julgamento_ativo_id: uuidV7Schema, proxima_inscricao_id: uuidV7Schema.nullable() });
const respostaSchema = respostaBase.refine((r) => r.conflito ? r.julgamento_id !== r.julgamento_ativo_id && r.proxima_inscricao_id === null : r.julgamento_id === r.julgamento_ativo_id);
const respostaCanceladaSchema = respostaBase.extend({ desfeito: z.boolean() }).refine(r => r.proxima_inscricao_id === null && (r.conflito ? !r.desfeito && r.julgamento_id !== r.julgamento_ativo_id : r.desfeito && r.julgamento_id === r.julgamento_ativo_id));
const cancelamentoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, ocorrido_no_dispositivo_em: utcTimestampSchema });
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

export async function registrarArmadaLocal(db: BancoJurado, entrada: EscopoJurado, resultado: z.infer<typeof resultadoBinarioSchema>, opcoes: { permitirDesfazer?: boolean } = {}): Promise<{ julgamento: Julgamento; retrato: EstadoJurado }> {
  const escopo = escopoSchema.parse(entrada), decisao = resultadoBinarioSchema.parse(resultado);
  const executar = () => db.transaction("rw", db.estados, db.local_outbox, db.configuracoes, async () => {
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
    let inscricaoChamada: string | null = null;
    if (proximo.status === "NA_BRETE") atual.ponteiro = { competidor_id: proximo.competidor_atual_id, ordem_membro: proximo.ordem_membro_atual, numero_tentativa: proximo.numero_tentativa };
    else {
      atual.status = "CONCLUIDO"; atual.ponteiro = null;
      const seguinte = estado.fila.find((item) => item.status === "AGUARDANDO");
      if (seguinte) { if (!seguinte.ponteiro) throw new ErroFilaLocal("A próxima equipe precisa de conferência."); seguinte.status = "NA_BRETE"; inscricaoChamada = seguinte.inscricao_id; }
    }
    conferirRetrato(estado);
    const prazo = Date.parse(julgamento.occurred_at) + 5000;
    await db.local_outbox.add({ client_mutation_id: julgamento.client_mutation_id, ...escopo, julgamento, estado: "PENDENTE", tentativas: 0, tentar_apos: opcoes.permitirDesfazer ? prazo : 0, mensagem: null, conflito_detalhes: null, primeiro_envio_iniciado_em: null, ...(opcoes.permitirDesfazer ? { pode_desfazer_ate: prazo, inscricao_chamada: inscricaoChamada } : {}) });
    await db.estados.put({ ...registro, retrato: estado });
    return { julgamento, retrato: estado };
  });
  if (typeof navigator === "undefined" || !navigator.locks) throw new ErroFilaLocal("Este navegador não oferece proteção para lançar com segurança.");
  return navigator.locks.request(`gestaocampeira:outbox:${chaveCancha(escopo).join(":")}`, { ifAvailable: true }, async trava => {
    if (!trava) throw new ErroFilaLocal("A sincronização está em andamento; aguarde antes de lançar.");
    return executar();
  });
}

export async function listarFilaLocal(db: BancoJurado, entrada: EscopoJurado): Promise<ItemOutbox[]> {
  const escopo = escopoSchema.parse(entrada);
  const itens = await db.local_outbox.where("[tenant_id+rodeio_id+cancha_id]").equals(chaveCancha(escopo)).toArray();
  return itens.sort((a, b) => (a.ordem ?? 0) - (b.ordem ?? 0));
}

/** O julgamento permanece na fila junto com o desfazer; apenas o retrato derivado é revertido. */
export async function desfazerArmadaLocal(db: BancoJurado, entrada: EscopoJurado, id: string): Promise<EstadoJurado> {
  const escopo = escopoSchema.parse(entrada), alvo = uuidV7Schema.parse(id);
  if (typeof navigator === "undefined" || !navigator.locks) throw new ErroFilaLocal("Este navegador não oferece proteção para desfazer com segurança.");
  return navigator.locks.request(`gestaocampeira:outbox:${chaveCancha(escopo).join(":")}`, { ifAvailable: true }, async trava => {
    if (!trava) throw new ErroFilaLocal("A sincronização está em andamento; não foi possível desfazer com segurança.");
    return db.transaction("rw", db.estados, db.local_outbox, async () => {
      const registro = await db.estados.get(chaveEstado(escopo));
      const itens = (await db.local_outbox.where("[tenant_id+rodeio_id+cancha_id]").equals(chaveCancha(escopo)).toArray()).sort((a, b) => (a.ordem ?? 0) - (b.ordem ?? 0));
      const ultimo = itens.at(-1);
      if (!registro || registro.precisa_reconciliar || !ultimo?.ordem || ultimo.client_mutation_id !== alvo || ultimo.usuario_id !== escopo.usuario_id || ultimo.estado !== "PENDENTE" || ultimo.cancelamento || ultimo.primeiro_envio_iniciado_em !== null) throw new ErroFilaLocal("A armada já foi enviada, alterada ou não é a última da fila.");
      const julgamento = julgamentoSchema.parse(ultimo.julgamento);
      if (julgamento.client_mutation_id !== ultimo.client_mutation_id) throw new ErroFilaLocal("A armada local está inconsistente; preserve a fila para conferência.");
      const agora = Date.now(), ocorrido = Date.parse(julgamento.occurred_at);
      if (ultimo.pode_desfazer_ate !== ocorrido + 5000 || agora < ocorrido || agora > ultimo.pode_desfazer_ate) throw new ErroFilaLocal("O prazo de cinco segundos para desfazer expirou.");
      const estado = conferirRetrato(registro.retrato);
      if (chaveEstado(estado) !== chaveEstado(escopo) || !estado.volta || estado.volta.id !== julgamento.volta_id) throw new ErroFilaLocal("A volta local mudou; confira a cancha.");
      const equipe = estado.fila.find(item => item.inscricao_id === julgamento.inscricao_id);
      const ultima = equipe?.armadas.at(-1);
      if (!equipe || !ultima || ultima.competidor_id !== julgamento.competidor_id || ultima.numero_tentativa !== julgamento.numero_tentativa || ultima.resultado_binario !== julgamento.resultado_binario) throw new ErroFilaLocal("A sequência local mudou; confira a cancha.");
      equipe.armadas.pop();
      const engine = estado.volta.tipo_motor === "VACA_PARADA" ? new VacaParadaEngine(estado.volta.regras) : new TiroDeLacoEngine(estado.volta.regras);
      let ponteiro: ReturnType<typeof resolveNextPointer>;
      try { ponteiro = resolveNextPointer(engine.avaliarVolta(equipe.membros.map(m => m.competidor_id), equipe.armadas.map(a => ({ ...a, is_superseded: 0 })), estado.volta.numero).membros); }
      catch { throw new ErroFilaLocal("Não foi possível recalcular a equipe."); }
      if (ponteiro.status !== "NA_BRETE" || ponteiro.competidor_atual_id !== julgamento.competidor_id || ponteiro.numero_tentativa !== julgamento.numero_tentativa) throw new ErroFilaLocal("A tentativa não corresponde à última armada.");
      if (equipe.status === "CONCLUIDO") {
        if (ultimo.inscricao_chamada === undefined) throw new ErroFilaLocal("A chamada seguinte precisa de conferência.");
        const naBrete = estado.fila.find(item => item.status === "NA_BRETE");
        if ((naBrete?.inscricao_id ?? null) !== ultimo.inscricao_chamada) throw new ErroFilaLocal("A equipe seguinte foi alterada.");
        if (naBrete) naBrete.status = "AGUARDANDO";
        equipe.status = "NA_BRETE";
      } else if (equipe.status !== "NA_BRETE" || ultimo.inscricao_chamada !== null) throw new ErroFilaLocal("A equipe local foi alterada.");
      equipe.ponteiro = { competidor_id: ponteiro.competidor_atual_id, ordem_membro: ponteiro.ordem_membro_atual, numero_tentativa: ponteiro.numero_tentativa };
      conferirRetrato(estado);
      const cancelamento = { client_mutation_id: v7(), ocorrido_no_dispositivo_em: new Date(agora).toISOString() };
      await db.local_outbox.update(ultimo.ordem, { cancelamento, tentar_apos: 0 });
      await db.estados.put({ ...registro, retrato: estado });
      return estado;
    });
  });
}

export type EnviarArmada = (item: Readonly<ItemOutbox>) => Promise<{ status: number; corpo: unknown }>;
export type ResultadoDrenagem = { estado: "VAZIA" | "OCUPADA" | "AGUARDAR" | "AUTENTICACAO" | "OUTRO_USUARIO" | "BLOQUEADA" | "CONFLITO"; enviados: number };
export async function drenarFilaLocal(db: BancoJurado, entrada: EscopoJurado, enviar: EnviarArmada): Promise<ResultadoDrenagem> {
  const escopo = escopoSchema.parse(entrada);
  if (typeof navigator === "undefined" || !navigator.locks) throw new ErroFilaLocal("Este navegador não oferece a proteção necessária para sincronizar. Use conexão segura e navegador atualizado.");
  const locks = navigator.locks;
  const sufixo = chaveCancha(escopo).join(":");
  const travaEdicao = `gestaocampeira:outbox:${sufixo}`;
  return locks.request(`gestaocampeira:sync:${sufixo}`, { ifAvailable: true }, async travaSync => {
    if (!travaSync) return { estado: "OCUPADA", enviados: 0 };
    let enviados = 0;
    for (;;) {
      // A trava de edição dura somente a seleção e a marcação persistente, nunca a rede.
      const preparacao = await locks.request(travaEdicao, { ifAvailable: true }, async trava => {
        if (!trava) return { tipo: "parar", estado: "OCUPADA" } as const;
        const fila = await listarFilaLocal(db, escopo);
        const item = fila[0];
        if (!item) return { tipo: "parar", estado: "VAZIA" } as const;
        if (item.usuario_id !== escopo.usuario_id) return { tipo: "parar", estado: "OUTRO_USUARIO" } as const;
        if (item.estado === "CONFLITO") return { tipo: "parar", estado: "CONFLITO" } as const;
        if (item.estado !== "PENDENTE") return { tipo: "parar", estado: "BLOQUEADA" } as const;
        if (fila.some(pendente => pendente.estado === "PENDENTE" && !pendente.cancelamento && (pendente.pode_desfazer_ate ?? 0) > Date.now())) return { tipo: "parar", estado: "AGUARDAR" } as const;
        if (!item.ordem || item.client_mutation_id !== item.julgamento.client_mutation_id || !julgamentoSchema.safeParse(item.julgamento).success) throw new ErroFilaLocal("A fila local contém uma armada inválida; preserve os dados para conferência.");
        if (item.cancelamento) {
          const cancelamento = cancelamentoSchema.safeParse(item.cancelamento);
          const intervalo = cancelamento.success ? Date.parse(cancelamento.data.ocorrido_no_dispositivo_em) - Date.parse(item.julgamento.occurred_at) : -1;
          if (!cancelamento.success || cancelamento.data.client_mutation_id === item.client_mutation_id || intervalo < 0 || intervalo > 5000 || item.pode_desfazer_ate !== Date.parse(item.julgamento.occurred_at) + 5000) throw new ErroFilaLocal("O desfazer local é inválido; preserve a fila para conferência.");
        }
        if (item.tentar_apos > Date.now()) return { tipo: "parar", estado: "AGUARDAR" } as const;
        const ordem = item.ordem;
        // Registros antigos sem o campo permanecem com histórico de envio desconhecido.
        if (item.primeiro_envio_iniciado_em === null) {
          const instante = new Date().toISOString();
          await db.transaction("rw", db.local_outbox, async () => {
            const atual = await db.local_outbox.get(ordem);
            if (!atual || atual.client_mutation_id !== item.client_mutation_id || atual.estado !== "PENDENTE" || atual.primeiro_envio_iniciado_em !== null) throw new ErroFilaLocal("A fila local mudou antes do envio.");
            await db.local_outbox.update(ordem, { primeiro_envio_iniciado_em: instante });
          });
          item.primeiro_envio_iniciado_em = instante;
        }
        return { tipo: "enviar", item, ordem } as const;
      });
      if (preparacao.tipo === "parar") return { estado: preparacao.estado, enviados };
      const { item, ordem } = preparacao;
      let resposta: { status: number; corpo: unknown } | undefined;
      try { resposta = await enviar(item); } catch { /* preserva a armada para reenvio */ }
      if (resposta?.status === 401 || resposta?.status === 403) return { estado: "AUTENTICACAO", enviados };
      const recebida = resposta;
      const aplicacao = await locks.request(travaEdicao, async () => db.transaction("rw", db.estados, db.local_outbox, async () => {
        const atual = await db.local_outbox.get(ordem);
        if (!atual || atual.client_mutation_id !== item.client_mutation_id || atual.estado !== "PENDENTE" || atual.primeiro_envio_iniciado_em !== item.primeiro_envio_iniciado_em || JSON.stringify(atual.julgamento) !== JSON.stringify(item.julgamento) || JSON.stringify(atual.cancelamento ?? null) !== JSON.stringify(item.cancelamento ?? null)) throw new ErroFilaLocal("A fila local mudou durante a sincronização; preserve os dados para conferência.");
        if (recebida?.status === 201) {
          const dados = item.cancelamento ? respostaCanceladaSchema.safeParse(recebida.corpo) : respostaSchema.safeParse(recebida.corpo);
          if (dados.success) {
            if (dados.data.conflito) {
              await db.local_outbox.update(ordem, { estado: "CONFLITO", mensagem: "O Hub registrou um conflito; solicite revisão da comissão.", conflito_detalhes: { julgamento_id: dados.data.julgamento_id, julgamento_ativo_id: dados.data.julgamento_ativo_id } });
              return "CONFLITO" as const;
            }
            await db.local_outbox.delete(ordem);
            if (!await db.local_outbox.where("[tenant_id+rodeio_id+cancha_id]").equals(chaveCancha(escopo)).count()) await db.estados.where("[tenant_id+rodeio_id+cancha_id]").equals(chaveCancha(escopo)).modify({ precisa_reconciliar: true });
            return "ENVIADO" as const;
          }
        }
        if (recebida && recebida.status >= 400 && recebida.status < 500 && recebida.status !== 408 && recebida.status !== 429) {
          await db.local_outbox.update(ordem, { estado: "BLOQUEADO", mensagem: "O Hub recusou a armada; preserve a fila e solicite conferência." });
          return "BLOQUEADA" as const;
        }
        const tentativas = item.tentativas + 1;
        await db.local_outbox.update(ordem, { tentativas, tentar_apos: Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(tentativas - 1, 6)), mensagem: "Aguardando conexão ou confirmação do Hub." });
        return "AGUARDAR" as const;
      }));
      if (aplicacao !== "ENVIADO") return { estado: aplicacao, enviados };
      enviados++;
    }
  });
}
