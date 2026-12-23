import { createHash } from "node:crypto";
import { count, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { cancelamentoLocalSchema, julgamentoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, hub_substituicoes, local_event_store, mutation_receipts, openDatabase, pre_inscricoes_fila, rodeios } from "@gestao-campeira/db";
import { resumoDoDesfazer, respostaDoDesfazer } from "../cancha/desfazer-offline.js";
import { resumoDoJulgamento } from "../cancha/julgamentos.js";
import type { Transacao } from "../inscricoes/equipe.js";
import type { Placar } from "../realtime/placar.js";
import { aplicarEvento, recusaDoEvento } from "./aplicar.js";
import type { EventoAplicado, EventoDoHub } from "./aplicar.js";
import { motivoDaRecusa } from "./bootstrap.js";
import { competidoresCitados } from "./cadastros.js";
import type { SnapshotRodeio } from "./contrato.js";
import { aplicarPagamento, ErroEntradas } from "./entradas.js";
import { ConflitoSnapshot, importarSnapshot } from "./importar.js";
import { paginaEventosSchema, recuperacaoSchema } from "./recuperacao.js";
import type { EventoGuardado, Recuperacao } from "./recuperacao.js";
import { conferirToken } from "./snapshot.js";
import { RECIBO_RECUPERADO } from "./troca-registro.js";

/*
 * Refaz, em um computador novo e vazio, o banco do Hub que se perdeu. Nada é copiado pronto: a carga do início entra como entrou no antigo
 * e cada evento é repetido pelas mesmas funções da operação, na ordem, conferindo o resultado. Ou o banco inteiro fica pronto, ou nada é gravado.
 */
type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const resultadoSchema = z.strictObject({ rodeio_id: uuidV7Schema, tenant_id: uuidV7Schema, eventos: z.number().int().nonnegative(), ultima_seq: z.number().int().nonnegative() });
type Resultado = z.infer<typeof resultadoSchema>;
class ErroRecuperacao extends Error { constructor(readonly status: 409 | 502 | 503, texto: string) { super(texto); } }
const comPrefilaSchema = z.object({ comando: z.object({ prefila_id: uuidV7Schema }) });

/** Quem o Hub cadastrou primeiro tem lá um identificador que a nuvem traduz. Os eventos falam a língua do Hub, então a carga precisa falar também. */
export function comIdentificadoresDoHub(carga: SnapshotRodeio, vinculos: Recuperacao["vinculos"], eventos: readonly EventoGuardado[]): SnapshotRodeio {
  const citados = new Set(eventos.flatMap(({ evento }) => [...competidoresCitados(evento.payload)]));
  const noHub = new Map(vinculos.filter(({ competidor_hub_id }) => citados.has(competidor_hub_id)).map(({ competidor_id, competidor_hub_id }) => [competidor_id, competidor_hub_id]));
  const traduzir = <T extends { competidor_id: string }>(linha: T): T => ({ ...linha, competidor_id: noHub.get(linha.competidor_id) ?? linha.competidor_id });
  return { ...carga, membros: carga.membros.map(traduzir), creditos: carga.creditos.map(traduzir), competidores: carga.competidores.map((pessoa) => ({ ...pessoa, id: noHub.get(pessoa.id) ?? pessoa.id })) };
}

/** Armada reenviada pelo tablet recebe a mesma resposta que o computador antigo daria. As demais solicitações só ficam marcadas como já gravadas. */
async function gravarRecibos(tx: Transacao, evento: EventoDoHub, aplicado: EventoAplicado): Promise<void> {
  const comum = { tenant_id: evento.tenant_id, created_at: evento.occurred_at };
  if (aplicado.tipo === "OUTRO" || !evento.cancha_id) {
    await tx.insert(mutation_receipts).values({ ...comum, client_mutation_id: evento.client_mutation_id, request_hash: `${RECIBO_RECUPERADO}${evento.event_type}`, result_json: "{}" });
    return;
  }
  const { id: _id, created_at: _criado, media_exibir_em: _exibir, ...pedido } = aplicado.julgamento, julgamento = julgamentoSchema.parse(pedido);
  await tx.insert(mutation_receipts).values({ ...comum, client_mutation_id: evento.client_mutation_id, request_hash: resumoDoJulgamento(evento.cancha_id, evento.actor_user_id, julgamento), result_json: JSON.stringify(aplicado.decisao) });
  if (aplicado.tipo === "JULGAMENTO") return;
  const { client_mutation_id, ocorrido_no_dispositivo_em } = aplicado.desfazer, cancelamento = cancelamentoLocalSchema.parse({ client_mutation_id, ocorrido_no_dispositivo_em });
  await tx.insert(mutation_receipts).values({ ...comum, client_mutation_id, request_hash: resumoDoDesfazer(evento.cancha_id, evento.actor_user_id, { julgamento, cancelamento }), result_json: JSON.stringify(respostaDoDesfazer(aplicado.decisao, aplicado.desfeito)) });
}

async function refazer(tx: Transacao, dados: Recuperacao, eventos: readonly EventoGuardado[]): Promise<Resultado> {
  const { tenant, rodeio } = dados.carga, escopo = { tenant_id: tenant.id, rodeio_id: rodeio.id };
  await importarSnapshot(tx, comIdentificadoresDoHub(dados.carga, dados.vinculos, eventos));
  for (const pagamento of dados.pagamentos) await aplicarPagamento(tx, escopo, pagamento.inscricao_id ?? "", pagamento);
  const prefilas = new Map(dados.prefilas.map((prefila) => [prefila.id, prefila])), trocas = [...dados.trocas];
  /** Cada troca entra no ponto da história em que aconteceu: os códigos SEC- dados depois dela dependem disso. */
  const registrarTrocas = async (antesDe: number) => {
    for (let proxima = trocas[0]; proxima && proxima.troca.ultima_seq < antesDe; proxima = trocas[0]) {
      await tx.insert(audit_logs).values(proxima.auditoria);
      await tx.insert(hub_substituicoes).values(proxima.troca);
      trocas.shift();
    }
  };
  for (const { evento, recebido_em } of eventos) {
    await registrarTrocas(evento.seq);
    const resgate = comPrefilaSchema.safeParse(evento.payload), prefila = resgate.success ? prefilas.get(resgate.data.comando.prefila_id) : undefined;
    if (prefila) { await tx.insert(pre_inscricoes_fila).values(prefila); prefilas.delete(prefila.id); }
    let aplicado: EventoAplicado;
    try { aplicado = await aplicarEvento(tx, evento, "HUB"); }
    catch (erro) {
      const recusa = recusaDoEvento(erro);
      if (recusa) throw new ErroRecuperacao(409, `O registro ${evento.seq} não pôde ser refeito: ${recusa.mensagem} Nada foi gravado neste computador.`);
      throw erro;
    }
    const { seq, payload, cancha_id = null, ...campos } = evento;
    await tx.insert(local_event_store).values({ ...campos, seq, cancha_id, payload_json: JSON.stringify(payload), sync_status: "SENT", attempts: 1, sent_at: recebido_em });
    await gravarRecibos(tx, evento, aplicado);
  }
  await registrarTrocas(Number.POSITIVE_INFINITY);
  if (prefilas.size) throw new ErroRecuperacao(409, "A nuvem tem um código de pré-fila usado sem a inscrição correspondente. Nada foi gravado neste computador.");
  return { ...escopo, eventos: eventos.length, ultima_seq: dados.ultima_seq };
}

export function registrarRecuperacaoHub(api: FastifyInstance, banco: Banco, placar: Placar, cloudUrl?: string, token?: string, deviceId?: string): void {
  async function pedir(caminho: string): Promise<unknown> {
    if (!cloudUrl || !token || !deviceId) throw new ErroRecuperacao(503, "Sincronização do Hub não configurada.");
    let resposta: Response;
    try { resposta = await fetch(new URL(`/api/v1/sync/recuperacao/${caminho}`, cloudUrl), { headers: { authorization: `Bearer ${token}`, "x-hub-device-id": deviceId }, redirect: "error", signal: AbortSignal.timeout(60_000) }); }
    catch { throw new ErroRecuperacao(503, "Não foi possível acessar a nuvem para recuperar o rodeio."); }
    if ([403, 404, 409].includes(resposta.status)) throw new ErroRecuperacao(409, await motivoDaRecusa(resposta));
    if (!resposta.ok) throw new ErroRecuperacao(502, "A nuvem não liberou a recuperação do rodeio.");
    try { return await resposta.json(); }
    catch { throw new ErroRecuperacao(503, "A conexão com a nuvem caiu durante a recuperação. Tente de novo."); }
  }

  async function baixar(rodeioId: string): Promise<{ dados: Recuperacao; eventos: EventoGuardado[] }> {
    const invalida = () => new ErroRecuperacao(502, "A recuperação recebida da nuvem é inválida.");
    const lida = recuperacaoSchema.safeParse(await pedir(rodeioId));
    if (!lida.success || lida.data.carga.rodeio.id !== rodeioId || lida.data.trocas.at(-1)?.troca.device_novo !== deviceId) throw invalida();
    const dados = lida.data, eventos: EventoGuardado[] = [];
    while (eventos.length < dados.eventos) {
      const anterior = eventos.at(-1)?.evento.seq ?? 0, pagina = paginaEventosSchema.safeParse(await pedir(`${rodeioId}/eventos?desde=${anterior}`));
      if (!pagina.success || !pagina.data.eventos.length) throw invalida();
      eventos.push(...pagina.data.eventos);
    }
    if (eventos.length !== dados.eventos || (eventos.at(-1)?.evento.seq ?? 0) !== dados.ultima_seq
      || eventos.some(({ evento }, i) => evento.rodeio_id !== rodeioId || evento.tenant_id !== dados.carga.tenant.id || evento.seq <= (eventos[i - 1]?.evento.seq ?? 0))) throw invalida();
    return { dados, eventos };
  }

  api.post("/api/v1/sync/recuperar/:rodeioId", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!cloudUrl || !token || !deviceId) return reply.code(503).send({ erro: "Sincronização do Hub não configurada." });
    if (!conferirToken(request.headers.authorization, token)) return reply.code(401).send({ erro: "Credencial de sincronização inválida." });
    const params = z.strictObject({ rodeioId: uuidV7Schema }).safeParse(request.params), corpo = z.strictObject({ client_mutation_id: uuidV7Schema }).safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira os dados da recuperação." });
    const { rodeioId } = params.data, { client_mutation_id } = corpo.data;
    const request_hash = createHash("sha256").update(JSON.stringify(["recuperar", rodeioId])).digest("hex");
    /** Repetir o pedido depois de pronto só devolve o resultado; um banco com qualquer outra coisa nunca é tocado. */
    async function conferirVazio(tx: Pick<Transacao, "select">): Promise<Resultado | null> {
      const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
      if (recibo) {
        if (recibo.request_hash !== request_hash) throw new ErroRecuperacao(409, "Identificador da solicitação já utilizado.");
        return resultadoSchema.parse(JSON.parse(recibo.result_json));
      }
      const [rodeiosAqui] = await tx.select({ total: count() }).from(rodeios), [eventosAqui] = await tx.select({ total: count() }).from(local_event_store);
      if (rodeiosAqui?.total || eventosAqui?.total) throw new ErroRecuperacao(409, "Este computador já tem um rodeio gravado. A recuperação só entra em um banco novo e vazio.");
      return null;
    }
    try {
      const pronto = await conferirVazio(banco);
      if (pronto) return reply.header("cache-control", "no-store").send(pronto);
      const { dados, eventos } = await baixar(rodeioId);
      const resultado = await banco.transaction(async (tx) => {
        const outro = await conferirVazio(tx);
        if (outro) return outro;
        const refeito = await refazer(tx, dados, eventos);
        await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id: refeito.tenant_id, request_hash, result_json: JSON.stringify(refeito), created_at: new Date().toISOString() });
        return refeito;
      });
      await placar.restaurar();
      return reply.header("cache-control", "no-store").send(resultado);
    } catch (erro) {
      if (erro instanceof ErroRecuperacao) return reply.code(erro.status).send({ erro: erro.message });
      if (erro instanceof ConflitoSnapshot || erro instanceof ErroEntradas) return reply.code(409).send({ erro: `${erro.message} Nada foi gravado neste computador.` });
      throw erro;
    }
  });
}
