import type { IncomingHttpHeaders } from "node:http";
import { and, asc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { cobrancas_online, cobrancas_teste, contas_recebimento, credenciais_recebimento, transacoes_financeiras } from "@gestao-campeira/db";
import { acharProvedor } from "../adapters/index.js";
import type { MercadoPago, Pagamentos } from "../adapters/index.js";
import { traduzirPagamento } from "../adapters/mercado-pago.js";
import type { PagamentoMercadoPago } from "../adapters/mercado-pago.js";
import { NaoEncontrado } from "../adapters/mercado-pago-chamada.js";
import { AutorizacaoRecusada, FalhaProvedor } from "../adapters/pagamento.js";
import { repetirTransacao } from "../db/transacao.js";
import type { Banco } from "../rodeios/mutacao.js";
import { registrarAviso } from "./avisos.js";
import type { Desfecho } from "./avisos.js";
import { comAcesso, contasComAutorizacao, FOLGA_RENOVACAO_MS, renovarCredencial } from "./credenciais.js";
import type { Conta } from "./recebimento.js";

const CONFERENCIA_MS = 5 * 60_000, RENOVACAO_MS = 3_600_000;
/** Consultas por rodada. As cobranças se revezam: a consultada vai para o fim da fila. */
const POR_RODADA = 50;

function registrarPagamento(banco: Banco, { teste }: MercadoPago, conta: Conta, pagamento: PagamentoMercadoPago): Promise<Desfecho> {
  // Pagamento de teste não quita inscrição de verdade. O contrário não se cobra: o ambiente de testes deles nem sempre se declara.
  if (!teste && pagamento.live_mode === false) return Promise.resolve("DESCONHECIDO");
  // O pagamento lido tem de ser da conta que respondeu por ele.
  if (pagamento.collector_id !== null && pagamento.collector_id !== conta.carteira) return Promise.resolve("DESCONHECIDO");
  return registrarAviso(banco, "MERCADO_PAGO", traduzirPagamento(pagamento), conta);
}

export async function receberNotificacao(banco: Banco, mercadoPago: MercadoPago, cabecalhos: IncomingHttpHeaders, consulta: unknown, corpo: Buffer): Promise<{ situacao: Desfecho; tipo: string }> {
  const aviso = mercadoPago.ligacao.lerNotificacao(cabecalhos, consulta, corpo);
  if (aviso.tipo === "OUTRA") return { situacao: "IGNORADO", tipo: aviso.tipo };
  const contas = await contasComAutorizacao(banco, { carteira: aviso.conta });
  if (aviso.tipo === "DESLIGADA") {
    // O número da conta não faz parte do que é assinado: quem confirma o desligamento é o próprio Mercado Pago, recusando a autorização.
    for (const { id } of contas) await comAcesso(banco, mercadoPago, id, (acesso) => mercadoPago.ligacao.lerEmail(acesso)).catch((erro: unknown) => { if (!(erro instanceof AutorizacaoRecusada)) throw erro; });
    return { situacao: contas.length ? "APLICADO" : "IGNORADO", tipo: aviso.tipo };
  }
  let falha: AutorizacaoRecusada | null = null;
  for (const conta of contas) {
    try {
      const situacao = await registrarPagamento(banco, mercadoPago, conta, await comAcesso(banco, mercadoPago, conta.id, (acesso) => mercadoPago.consulta.ler(acesso, aviso.pagamento)));
      // O mesmo número pode ter servido a outra entidade daqui, com cobranças ainda abertas.
      if (situacao !== "DESCONHECIDO") return { situacao, tipo: aviso.tipo };
    } catch (erro) {
      if (erro instanceof NaoEncontrado) continue;
      if (!(erro instanceof AutorizacaoRecusada)) throw erro;
      falha = erro;
    }
  }
  if (falha) throw falha;
  return { situacao: "DESCONHECIDO", tipo: aviso.tipo };
}

/** Vencer não prova que ninguém pagou: a cobrança só sai da conferência depois de uma consulta concluída com o prazo já encerrado. */
const porConferir = ({ conferida_em, vence_em }: typeof cobrancas_online | typeof cobrancas_teste) => or(isNull(conferida_em), lt(conferida_em, sql`date(${vence_em}, '+2 days')`));
/** As que ainda podem ser pagas passam na frente das vencidas que esperam resposta. */
const naOrdem = ({ vence_em, updated_at }: typeof cobrancas_online | typeof cobrancas_teste) => [asc(sql`${vence_em} < date('now', '-1 day')`), asc(updated_at)];

/** Pergunta ao Mercado Pago pelas cobranças ainda abertas. O dinheiro que entrou não pode depender só de o aviso ter chegado. */
export async function conferirAbertas(banco: Banco, mercadoPago: MercadoPago, aoFalhar: (motivo: string) => void, parada?: AbortSignal): Promise<void> {
  const inscricoes = await banco.select({ referencia: cobrancas_online.transacao_id, tenantId: cobrancas_online.tenant_id }).from(cobrancas_online).innerJoin(transacoes_financeiras, eq(transacoes_financeiras.id, cobrancas_online.transacao_id))
    .where(and(eq(cobrancas_online.provider, "MERCADO_PAGO"), eq(cobrancas_online.status, "ABERTA"), eq(transacoes_financeiras.status, "PENDENTE"), porConferir(cobrancas_online))).orderBy(...naOrdem(cobrancas_online)).limit(POR_RODADA);
  const testes = await banco.select({ referencia: cobrancas_teste.id, tenantId: contas_recebimento.tenant_id }).from(cobrancas_teste).innerJoin(contas_recebimento, eq(contas_recebimento.id, cobrancas_teste.conta_id))
    .where(and(eq(contas_recebimento.provider, "MERCADO_PAGO"), eq(cobrancas_teste.status, "ABERTA"), porConferir(cobrancas_teste))).orderBy(...naOrdem(cobrancas_teste)).limit(POR_RODADA);
  const contasDe = new Map<string, Conta[]>();
  for (const { referencia, tenantId } of [...testes, ...inscricoes]) {
    if (parada?.aborted) return;
    const inicio = new Date().toISOString();
    let concluida = false;
    try {
      const contas = contasDe.get(tenantId) ?? await contasComAutorizacao(banco, { tenantId });
      contasDe.set(tenantId, contas);
      // O CTG pode ter trocado de conta com cobranças ainda abertas na anterior.
      for (const conta of contas) {
        const pagamentos = await comAcesso(banco, mercadoPago, conta.id, (acesso) => mercadoPago.consulta.procurar(acesso, referencia));
        const decididos = pagamentos.filter(({ status }) => status !== "pending" && status !== "in_process");
        for (const pagamento of decididos) await registrarPagamento(banco, mercadoPago, conta, pagamento);
        concluida = decididos.length === pagamentos.length;
        if (pagamentos.length) break;
      }
      // Conta que precisa ser ligada de novo não respondeu: o pagamento pode estar nela.
      if (concluida) concluida = !(await temContaSemResposta(banco, tenantId));
    } catch (erro) {
      if (!(erro instanceof FalhaProvedor)) throw erro;
      concluida = false;
      aoFalhar(erro.message);
      if (erro instanceof AutorizacaoRecusada) contasDe.delete(tenantId);
    }
    const marca = { updated_at: new Date().toISOString(), ...(concluida ? { conferida_em: inicio } : {}) };
    await repetirTransacao(() => banco.update(cobrancas_online).set(marca).where(and(eq(cobrancas_online.transacao_id, referencia), eq(cobrancas_online.status, "ABERTA"))));
    await repetirTransacao(() => banco.update(cobrancas_teste).set(marca).where(and(eq(cobrancas_teste.id, referencia), eq(cobrancas_teste.status, "ABERTA"))));
  }
}

async function temContaSemResposta(banco: Banco, tenantId: string): Promise<boolean> {
  const [conta] = await banco.select({ id: contas_recebimento.id }).from(contas_recebimento).innerJoin(credenciais_recebimento, eq(credenciais_recebimento.conta_id, contas_recebimento.id))
    .where(and(eq(contas_recebimento.tenant_id, tenantId), ne(credenciais_recebimento.situacao, "VALIDA"))).limit(1);
  return conta !== undefined;
}

/** Renova com folga as autorizações das contas em uso. */
export async function renovarVencendo(banco: Banco, mercadoPago: MercadoPago, aoFalhar: (motivo: string) => void): Promise<void> {
  const vencendo = await banco.select({ id: credenciais_recebimento.conta_id }).from(credenciais_recebimento).where(and(eq(credenciais_recebimento.situacao, "VALIDA"), lt(credenciais_recebimento.expira_em, new Date(Date.now() + FOLGA_RENOVACAO_MS).toISOString()),
    inArray(credenciais_recebimento.conta_id, banco.select({ id: contas_recebimento.id }).from(contas_recebimento).where(eq(contas_recebimento.vigente, 1)))));
  for (const { id } of vencendo) {
    try { await renovarCredencial(banco, mercadoPago, id); }
    catch (erro) { if (!(erro instanceof FalhaProvedor)) throw erro; aoFalhar(erro.message); }
  }
}

export function acompanharMercadoPago(api: FastifyInstance, banco: Banco, pagamentos: Pagamentos | undefined): void {
  const mercadoPago = acharProvedor(pagamentos, "MERCADO_PAGO")?.mercadoPago;
  if (!mercadoPago) return;
  const parada = new AbortController(), aoFalhar = (motivo: string) => { api.log.warn({ motivo }, "Conferência no Mercado Pago não terminou"); };
  function repetir(tarefa: () => Promise<void>, intervalo: number) {
    let emCurso: Promise<void> | null = null;
    const rodar = () => { if (!emCurso && !parada.signal.aborted) emCurso = tarefa().catch(() => { api.log.error("Falha ao conferir o Mercado Pago"); }).finally(() => { emCurso = null; }); };
    const relogio = setInterval(rodar, intervalo);
    relogio.unref();
    return { rodar, parar: async () => { clearInterval(relogio); await emCurso; } };
  }
  const tarefas = [repetir(() => conferirAbertas(banco, mercadoPago, aoFalhar, parada.signal), CONFERENCIA_MS), repetir(() => renovarVencendo(banco, mercadoPago, aoFalhar), RENOVACAO_MS)];
  api.addHook("onReady", () => { for (const { rodar } of tarefas) rodar(); });
  api.addHook("preClose", async () => { parada.abort(); await Promise.all(tarefas.map(({ parar }) => parar())); });
}
