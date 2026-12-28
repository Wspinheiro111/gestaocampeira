import { type SQL, and, eq, inArray } from "drizzle-orm";
import { v7 } from "uuid";
import { parteDaEntidade, situacaoDoPagamento, valorQueRestou } from "@gestao-campeira/engines";
import { cobrancas_online, hub_authorities, inscricoes, rodeios, transacoes_financeiras, webhooks_gateway } from "@gestao-campeira/db";
import type { AvisoPagamento } from "../adapters/pagamento.js";
import { repetirTransacao } from "../db/transacao.js";
import type { Transacao } from "../inscricoes/equipe.js";
import type { Banco } from "../rodeios/mutacao.js";
import { anotarEntrada } from "../sync/entradas.js";
import { ESTORNO_DE_CREDITO } from "./por-conferir.js";
import { aplicarAvisoTeste, localizarTeste } from "./recebimento.js";
import type { Conclusao, Conta } from "./recebimento.js";

const ESTADO: Readonly<Record<string, string>> = { PENDENTE: "ainda não paga", PAGO: "já paga", CANCELADO: "cancelada", ESTORNADO: "estornada", CONVERTIDO_CREDITO: "convertida em crédito" };
const estado = (status: string) => ESTADO[status] ?? "em outra situação";

async function localizarTransacao(tx: Transacao, provider: string, aviso: AvisoPagamento) {
  const consulta = (filtro: SQL | undefined) => tx.select({ transacao: transacoes_financeiras, cobranca: cobrancas_online, rodeio: rodeios.status, autoridade: hub_authorities.device_id })
    .from(transacoes_financeiras).innerJoin(cobrancas_online, eq(cobrancas_online.transacao_id, transacoes_financeiras.id)).innerJoin(rodeios, eq(rodeios.id, transacoes_financeiras.rodeio_id))
    .leftJoin(hub_authorities, eq(hub_authorities.rodeio_id, transacoes_financeiras.rodeio_id)).where(and(filtro, eq(cobrancas_online.provider, provider)));
  if (!aviso.gateway_payment_id) return undefined;
  const [porPagamento] = await consulta(eq(transacoes_financeiras.gateway_payment_id, aviso.gateway_payment_id));
  if (porPagamento) return { ...porPagamento, parcelaIncerta: false };
  if (!aviso.referencia) return undefined;
  // O aviso pode chegar antes de a cobrança terminar de ser gravada; nesse caso vale a nossa referência.
  const [porReferencia] = await consulta(eq(transacoes_financeiras.id, aviso.referencia));
  if (porReferencia?.cobranca.forma !== "CARTAO_PARCELADO" || !porReferencia.transacao.inscricao_id) return porReferencia && { ...porReferencia, parcelaIncerta: false };
  // No cartão parcelado a referência é a do plano. Sem o número, supor a primeira parcela daria baixa na errada.
  const parcela = aviso.plano?.parcela;
  const [irma] = parcela ? await consulta(and(eq(transacoes_financeiras.inscricao_id, porReferencia.transacao.inscricao_id), eq(transacoes_financeiras.origem, "ONLINE"), eq(transacoes_financeiras.parcela_numero, parcela))) : [];
  return { ...(irma ?? porReferencia), parcelaIncerta: !irma };
}

type Localizada = NonNullable<Awaited<ReturnType<typeof localizarTransacao>>>;

/** Durante o rodeio só o Hub altera a inscrição; a nuvem registra o dinheiro e deixa a inclusão na prova para a secretaria. */
async function aplicarAviso(tx: Transacao, localizada: Localizada, aviso: AvisoPagamento, recebidoEm: string): Promise<Conclusao> {
  const { transacao, cobranca, rodeio, autoridade, parcelaIncerta } = localizada;
  if (!transacao.inscricao_id) throw new Error("Cobrança online sem inscrição.");
  const inscricaoId = transacao.inscricao_id;
  const daInscricao = eq(inscricoes.id, inscricaoId);
  const avisarHub = () => anotarEntrada(tx, { tenant_id: transacao.tenant_id, rodeio_id: transacao.rodeio_id, tipo: "PAGAMENTO", registro_id: inscricaoId, criado_em: recebidoEm });
  const encerrar = async () => { if (cobranca.status !== "ENCERRADA") await tx.update(cobrancas_online).set({ status: "ENCERRADA", reservada_ate: null, updated_at: recebidoEm }).where(eq(cobrancas_online.transacao_id, transacao.id)); };
  // A inscrição pode ter várias partes: o que vale é a soma do que entrou, relida depois de cada mudança.
  const recontar = async () => {
    const [inscricao] = await tx.select({ devido: inscricoes.valor_devido_centavos }).from(inscricoes).where(daInscricao);
    if (!inscricao) throw new Error("Inscrição da cobrança ausente.");
    const partes = await tx.select().from(transacoes_financeiras).where(and(eq(transacoes_financeiras.inscricao_id, inscricaoId), eq(transacoes_financeiras.tipo, "INSCRICAO")));
    return { ...situacaoDoPagamento(inscricao.devido, partes), devido: inscricao.devido, partes };
  };
  /** Devolver o que passou do crédito é o acerto esperado; mexer no dinheiro que virou crédito pede conferência. */
  const creditoContinuaCoberto = async () => {
    const { devido, partes } = await recontar();
    const [credito] = await tx.select({ valor: transacoes_financeiras.valor_bruto_centavos }).from(transacoes_financeiras).where(and(eq(transacoes_financeiras.inscricao_id, inscricaoId), eq(transacoes_financeiras.tipo, "CREDITO_CHUVA")));
    return credito !== undefined && valorQueRestou(devido, partes) >= credito.valor;
  };
  // Na página do Mercado Pago cada tentativa é um pagamento: desistir de uma não cancela a cobrança.
  if (aviso.sentido === "CANCELADO" && cobranca.provider === "MERCADO_PAGO" && transacao.gateway_payment_id !== aviso.gateway_payment_id) return { situacao: "IGNORADO", detalhe: "Tentativa de pagamento que não foi adiante." };
  if (aviso.sentido === "INFORMATIVO") return { situacao: "IGNORADO", detalhe: "Aviso sem efeito na inscrição." };
  if (parcelaIncerta) return { situacao: "CONFERIR", detalhe: "O provedor não informou a qual parcela do cartão o aviso se refere." };
  if (transacao.gateway_payment_id !== null && transacao.gateway_payment_id !== aviso.gateway_payment_id) return { situacao: "CONFERIR", detalhe: "O provedor tem outra cobrança para a mesma inscrição; confira se houve pagamento em dobro." };
  if (aviso.sentido === "REPASSE") return { situacao: "CONFERIR", detalhe: "O provedor não depositou a parte da entidade como previsto; confira o repasse no painel dele." };
  if (aviso.sentido === "CONFERIR") {
    // Devolução de só um pedaço: a cobrança continua paga e a tesouraria confere, mas o que voltou não pode virar crédito nem ser devolvido outra vez.
    const estornado_centavos = Math.min(aviso.estornado_centavos ?? 0, transacao.valor_bruto_centavos);
    // Só se devolve o que foi pago: se o aviso do pagamento se perdeu, ele é registrado agora, com as mesmas regras.
    if (transacao.status === "PENDENTE" && estornado_centavos > 0 && aviso.valor_centavos === transacao.valor_bruto_centavos) await aplicarAviso(tx, localizada, { ...aviso, sentido: "PAGO" }, recebidoEm);
    else if (transacao.status !== "PAGO" || aviso.valor_centavos !== transacao.valor_bruto_centavos || estornado_centavos < transacao.estornado_centavos || (estornado_centavos === transacao.estornado_centavos && (aviso.estornado_entidade_centavos ?? 0) <= transacao.estornado_entidade_centavos)) return { situacao: "CONFERIR", detalhe: "O provedor informou uma situação que exige conferência da tesouraria." };
    // O registro do pagamento, logo acima, pode ter mudado a parte da entidade.
    const [paga] = await tx.select({ entidade: transacoes_financeiras.valor_liquido_ctg_centavos }).from(transacoes_financeiras).where(eq(transacoes_financeiras.id, transacao.id));
    if (!paga) throw new Error("Cobrança online ausente.");
    const saiu = aviso.estornado_entidade_centavos ?? parteDaEntidade(paga.entidade, estornado_centavos, transacao.valor_bruto_centavos);
    const estornado_entidade_centavos = Math.max(transacao.estornado_entidade_centavos, Math.min(saiu, estornado_centavos, paga.entidade));
    await tx.update(transacoes_financeiras).set({ estornado_centavos, estornado_entidade_centavos }).where(eq(transacoes_financeiras.id, transacao.id));
    await avisarHub();
    return { situacao: "CONFERIR", detalhe: "Parte do pagamento foi devolvida pelo provedor; confira com quem pagou. A parte da entidade já saiu do saldo." };
  }

  if (aviso.sentido === "PAGO") {
    // O cartão é autorizado primeiro e só depois o provedor deposita: o segundo aviso diz que o dinheiro caiu.
    // O Mercado Pago diz o dia da queda no próprio pagamento; o fechamento conta o valor como a cair até lá.
    const disponivel_em = transacao.disponivel_em ?? (transacao.metodo === "CARTAO_CREDITO" ? aviso.disponivel_em ?? (aviso.disponivel ? recebidoEm : null) : null);
    if (transacao.status !== "PENDENTE" && transacao.status !== "PAGO") return { situacao: "CONFERIR", detalhe: `Pagamento recebido para uma cobrança ${estado(transacao.status)}.` };
    // Antes de qualquer mudança: um aviso com outro valor não prova nem o pagamento nem que o dinheiro caiu.
    if (aviso.valor_centavos !== transacao.valor_bruto_centavos) return { situacao: "CONFERIR", detalhe: "Valor recebido diferente do valor cobrado." };
    if (transacao.status === "PAGO" && disponivel_em !== transacao.disponivel_em) {
      await tx.update(transacoes_financeiras).set({ disponivel_em }).where(eq(transacoes_financeiras.id, transacao.id));
      await avisarHub();
      return { situacao: "APLICADO", detalhe: "Dinheiro do cartão liberado pelo provedor." };
    }
    if (transacao.status === "PAGO") return { situacao: "IGNORADO", detalhe: "Pagamento já registrado." };
    // Sem a divisão informada, o repasse da entidade é fixo e a diferença entre a taxa prevista e a real fica com a plataforma. No Mercado Pago é o contrário, e vale o que ele depositou.
    const recebido = Math.max(0, Math.min(aviso.liquido_centavos ?? transacao.valor_bruto_centavos - transacao.taxa_gateway_centavos, transacao.valor_bruto_centavos));
    const entidade = Math.min(aviso.divisao?.entidade_centavos ?? transacao.valor_liquido_ctg_centavos, recebido);
    await tx.update(transacoes_financeiras).set({ status: "PAGO", gateway_payment_id: aviso.gateway_payment_id, taxa_gateway_centavos: transacao.valor_bruto_centavos - recebido, taxa_plataforma_centavos: recebido - entidade, valor_liquido_ctg_centavos: entidade, disponivel_em }).where(eq(transacoes_financeiras.id, transacao.id));
    await encerrar();
    await avisarHub();
    // O fechamento financeiro lista o valor como devolução devida até o estorno chegar.
    if (rodeio !== "INSCRICOES_ABERTAS" && rodeio !== "EM_ANDAMENTO") return { situacao: "APLICADO", detalhe: "Pagamento recebido depois do encerramento do rodeio; a inscrição não entra na prova." };
    if (autoridade) return { situacao: "AGUARDANDO_HUB", detalhe: "Pagamento recebido com o rodeio em andamento; a secretaria decide a inclusão na prova." };
    const { status, pagoCentavos, pagas, total } = await recontar();
    await tx.update(inscricoes).set({ status_pagamento: status, valor_pago_centavos: pagoCentavos, updated_at: recebidoEm }).where(and(daInscricao, inArray(inscricoes.status_pagamento, ["PENDENTE", "PARCIAL"])));
    return { situacao: "APLICADO", detalhe: status === "PAGO" ? "Inscrição paga." : `Parte paga: ${pagas} de ${total}.` };
  }

  if (aviso.sentido === "ESTORNADO") {
    if (transacao.status === "ESTORNADO") return { situacao: "IGNORADO", detalhe: "Estorno já registrado." };
    if (transacao.status !== "PAGO") return { situacao: "CONFERIR", detalhe: `Estorno informado para uma cobrança ${estado(transacao.status)}.` };
    if (aviso.valor_centavos !== transacao.valor_bruto_centavos) return { situacao: "CONFERIR", detalhe: "Valor estornado diferente do valor cobrado." };
    await tx.insert(transacoes_financeiras).values({
      id: v7(), client_mutation_id: v7(), tenant_id: transacao.tenant_id, rodeio_id: transacao.rodeio_id, inscricao_id: transacao.inscricao_id, tipo: "ESTORNO", origem: "ONLINE", metodo: transacao.metodo,
      valor_bruto_centavos: transacao.valor_bruto_centavos, taxa_plataforma_centavos: transacao.taxa_plataforma_centavos, taxa_gateway_centavos: transacao.taxa_gateway_centavos, valor_liquido_ctg_centavos: transacao.valor_liquido_ctg_centavos,
      gateway_payment_id: `${transacao.gateway_payment_id}:estorno`, status: "PAGO", created_at: recebidoEm,
    });
    await tx.update(transacoes_financeiras).set({ status: "ESTORNADO" }).where(eq(transacoes_financeiras.id, transacao.id));
    await avisarHub();
    const [inscricao] = await tx.select({ status: inscricoes.status_pagamento }).from(inscricoes).where(daInscricao);
    // O crédito já pode ter sido usado: a inscrição fica como está e a tesouraria acerta com quem recebeu o dinheiro de volta.
    if (inscricao?.status === "CONVERTIDO_CREDITO" && !await creditoContinuaCoberto()) return { situacao: "CONFERIR", detalhe: ESTORNO_DE_CREDITO };
    if (rodeio !== "INSCRICOES_ABERTAS" && rodeio !== "EM_ANDAMENTO") return { situacao: "APLICADO", detalhe: inscricao?.status === "PAGO"
      ? "Estorno de uma equipe que competiu, recebido depois do encerramento do rodeio." : inscricao?.status === "CONVERTIDO_CREDITO" ? "Excedente devolvido; o crédito da equipe continua coberto." : "Devolução do pagamento registrada." };
    if (autoridade) return { situacao: "AGUARDANDO_HUB", detalhe: "Estorno com o rodeio em andamento; a comissão decide a situação da equipe." };
    const { status, pagoCentavos } = await recontar();
    await tx.update(inscricoes).set({ status_pagamento: status === "PENDENTE" ? "ESTORNADO" : status, valor_pago_centavos: pagoCentavos, updated_at: recebidoEm }).where(daInscricao);
    return { situacao: "APLICADO", detalhe: status === "PENDENTE" ? "Inscrição estornada." : "Uma parte foi estornada; a inscrição voltou a ficar paga em parte." };
  }

  if (transacao.status === "CANCELADO") return { situacao: "IGNORADO", detalhe: "Cobrança já cancelada." };
  if (transacao.status !== "PENDENTE") return { situacao: "CONFERIR", detalhe: `Cancelamento informado para uma cobrança ${estado(transacao.status)}.` };
  await tx.update(transacoes_financeiras).set({ status: "CANCELADO", gateway_payment_id: aviso.gateway_payment_id }).where(eq(transacoes_financeiras.id, transacao.id));
  await encerrar();
  await avisarHub();
  if (autoridade) return { situacao: "AGUARDANDO_HUB", detalhe: "Cobrança cancelada com o rodeio em andamento." };
  // Uma parte cancelada não derruba as outras: a inscrição só cai quando nenhuma cobrança dela continua valendo.
  if ((await recontar()).partes.some(({ status }) => status !== "CANCELADO")) return { situacao: "APLICADO", detalhe: "Uma parte foi cancelada; as outras continuam valendo." };
  await tx.update(inscricoes).set({ status_pagamento: "CANCELADO", updated_at: recebidoEm }).where(and(daInscricao, eq(inscricoes.status_pagamento, "PENDENTE")));
  return { situacao: "APLICADO", detalhe: "Cobrança cancelada." };
}

export type Desfecho = Conclusao["situacao"] | "REPETIDO";
/** O provedor reenvia o que não teve resposta de sucesso: o mesmo evento não pode valer duas vezes. */
export const umaVez = (banco: Banco, provider: string, evento_id: string, aplicar: (tx: Transacao, recebidoEm: string) => Promise<Conclusao["situacao"]>) => repetirTransacao(() => banco.transaction(async (tx): Promise<Desfecho> => {
  const [anterior] = await tx.select({ id: webhooks_gateway.id }).from(webhooks_gateway).where(and(eq(webhooks_gateway.provider, provider), eq(webhooks_gateway.evento_id, evento_id)));
  return anterior ? "REPETIDO" : aplicar(tx, new Date().toISOString());
}));

/** `dona`: conta que respondeu pelo pagamento, quando o provedor cobra em nome do CTG. Lá a referência é escolhida por quem cobra: sem conferir a dona, um CTG daria baixa na inscrição de outro. */
export const registrarAviso = (banco: Banco, provider: string, aviso: AvisoPagamento, dona?: Conta): Promise<Desfecho> => umaVez(banco, provider, aviso.evento_id, async (tx, recebido_em) => {
  const encontrada = await localizarTransacao(tx, provider, aviso), localizada = dona && encontrada?.transacao.tenant_id !== dona.tenant_id ? undefined : encontrada;
  const achado = localizada ? undefined : await localizarTeste(tx, aviso), teste = achado?.conta.provider === provider && (!dona || achado.conta.tenant_id === dona.tenant_id) ? achado : undefined;
  // Na conta do próprio CTG passam vendas que não são daqui, como a da copa: nada delas é guardado.
  if (dona && !localizada && !teste) return "DESCONHECIDO";
  const conclusao: Conclusao = localizada ? await aplicarAviso(tx, localizada, aviso, recebido_em) : teste ? await aplicarAvisoTeste(tx, teste, aviso, recebido_em)
    : aviso.gateway_payment_id ? { situacao: "DESCONHECIDO", detalhe: "Cobrança não pertence a este sistema." } : { situacao: "IGNORADO", detalhe: "Aviso sem cobrança." };
  await tx.insert(webhooks_gateway).values({
    id: v7(), provider, evento_id: aviso.evento_id, tipo: aviso.tipo, gateway_payment_id: aviso.gateway_payment_id, transacao_id: localizada?.transacao.id ?? null, tenant_id: localizada?.transacao.tenant_id ?? null,
    rodeio_id: localizada?.transacao.rodeio_id ?? null, conta_id: teste?.conta.id ?? null, valor_centavos: aviso.valor_centavos, liquido_centavos: aviso.liquido_centavos, ...conclusao, recebido_em,
  });
  return conclusao.situacao;
});
