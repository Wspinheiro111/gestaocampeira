import { and, asc, desc, eq, max } from "drizzle-orm";
import { fechamentoFinanceiroSchema, lancamentoFinanceiroSchema, modeloCobrancaSchema } from "@gestao-campeira/contracts";
import type { FechamentoFinanceiro, LancamentoFinanceiro } from "@gestao-campeira/contracts";
import { consolidarFechamento, efeitoNoSaldo, pagamentoSemProva, rodeioEmCurso, situacaoDoPagamento, valorQueRestou } from "@gestao-campeira/engines";
import { audit_logs, hub_sync_receipts, inscricoes, modalidades, openDatabase, premiacoes_homologadas, rodeios, sessoes_caixa, tenants, transacoes_financeiras, usuarios, webhooks_gateway } from "@gestao-campeira/db";
import type { ErpWebhookAdapter } from "../adapters/erp.js";
import { conferirTurno } from "../caixa/turno.js";
import { estornosMantidos } from "../inscricoes/online.js";
import { plural } from "./creditos.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Aviso = FechamentoFinanceiro["avisos"][number];
export type LancamentoDoRodeio = LancamentoFinanceiro & { id: string; criado_em: string; sessao_caixa_id: string | null; inscricao_id: string | null; inscricao: string | null; modalidade: string | null; efeito_centavos: number };
export const ACAO_ERP = "ENVIAR_FECHAMENTO_ERP", ACAO_CONFERENCIA = "CONFERIR_AVISO_PAGAMENTO";

/** O que os totais sozinhos não contam: dinheiro parado, devolução devida e caixa por conferir. */
function levantarAvisos({ status, lancamentos, pagamentos, mantidas, doProvedor, turnos, premiosAbertos }: {
  /** Só das inscrições com dinheiro da internet: quanto falta e quanto passou do que era devido. */
  pagamentos: ReadonlyMap<string, { faltaCentavos: number; aMaisCentavos: number }>;
  status: string; lancamentos: readonly LancamentoDoRodeio[]; mantidas: ReadonlySet<string>; doProvedor: readonly { id: string; transacao_id: string | null; valor_centavos: number | null; detalhe: string }[];
  turnos: FechamentoFinanceiro["turnos"]; premiosAbertos: readonly { valor_centavos: number; inscricao: string }[];
}): Aviso[] {
  const avisos: Aviso[] = [];
  const somar = (valores: readonly number[]) => valores.reduce((soma, valor) => soma + valor, 0);
  // Quem pagou em partes tem vários lançamentos: a equipe conta uma vez só.
  const codigos = (itens: readonly LancamentoDoRodeio[]) => [...new Set(itens.flatMap(({ inscricao }) => inscricao ? [inscricao] : []))];
  const avisar = (codigo: Aviso["codigo"], exige_acao: boolean, itens: readonly LancamentoDoRodeio[], mensagem: string) => {
    if (itens.length) avisos.push({ codigo, exige_acao, mensagem, valor_centavos: somar(itens.map((item) => item.valor_liquido_ctg_centavos)), inscricoes: codigos(itens), aviso_provedor_id: null });
  };
  const semDecisao = lancamentos.filter((item) => pagamentoSemProva(item, status) === "SEM_DECISAO"), aDevolver = lancamentos.filter((item) => pagamentoSemProva(item, status) === "A_DEVOLVER");
  avisar("PAGAMENTO_SEM_DECISAO", true, semDecisao, `${plural(semDecisao.length, "pagamento online espera", "pagamentos online esperam")} a secretaria incluir a equipe na prova ou marcar para devolução.`);
  avisar("PAGAMENTO_A_DEVOLVER", true, aDevolver, `${plural(aDevolver.length, "pagamento online de quem não participou espera", "pagamentos online de quem não participou esperam")} devolução no painel do provedor. O valor é a parte da entidade; quem pagou recebe o total cobrado.`);

  const naProva = lancamentos.filter((item) => item.origem === "ONLINE" && item.tipo === "INSCRICAO" && item.status === "ESTORNADO" && item.status_inscricao === "PAGO" && (pagamentos.get(item.inscricao_id ?? "")?.faltaCentavos ?? 0) > 0);
  const indecisos = naProva.filter(({ id }) => rodeioEmCurso(status) && !mantidas.has(id)), competiram = naProva.filter((item) => !indecisos.includes(item));
  avisar("ESTORNO_SEM_DECISAO", true, indecisos, `${plural(codigos(indecisos).length, "equipe teve", "equipes tiveram")} o pagamento estornado e a comissão ainda não decidiu se continua na prova.`);
  avisar("ESTORNO_EQUIPE_COMPETIU", false, competiram, `${plural(codigos(competiram).length, "equipe consta como paga e teve", "equipes constam como pagas e tiveram")} o pagamento estornado. O valor já está fora do saldo.`);
  const aMais = lancamentos.filter((item) => item.origem === "ONLINE" && item.status === "PAGO" && (pagamentos.get(item.inscricao_id ?? "")?.aMaisCentavos ?? 0) > 0);
  const equipesAMais = [...new Set(aMais.map(({ inscricao_id }) => inscricao_id ?? ""))];
  if (aMais.length) avisos.push({ codigo: "PAGAMENTO_A_MAIS", exige_acao: true, mensagem: `${plural(equipesAMais.length, "equipe pagou", "equipes pagaram")} mais do que o preço da inscrição ou do que virou crédito, porque uma parte da internet entrou depois. Devolva o excedente.`,
    valor_centavos: somar(equipesAMais.map((id) => pagamentos.get(id)?.aMaisCentavos ?? 0)), inscricoes: codigos(aMais), aviso_provedor_id: null });
  for (const { id: aviso_provedor_id, transacao_id, valor_centavos, detalhe } of doProvedor) {
    const codigo = lancamentos.find((item) => item.id === transacao_id)?.inscricao;
    avisos.push({ codigo: "PROVEDOR_CONFERIR", exige_acao: true, mensagem: `Aviso do provedor de pagamento: ${detalhe}`, valor_centavos, inscricoes: codigo ? [codigo] : [], aviso_provedor_id });
  }

  if (premiosAbertos.length) avisos.push({ codigo: "PREMIO_A_PAGAR", exige_acao: true, mensagem: `${plural(premiosAbertos.length, "prêmio assinado ainda não foi pago", "prêmios assinados ainda não foram pagos")}.`, valor_centavos: somar(premiosAbertos.map(({ valor_centavos }) => valor_centavos)), inscricoes: premiosAbertos.map(({ inscricao }) => inscricao), aviso_provedor_id: null });
  const abertos = turnos.filter(({ fechado_em }) => fechado_em === null), diferencas = turnos.flatMap(({ diferenca_centavos }) => diferenca_centavos ? [diferenca_centavos] : []);
  if (abertos.length) avisos.push({ codigo: "TURNO_ABERTO", exige_acao: true, mensagem: `${plural(abertos.length, "turno de caixa continua aberto", "turnos de caixa continuam abertos")}.`, valor_centavos: null, inscricoes: [], aviso_provedor_id: null });
  if (diferencas.length) avisos.push({ codigo: "DIFERENCA_CAIXA", exige_acao: false, mensagem: `${plural(diferencas.length, "turno de caixa fechou", "turnos de caixa fecharam")} com diferença entre o contado e o esperado. O saldo usa os lançamentos, não o valor contado.`, valor_centavos: somar(diferencas), inscricoes: [], aviso_provedor_id: null });
  return avisos;
}

/**
 * Lê o rodeio inteiro na mesma transação, para os totais fecharem entre si. Nenhum nome de competidor sai daqui: a inscrição aparece só pelo código.
 * O Hub deixa de receber da nuvem quando o rodeio acaba, então só a nuvem dá a posição final.
 */
export async function lerFechamento(tx: Transacao, escopo: { tenant_id: string; rodeio_id: string }, servico: "NUVEM" | "HUB", erp?: ErpWebhookAdapter) {
  const { tenant_id, rodeio_id } = escopo;
  const [cabecalho] = await tx.select({ rodeio: rodeios, entidade: tenants }).from(rodeios).innerJoin(tenants, eq(tenants.id, rodeios.tenant_id)).where(and(eq(rodeios.id, rodeio_id), eq(rodeios.tenant_id, tenant_id)));
  if (!cabecalho) throw new Error("Rodeio ausente depois da conferência da sessão.");
  const { rodeio, entidade } = cabecalho, emCurso = rodeioEmCurso(rodeio.status);

  const provas = await tx.select({ id: modalidades.id, nome: modalidades.nome }).from(modalidades).where(and(eq(modalidades.tenant_id, tenant_id), eq(modalidades.rodeio_id, rodeio_id))).orderBy(asc(modalidades.nome), asc(modalidades.id));
  const equipes = await tx.select({ id: inscricoes.id, codigo: inscricoes.codigo_formacao, modalidade_id: inscricoes.modalidade_id, status: inscricoes.status_pagamento, recompra: inscricoes.is_recompra, devido: inscricoes.valor_devido_centavos }).from(inscricoes)
    .where(and(eq(inscricoes.tenant_id, tenant_id), eq(inscricoes.rodeio_id, rodeio_id)));
  const nomeDaProva = new Map(provas.map(({ id, nome }) => [id, nome])), porId = new Map(equipes.map((equipe) => [equipe.id, equipe]));
  const brutos = await tx.select().from(transacoes_financeiras).where(and(eq(transacoes_financeiras.tenant_id, tenant_id), eq(transacoes_financeiras.rodeio_id, rodeio_id))).orderBy(asc(transacoes_financeiras.created_at), asc(transacoes_financeiras.id));
  const lancamentos = brutos.map((linha): LancamentoDoRodeio => {
    const equipe = linha.inscricao_id ? porId.get(linha.inscricao_id) : undefined;
    if (linha.inscricao_id && !equipe) throw new Error("Lançamento financeiro ligado a inscrição de outro rodeio.");
    const lancamento = lancamentoFinanceiroSchema.parse({ ...linha, modalidade_id: equipe?.modalidade_id ?? null, status_inscricao: equipe?.status ?? null });
    return { ...lancamento, id: linha.id, criado_em: linha.created_at, sessao_caixa_id: linha.sessao_caixa_id, inscricao_id: linha.inscricao_id, inscricao: equipe?.codigo ?? null, modalidade: equipe ? nomeDaProva.get(equipe.modalidade_id) ?? null : null, efeito_centavos: efeitoNoSaldo(lancamento) };
  });
  const premios = await tx.select({ modalidade_id: premiacoes_homologadas.modalidade_id, valor_centavos: premiacoes_homologadas.valor_premio_centavos, pago: premiacoes_homologadas.pago, inscricao_id: premiacoes_homologadas.inscricao_id }).from(premiacoes_homologadas)
    .where(and(eq(premiacoes_homologadas.tenant_id, tenant_id), eq(premiacoes_homologadas.rodeio_id, rodeio_id))).orderBy(asc(premiacoes_homologadas.id));
  const contar = (modalidade_id: string, recompra: number) => equipes.filter((equipe) => equipe.modalidade_id === modalidade_id && equipe.recompra === recompra && (equipe.status === "PAGO" || equipe.status === "CONVERTIDO_CREDITO")).length;
  const pagamentos = new Map<string, { faltaCentavos: number; aMaisCentavos: number }>();
  const porEquipe = new Map<string, typeof brutos>();
  for (const linha of brutos) if (linha.tipo === "INSCRICAO" && linha.inscricao_id) porEquipe.set(linha.inscricao_id, [...porEquipe.get(linha.inscricao_id) ?? [], linha]);
  const creditos = new Map(brutos.flatMap(({ tipo, inscricao_id, valor_bruto_centavos }) => tipo === "CREDITO_CHUVA" && inscricao_id ? [[inscricao_id, valor_bruto_centavos] as const] : []));
  for (const { id, status, devido } of equipes) {
    const partes = porEquipe.get(id) ?? [];
    if ((status !== "PAGO" && status !== "CONVERTIDO_CREDITO") || !partes.some(({ origem }) => origem === "ONLINE")) continue;
    // Quem recebeu crédito por chuva já foi acertado até o valor do crédito; só o que passou dele volta em dinheiro.
    const acertado = status === "PAGO" ? devido : creditos.get(id) ?? 0;
    pagamentos.set(id, { faltaCentavos: situacaoDoPagamento(devido, partes).faltaCentavos, aMaisCentavos: Math.max(0, valorQueRestou(devido, partes) - acertado) });
  }
  const totais = consolidarFechamento({
    agora: new Date().toISOString(),
    pago_a_mais_centavos: [...pagamentos.values()].reduce((soma, { aMaisCentavos }) => soma + aMaisCentavos, 0),
    status_rodeio: rodeio.status, modelo_cobranca: modeloCobrancaSchema.parse(rodeio.modelo_cobranca), piso_minimo_centavos: rodeio.piso_minimo_centavos, lancamentos,
    premios: premios.map(({ modalidade_id, valor_centavos, pago }) => ({ modalidade_id, valor_centavos, pago: pago === 1 })),
    modalidades: provas.map(({ id, nome }) => ({ modalidade_id: id, nome, inscricoes: contar(id, 0), recompras: contar(id, 1) })),
  });

  const sessoes = await tx.select({ turno: sessoes_caixa, operador: usuarios.nome }).from(sessoes_caixa).innerJoin(usuarios, eq(usuarios.id, sessoes_caixa.operador_id))
    .where(and(eq(sessoes_caixa.tenant_id, tenant_id), eq(sessoes_caixa.rodeio_id, rodeio_id))).orderBy(asc(sessoes_caixa.aberto_em), asc(sessoes_caixa.id));
  const turnos = sessoes.map(({ turno, operador }) => {
    const { esperado_centavos, declarado_centavos, diferenca_centavos } = conferirTurno(turno, lancamentos.filter(({ sessao_caixa_id, status }) => sessao_caixa_id === turno.id && status === "PAGO"));
    return { sessao_id: turno.id, operador, aberto_em: turno.aberto_em, fechado_em: turno.fechado_em, saldo_inicial_centavos: turno.saldo_inicial_centavos, esperado_centavos, declarado_centavos, diferenca_centavos };
  });

  const auditoria = (acao: string) => and(eq(audit_logs.tenant_id, tenant_id), eq(audit_logs.rodeio_id, rodeio_id), eq(audit_logs.acao, acao));
  const registrosDe = async (acao: string) => new Set((await tx.select({ id: audit_logs.registro_id }).from(audit_logs).where(auditoria(acao))).map(({ id }) => id));
  const mantidas = await estornosMantidos(tx, escopo), conferidos = await registrosDe(ACAO_CONFERENCIA);
  const doProvedor = servico === "NUVEM" ? (await tx.select({ id: webhooks_gateway.id, transacao_id: webhooks_gateway.transacao_id, valor_centavos: webhooks_gateway.valor_centavos, detalhe: webhooks_gateway.detalhe }).from(webhooks_gateway)
    .where(and(eq(webhooks_gateway.tenant_id, tenant_id), eq(webhooks_gateway.rodeio_id, rodeio_id), eq(webhooks_gateway.situacao, "CONFERIR"))).orderBy(asc(webhooks_gateway.recebido_em), asc(webhooks_gateway.id))).filter(({ id }) => !conferidos.has(id)) : [];
  const avisos = levantarAvisos({ status: rodeio.status, lancamentos, pagamentos, mantidas, doProvedor, turnos,
    premiosAbertos: premios.flatMap(({ pago, valor_centavos, inscricao_id }) => pago === 0 && valor_centavos > 0 ? [{ valor_centavos, inscricao: porId.get(inscricao_id)?.codigo ?? "" }] : []) });

  const [recebido] = servico === "NUVEM" ? await tx.select({ ate: max(hub_sync_receipts.received_at) }).from(hub_sync_receipts).where(and(eq(hub_sync_receipts.tenant_id, tenant_id), eq(hub_sync_receipts.rodeio_id, rodeio_id))) : [];
  const [envio] = await tx.select({ em: audit_logs.created_at }).from(audit_logs).where(auditoria(ACAO_ERP)).orderBy(desc(audit_logs.created_at)).limit(1);
  const fechamento = fechamentoFinanceiroSchema.parse({
    rodeio: { id: rodeio.id, nome: rodeio.nome, entidade: entidade.nome_entidade, cnpj: entidade.cnpj, data_inicio: rodeio.data_inicio, data_fim: rodeio.data_fim, status: rodeio.status },
    gerado_em: new Date().toISOString(), fonte: servico, situacao: emCurso || servico === "HUB" ? "PARCIAL" : avisos.some(({ exige_acao }) => exige_acao) ? "CONFERIR" : "FECHADO",
    dados_do_hub_ate: recebido?.ate ?? null, ...totais, turnos, avisos, erp: { configurado: erp?.aceita(entidade.webhook_erp_url) ?? false, enviado_em: envio?.em ?? null },
  });
  return { fechamento, lancamentos, webhook_erp_url: entidade.webhook_erp_url };
}
