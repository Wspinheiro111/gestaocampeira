import { and, asc, eq, max, ne, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { computadorParqueSchema, trocarHubSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { ComputadorParque } from "@gestao-campeira/contracts";
import { audit_logs, computadores_parque, hub_authorities, hub_cargas, hub_eventos, hub_substituicoes, hub_sync_receipts, inscricoes, rodeios, usuarios } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { maiorCodigo } from "../inscricoes/equipe.js";
import { lerReservas, restaNoParque } from "../parque/computadores.js";
import { ErroCadastro, PAPEIS_CADASTRO, registrarMutacao } from "../rodeios/mutacao.js";
import type { Banco, Transacao } from "../rodeios/mutacao.js";
import { autoridadeDoRodeio, guardarCarga } from "./carga.js";
import { lerCargaGuardada } from "./contrato.js";
import { montarSnapshot } from "./snapshot.js";

/*
 * Troca do computador do parque, pedida por quem dirige o rodeio quando o antigo se perdeu. A nuvem passa a autoridade para o novo,
 * que refaz o banco com a carga do início e os eventos guardados. O antigo deixa de ser aceito, e o que ele não tinha enviado está perdido:
 * por isso a pessoa vê até onde a nuvem recebeu e confirma aquele número.
 */
type Escopo = { tenant_id: string; rodeio_id: string };
/** Folga de pelo menos 500 números: ninguém inscreve mais que isso no balcão enquanto a internet está fora. */
const pisoDeCodigo = (maior: number) => (Math.floor((maior + 500) / 1000) + 1) * 1000;

export async function recebidos(tx: Transacao, { tenant_id, rodeio_id }: Escopo): Promise<{ total: number; ultima_seq: number; em: string | null }> {
  const doRodeio = and(eq(hub_sync_receipts.rodeio_id, rodeio_id), eq(hub_sync_receipts.tenant_id, tenant_id));
  const [ultimo] = await tx.select({ seq: max(hub_sync_receipts.hub_seq), em: max(hub_sync_receipts.received_at) }).from(hub_sync_receipts).where(doRodeio);
  return { total: await tx.$count(hub_sync_receipts, doRodeio), ultima_seq: ultimo?.seq ?? 0, em: ultimo?.em ?? null };
}

/** O que falta para outro computador poder refazer este rodeio. Nulo quando não falta nada. */
export async function impedimento(tx: Transacao, escopo: Escopo, situacao: string, total: number): Promise<string | null> {
  const { rodeio_id } = escopo;
  if (!["EM_ANDAMENTO", "ENCERRADO", "CANCELADO_CHUVA"].includes(situacao)) return "O rodeio não está em operação.";
  const [carga] = await tx.select({ snapshot_json: hub_cargas.snapshot_json }).from(hub_cargas).where(eq(hub_cargas.rodeio_id, rodeio_id));
  // Nada chegou ainda: a carga pode ser feita na hora, igual à que o computador antigo levou.
  if (!carga && total === 0 && situacao === "EM_ANDAMENTO") return null;
  if (carga && await tx.$count(hub_eventos, eq(hub_eventos.rodeio_id, rodeio_id)) === total) {
    // A troca não tem volta: só vale assinar o que o computador novo vai conseguir usar.
    return lerCargaGuardada(carga.snapshot_json) ? null : "A nuvem guardou a cópia deste rodeio, mas não consegue lê-la. Não troque de computador: recupere o banco do antigo e procure o suporte.";
  }
  if (situacao !== "EM_ANDAMENTO") {
    if (!await restaNoParque(tx, rodeio_id)) return "O rodeio terminou, o caixa foi fechado e os prêmios foram pagos. Não resta nada para um computador do parque fazer.";
  }
  return "A nuvem não tem a cópia completa deste rodeio, porque ele começou antes de essa proteção existir. Recupere o banco do computador antigo.";
}

async function ver(tx: Transacao, escopo: Escopo, instalacao: boolean): Promise<ComputadorParque | null> {
  const { tenant_id, rodeio_id } = escopo;
  const [rodeio] = await tx.select({ status: rodeios.status }).from(rodeios).where(and(eq(rodeios.id, rodeio_id), eq(rodeios.tenant_id, tenant_id)));
  if (!rodeio) return null;
  const autoridade = await autoridadeDoRodeio(tx, tenant_id, rodeio_id), { total, ultima_seq, em } = await recebidos(tx, escopo);
  const outros = autoridade ? await tx.select({ nome: rodeios.nome }).from(hub_authorities).innerJoin(rodeios, eq(rodeios.id, hub_authorities.rodeio_id))
    .where(and(eq(hub_authorities.tenant_id, tenant_id), eq(hub_authorities.device_id, autoridade.device_id), ne(hub_authorities.rodeio_id, rodeio_id), eq(rodeios.status, "EM_ANDAMENTO"))).orderBy(asc(rodeios.nome)) : [];
  const [instalado] = autoridade ? await tx.select({ nome: computadores_parque.nome }).from(computadores_parque).where(and(eq(computadores_parque.device_id, autoridade.device_id), eq(computadores_parque.tenant_id, tenant_id))) : [];
  const trocas = await tx.select({ device_anterior: hub_substituicoes.device_anterior, device_novo: hub_substituicoes.device_novo, ultima_seq: hub_substituicoes.ultima_seq, criado_em: hub_substituicoes.criado_em, motivo: audit_logs.motivo, por: usuarios.nome })
    .from(hub_substituicoes).innerJoin(audit_logs, eq(audit_logs.id, hub_substituicoes.audit_log_id)).innerJoin(usuarios, eq(usuarios.id, audit_logs.usuario_id))
    .where(and(eq(hub_substituicoes.rodeio_id, rodeio_id), eq(hub_substituicoes.tenant_id, tenant_id))).orderBy(asc(hub_substituicoes.criado_em));
  return computadorParqueSchema.parse({
    atual: autoridade ? { device_id: autoridade.device_id, nome: instalado?.nome ?? null, assumiu_em: trocas.at(-1)?.criado_em ?? autoridade.claimed_at, ultima_seq, ultimo_registro_em: em } : null,
    impedimento: autoridade ? await impedimento(tx, escopo, rodeio.status, total) : "Nenhum computador assumiu este rodeio ainda. Carregue o rodeio direto no computador novo.",
    outros_rodeios: outros.map(({ nome }) => nome), trocas, instalacao, reservas: await lerReservas(tx, tenant_id),
  });
}

/** `instalacao`: a nuvem instala computador com código, e a tela oferece os reservas em vez de pedir configuração à mão. */
export function registrarTrocaDeHub(api: FastifyInstance, banco: Banco, instalacao: boolean): void {
  api.get("/api/v1/rodeios/:id/hub", async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    const sessao = await exigirSessao(banco, request, PAPEIS_CADASTRO, params.data.id);
    const dados = await banco.transaction((tx) => ver(tx, { tenant_id: sessao.tenantId, rodeio_id: params.data.id }, instalacao));
    if (!dados) return reply.code(404).send({ erro: "Rodeio não encontrado." });
    return reply.header("cache-control", "no-store").send(dados);
  });

  registrarMutacao(api, banco, {
    caminho: "trocar-hub", acao: "TROCAR_HUB", codigo: 200, corpo: trocarHubSchema, resultado: computadorParqueSchema, situacoes: null, tentativas: 5,
    aplicar: async ({ tx, tenantId, rodeioId, actorId, agora }, entrada) => {
      const escopo = { tenant_id: tenantId, rodeio_id: rodeioId }, { device_novo, ultima_seq, motivo } = entrada;
      const antes = await ver(tx, escopo, instalacao);
      if (!antes) throw new ErroCadastro(404, "Rodeio não encontrado.");
      if (!antes.atual || antes.impedimento) throw new ErroCadastro(409, antes.impedimento ?? "Nenhum computador assumiu este rodeio ainda.");
      const device_anterior = antes.atual.device_id;
      if (antes.atual.ultima_seq !== ultima_seq) throw new ErroCadastro(409, "Chegaram registros novos do computador atual enquanto você conferia. Ele ainda está funcionando: confira de novo antes de trocar.");
      const [usado] = await tx.select({ device: hub_authorities.device_id }).from(hub_authorities).where(eq(hub_authorities.device_id, device_novo)).limit(1);
      const [trocado] = await tx.select({ device: hub_substituicoes.device_novo }).from(hub_substituicoes).where(or(eq(hub_substituicoes.device_novo, device_novo), eq(hub_substituicoes.device_anterior, device_novo))).limit(1);
      if (usado || trocado) throw new ErroCadastro(409, "Esta identificação já foi usada por outro computador. Gere uma nova para o computador que vai entrar.");
      const [instalado] = await tx.select({ tenant_id: computadores_parque.tenant_id, retirado_em: computadores_parque.retirado_em }).from(computadores_parque).where(eq(computadores_parque.device_id, device_novo));
      if (instalado && (instalado.tenant_id !== tenantId || instalado.retirado_em)) throw new ErroCadastro(409, "Este computador não está mais disponível. Escolha outro reserva ou instale um agora.");

      const [carga] = await tx.select({ rodeio_id: hub_cargas.rodeio_id }).from(hub_cargas).where(eq(hub_cargas.rodeio_id, rodeioId));
      if (!carga) {
        const snapshot = await montarSnapshot(tx, tenantId, rodeioId);
        if (!snapshot) throw new ErroCadastro(409, "A entidade está inativa.");
        await guardarCarga(tx, device_anterior, snapshot);
      }
      const codigos = await tx.select({ codigo: inscricoes.codigo_formacao }).from(inscricoes).where(and(eq(inscricoes.rodeio_id, rodeioId), eq(inscricoes.tenant_id, tenantId)));
      const audit_log_id = v7(), piso_codigo = pisoDeCodigo(maiorCodigo("SEC", codigos.map(({ codigo }) => codigo)));
      await tx.insert(audit_logs).values({ id: audit_log_id, ...escopo, entidade_alvo: "rodeios", registro_id: rodeioId, acao: "TROCAR_HUB", usuario_id: actorId, pin_verificado: 0,
        valor_anterior_json: JSON.stringify({ device_id: device_anterior }), valor_novo_json: JSON.stringify({ device_id: device_novo, ultima_seq, piso_codigo }), motivo, device_id: null, created_at: agora });
      await tx.insert(hub_substituicoes).values({ device_novo, ...escopo, device_anterior, ultima_seq, piso_codigo, audit_log_id, criado_em: agora });
      await tx.update(hub_authorities).set({ device_id: device_novo }).where(eq(hub_authorities.rodeio_id, rodeioId));
      const depois = await ver(tx, escopo, instalacao);
      if (!depois) throw new Error("Rodeio ausente depois da troca do Hub.");
      return depois;
    },
  });
}
