import { and, desc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { v7 } from "uuid";
import { recebimentoSchema } from "@gestao-campeira/contracts";
import type { DadosConta, Recebimento } from "@gestao-campeira/contracts";
import { cobrancas_teste, contas_recebimento, tenants } from "@gestao-campeira/db";
import type { ContasAdapter, AvisoConta } from "../adapters/contas.js";
import type { Pagamentos } from "../adapters/index.js";
import type { AvisoPagamento } from "../adapters/pagamento.js";
import { repetirTransacao } from "../db/transacao.js";
import { auditarEntidade } from "../plataforma/auditoria.js";
import { ErroCadastro, hojeEmBrasilia } from "../rodeios/mutacao.js";
import type { Banco, Leitor, Transacao } from "../rodeios/mutacao.js";

export type Conta = typeof contas_recebimento.$inferSelect;
type Teste = typeof cobrancas_teste.$inferSelect;
type Entidade = typeof tenants.$inferSelect;
/** O que um aviso do provedor produziu. */
export type Conclusao = { situacao: "APLICADO" | "AGUARDANDO_HUB" | "IGNORADO" | "CONFERIR" | "DESCONHECIDO"; detalhe: string };

/** Tempo para o provedor responder. Vencida a reserva, quem tentar de novo procura no provedor antes de criar outra vez. */
export const RESERVA_MS = 45_000;
const EM_CURSO = "O pedido anterior ainda está em andamento. Aguarde alguns segundos e tente de novo.";
const SITUACAO_AUDITADA = ["situacao", "dados_comerciais", "conta_bancaria", "documentos", "confirmacao_anual", "encerra_em"] as const satisfies readonly (keyof Conta)[];

/** A entidade só recebe online com o provedor contratado e, no provedor real, com a conta própria já aprovada. */
export function podeReceber(pagamentos: Pagamentos | undefined, entidade: Entidade): pagamentos is Pagamentos {
  if (!pagamentos || entidade.gateway_provider !== pagamentos.adapter.provider) return false;
  return !pagamentos.adapter.exigeSubconta || (entidade.kyc_subconta_aprovado === 1 && Boolean(entidade.gateway_subaccount_id));
}

export async function lerContaVigente(leitor: Leitor, tenantId: string): Promise<Conta | undefined> {
  const [conta] = await leitor.select().from(contas_recebimento).where(and(eq(contas_recebimento.tenant_id, tenantId), eq(contas_recebimento.vigente, 1)));
  return conta;
}
async function lerConta(leitor: Leitor, id: string): Promise<Conta> {
  const [conta] = await leitor.select().from(contas_recebimento).where(eq(contas_recebimento.id, id));
  if (!conta) throw new Error("Conta de recebimento ausente.");
  return conta;
}
export async function lerEntidadeDaConta(leitor: Leitor, tenantId: string): Promise<Entidade> {
  const [entidade] = await leitor.select().from(tenants).where(eq(tenants.id, tenantId));
  if (!entidade) throw new Error("Entidade ausente.");
  return entidade;
}
const reservada = ({ pedido, reservada_ate }: Conta, agora: string) => pedido === "CRIANDO" && reservada_ate !== null && reservada_ate > agora;

/** `tenants` guarda só o que a cobrança consulta. A conta vigente é a fonte; nenhum outro lugar escreve estas três colunas. */
async function espelharConta(tx: Transacao, tenantId: string): Promise<void> {
  const conta = await lerContaVigente(tx, tenantId);
  if (!conta) throw new Error("Entidade sem conta de recebimento.");
  // Com os dados vencidos o Asaas pode recusar o repasse: melhor não vender do que o dinheiro do CTG parar no caminho.
  const recebe = conta.situacao === "APROVADA" && conta.carteira !== null && conta.confirmacao_anual !== "VENCIDA";
  await tx.update(tenants).set({ gateway_provider: conta.provider, gateway_subaccount_id: conta.carteira, kyc_subconta_aprovado: recebe ? 1 : 0 }).where(eq(tenants.id, tenantId));
}

export async function apresentarRecebimento(leitor: Leitor, tenantId: string, pagamentos: Pagamentos | undefined): Promise<Recebimento> {
  const entidade = await lerEntidadeDaConta(leitor, tenantId), agora = new Date().toISOString();
  const conta = pagamentos?.contas ? await lerContaVigente(leitor, tenantId) : undefined;
  const [teste] = conta ? await leitor.select().from(cobrancas_teste).where(eq(cobrancas_teste.conta_id, conta.id)).orderBy(desc(cobrancas_teste.created_at), desc(cobrancas_teste.id)).limit(1) : [];
  return recebimentoSchema.parse({
    modo: !pagamentos ? "DESLIGADO" : pagamentos.contas ? "CONTA" : "DEMONSTRACAO", recebe: podeReceber(pagamentos, entidade), tem_cnpj: entidade.cnpj !== null,
    // Pedido interrompido no meio aparece como falha, para a tela oferecer a nova tentativa.
    conta: conta ? { id: conta.id, origem: conta.origem, pedido: conta.pedido === "CRIANDO" && !reservada(conta, agora) ? "FALHOU" : conta.pedido, carteira: conta.carteira, email: conta.email, situacao: conta.situacao,
      dados_comerciais: conta.dados_comerciais, conta_bancaria: conta.conta_bancaria, documentos: conta.documentos, confirmacao_anual: conta.confirmacao_anual, encerra_em: conta.encerra_em, criada_em: conta.created_at } : null,
    teste: teste ? { id: teste.id, status: situacaoDoTeste(teste, agora), valor_centavos: teste.valor_centavos, repasse_centavos: teste.repasse_centavos, liquido_centavos: teste.liquido_centavos,
      pix_copia_e_cola: teste.status === "ABERTA" ? teste.pix_copia_e_cola : null, vence_em: teste.vence_em, criada_em: teste.created_at, paga_em: teste.paga_em, repasse: teste.repasse } : null,
  });
}
/** O provedor não avisa o vencimento de um Pix parado: a data decide. */
export function situacaoDoTeste({ status, vence_em, reservada_ate }: Teste, agora: string) {
  if (status === "PAGA" || status === "CANCELADA") return status;
  if (vence_em < hojeEmBrasilia(agora)) return "VENCIDA";
  return status === "CRIANDO" && (reservada_ate === null || reservada_ate <= agora) ? "FALHOU" : status;
}

type Autor = { tenantId: string; actorId: string };
type NovaConta = Pick<Conta, "origem" | "pedido" | "carteira">;
/** Aposenta a conta anterior, se houver, e deixa a nova no lugar. A anterior continua no histórico, com tudo o que passou por ela. */
export async function trocarConta(tx: Transacao, { tenantId, actorId }: Autor, anterior: Conta | undefined, nova: NovaConta, motivo: string, agora: string): Promise<Conta> {
  if (anterior && reservada(anterior, agora)) throw new ErroCadastro(409, EM_CURSO);
  const id = v7();
  if (anterior) {
    await tx.update(contas_recebimento).set({ vigente: 0, updated_at: agora }).where(eq(contas_recebimento.id, anterior.id));
    await auditarEntidade(tx, { tenantId, autor: { origem: "ENTIDADE", actorId }, agora, entidade: "contas_recebimento", id: anterior.id, acao: "TROCAR_CONTA_RECEBIMENTO", motivo,
      anterior: { carteira: anterior.carteira, origem_conta: anterior.origem, situacao: anterior.situacao }, novo: null });
  }
  await tx.insert(contas_recebimento).values({ id, tenant_id: tenantId, provider: "ASAAS", ...nova, criada_por: actorId, created_at: agora, updated_at: agora });
  await espelharConta(tx, tenantId);
  return lerConta(tx, id);
}
export async function carteiraDeOutra(leitor: Leitor, carteira: string, tenantId: string): Promise<boolean> {
  const [outra] = await leitor.select({ id: contas_recebimento.id }).from(contas_recebimento)
    .where(and(eq(contas_recebimento.carteira, carteira), eq(contas_recebimento.vigente, 1), ne(contas_recebimento.tenant_id, tenantId))).limit(1);
  return outra !== undefined;
}

/** Pede a abertura ao provedor. O pedido já está gravado: se o processo cair no meio, a reserva vence e a nova tentativa procura no provedor antes de abrir outra. */
export async function concluirAbertura(banco: Banco, contas: ContasAdapter, contaId: string, { tenantId, actorId }: Autor, dados: DadosConta): Promise<void> {
  const daConta = eq(contas_recebimento.id, contaId);
  const pedido = await repetirTransacao(() => banco.transaction(async (tx) => {
    const conta = await lerConta(tx, contaId), instante = Date.now(), agora = new Date(instante).toISOString();
    if (conta.pedido === "PRONTA") return null;
    if (conta.vigente !== 1) throw new ErroCadastro(409, "Este pedido foi trocado por outro. Recarregue a página.");
    const reserva = await tx.update(contas_recebimento).set({ pedido: "CRIANDO", reservada_ate: new Date(instante + RESERVA_MS).toISOString(), tentativas: sql`${contas_recebimento.tentativas} + 1`, email: dados.email, updated_at: agora })
      .where(and(daConta, or(isNull(contas_recebimento.reservada_ate), lt(contas_recebimento.reservada_ate, agora)))).returning({ id: contas_recebimento.id });
    if (!reserva.length) throw new ErroCadastro(409, EM_CURSO);
    const { nome_entidade, cnpj } = await lerEntidadeDaConta(tx, tenantId);
    if (!cnpj) throw new ErroCadastro(409, "O CTG está sem CNPJ. Peça à administração do sistema para completar o cadastro.");
    const encerradas = await tx.select({ id: contas_recebimento.conta_externa_id }).from(contas_recebimento).where(and(eq(contas_recebimento.tenant_id, tenantId), eq(contas_recebimento.situacao, "ENCERRADA")));
    return { referencia: contaId, nome: nome_entidade, cnpj, dados, encerradas: encerradas.flatMap(({ id }) => id ?? []) };
  }));
  if (!pedido) return;
  const falhar = (tx: Banco | Transacao) => tx.update(contas_recebimento).set({ pedido: "FALHOU", reservada_ate: null, updated_at: new Date().toISOString() }).where(and(daConta, eq(contas_recebimento.pedido, "CRIANDO"), eq(contas_recebimento.vigente, 1)));
  let aberta: Awaited<ReturnType<ContasAdapter["abrir"]>>;
  try { aberta = await contas.abrir(pedido); }
  catch (erro) { await repetirTransacao(() => falhar(banco)); throw erro; }
  const ocupada = await repetirTransacao(() => banco.transaction(async (tx) => {
    const atual = await lerConta(tx, contaId), agora = new Date().toISOString();
    if (atual.pedido === "PRONTA" || atual.vigente !== 1) return false;
    if (await carteiraDeOutra(tx, aberta.carteira, tenantId)) { await falhar(tx); return true; }
    // A situação pode ter chegado por aviso antes desta gravação; por isso ela não é tocada aqui.
    // Um aviso já recebido neste endereço mostra que a conta nasceu daqui, mesmo que a resposta da abertura tenha se perdido.
    const origem = aberta.ja_existia && atual.avisada_em === null ? "ENCONTRADA" : "ABERTA";
    await tx.update(contas_recebimento).set({ pedido: "PRONTA", reservada_ate: null, origem, conta_externa_id: aberta.conta_externa_id, carteira: aberta.carteira, email: aberta.email, updated_at: agora }).where(daConta);
    await auditarEntidade(tx, { tenantId, autor: { origem: "ENTIDADE", actorId }, agora, entidade: "contas_recebimento", id: contaId, acao: "ABRIR_CONTA_RECEBIMENTO",
      motivo: origem === "ENCONTRADA" ? "O Asaas já tinha uma conta deste CNPJ aberta por este sistema." : "O patrão autorizou a abertura da conta no Asaas.", anterior: null, novo: { carteira: aberta.carteira, origem_conta: origem, email: aberta.email } });
    await espelharConta(tx, tenantId);
    return false;
  }));
  if (ocupada) throw new ErroCadastro(409, "A conta deste CNPJ no Asaas já está ligada a outra entidade daqui. Fale com a administração do sistema.");
}

/** Gera o Pix de teste pelo mesmo caminho da inscrição de verdade: mesma cobrança, mesmo repasse, mesmos avisos. */
export async function concluirTeste(banco: Banco, { adapter }: Pagamentos, testeId: string): Promise<void> {
  const pendente = and(eq(cobrancas_teste.id, testeId), inArray(cobrancas_teste.status, ["CRIANDO", "FALHOU"]));
  const pedido = await repetirTransacao(() => banco.transaction(async (tx) => {
    const [linha] = await tx.select({ teste: cobrancas_teste, conta: contas_recebimento, entidade: tenants }).from(cobrancas_teste).innerJoin(contas_recebimento, eq(contas_recebimento.id, cobrancas_teste.conta_id))
      .innerJoin(tenants, eq(tenants.id, contas_recebimento.tenant_id)).where(eq(cobrancas_teste.id, testeId));
    if (!linha) throw new Error("Cobrança de teste ausente.");
    const { teste, conta: { vigente, carteira }, entidade } = linha, instante = Date.now(), agora = new Date(instante).toISOString();
    if (teste.status !== "CRIANDO" && teste.status !== "FALHOU") return null;
    if (vigente !== 1 || !carteira) throw new ErroCadastro(409, "A conta de recebimento mudou. Recarregue a página e gere outro teste.");
    if (!entidade.cnpj) throw new ErroCadastro(409, "O CTG está sem CNPJ. Peça à administração do sistema para completar o cadastro.");
    const reserva = await tx.update(cobrancas_teste).set({ status: "CRIANDO", reservada_ate: new Date(instante + RESERVA_MS).toISOString(), tentativas: sql`${cobrancas_teste.tentativas} + 1`, updated_at: agora })
      .where(and(pendente, or(isNull(cobrancas_teste.reservada_ate), lt(cobrancas_teste.reservada_ate, agora)))).returning({ id: cobrancas_teste.id });
    if (!reserva.length) throw new ErroCadastro(409, EM_CURSO);
    return { referencia: testeId, metodo: "PIX", valor_centavos: teste.valor_centavos, vence_em: teste.vence_em, descricao: `Cobrança de teste do ${entidade.nome_entidade}`.slice(0, 200),
      repasse: { carteira, valor_centavos: teste.repasse_centavos }, parcelas: [], pagador: { nome: entidade.nome_entidade, documento: entidade.cnpj } } as const;
  }));
  if (!pedido) return;
  let criada: Awaited<ReturnType<typeof adapter.obterOuCriar>>;
  try { criada = await adapter.obterOuCriar(pedido); }
  catch (erro) {
    await repetirTransacao(() => banco.update(cobrancas_teste).set({ status: "FALHOU", reservada_ate: null, updated_at: new Date().toISOString() }).where(pendente));
    throw erro;
  }
  // Se o aviso de pagamento chegou antes, a linha já saiu de CRIANDO e continua como está.
  await repetirTransacao(() => banco.update(cobrancas_teste).set({ status: "ABERTA", reservada_ate: null, gateway_payment_id: criada.gateway_payment_id, pix_copia_e_cola: criada.pix_copia_e_cola, updated_at: new Date().toISOString() }).where(pendente));
}

const situacaoAuditada = (conta: Conta) => Object.fromEntries(SITUACAO_AUDITADA.map((nome) => [nome, conta[nome]]));

/** Aviso do provedor sobre a conta do CTG: documento aprovado, conta liberada, dados vencidos, encerramento. */
export async function aplicarAvisoConta(tx: Transacao, contaId: string, aviso: AvisoConta, recebidoEm: string): Promise<Conclusao> {
  const [conta] = await tx.select().from(contas_recebimento).where(eq(contas_recebimento.id, contaId));
  if (!conta) return { situacao: "DESCONHECIDO", detalhe: "Conta de recebimento não pertence a este sistema." };
  if (conta.conta_externa_id !== null && conta.conta_externa_id !== aviso.conta_externa_id) return { situacao: "CONFERIR", detalhe: "O aviso é de outra conta do provedor." };
  if (conta.vigente !== 1) return { situacao: "IGNORADO", detalhe: "A entidade já usa outra conta." };
  if (conta.situacao === "ENCERRADA") return { situacao: "IGNORADO", detalhe: "Conta já encerrada." };
  if (conta.avisada_em !== null && aviso.avisada_em < conta.avisada_em) return { situacao: "IGNORADO", detalhe: "Aviso mais antigo do que a situação atual." };
  const { situacao, dados_comerciais, conta_bancaria, documentos, confirmacao_anual, encerra_em, avisada_em } = aviso;
  await tx.update(contas_recebimento).set({
    avisada_em, updated_at: recebidoEm, ...(situacao ? { situacao } : {}), ...(dados_comerciais ? { dados_comerciais } : {}), ...(conta_bancaria ? { conta_bancaria } : {}), ...(documentos ? { documentos } : {}),
    ...(confirmacao_anual === undefined ? {} : { confirmacao_anual }), ...(encerra_em === undefined ? {} : { encerra_em }),
  }).where(eq(contas_recebimento.id, contaId));
  const nova = await lerConta(tx, contaId);
  if (SITUACAO_AUDITADA.every((nome) => nova[nome] === conta[nome])) return { situacao: "IGNORADO", detalhe: "Aviso sem mudança na conta." };
  await auditarEntidade(tx, { tenantId: conta.tenant_id, autor: { origem: "PROVEDOR", actorId: null }, agora: recebidoEm, entidade: "contas_recebimento", id: contaId, acao: "SITUACAO_CONTA_RECEBIMENTO", motivo: "Aviso do Asaas sobre a conta do CTG.",
    anterior: situacaoAuditada(conta), novo: situacaoAuditada(nova) });
  await espelharConta(tx, conta.tenant_id);
  return { situacao: "APLICADO", detalhe: "Situação da conta atualizada." };
}

type Aprovacao = { conta: Conta; autor: { origem: "PROVEDOR"; actorId: null } | { origem: "ADMINISTRACAO"; actorId: string }; acao: "RECEBIMENTO_COMPROVADO" | "CONFIRMAR_CONTA_RECEBIMENTO"; motivo: string; agora: string };
/** Dois caminhos além do aviso do provedor: a cobrança de teste que chegou à conta, ou a administração que conferiu no painel dele. */
async function aprovarConta(tx: Transacao, { conta, autor, acao, motivo, agora }: Aprovacao): Promise<void> {
  await tx.update(contas_recebimento).set({ situacao: "APROVADA", confirmacao_anual: null, updated_at: agora }).where(eq(contas_recebimento.id, conta.id));
  await auditarEntidade(tx, { tenantId: conta.tenant_id, autor, agora, entidade: "contas_recebimento", id: conta.id, acao, motivo, anterior: situacaoAuditada(conta), novo: situacaoAuditada(await lerConta(tx, conta.id)) });
  await espelharConta(tx, conta.tenant_id);
}
export async function confirmarConta(tx: Transacao, { tenantId, actorId, contaId, motivo, agora }: Autor & { contaId: string; motivo: string; agora: string }): Promise<void> {
  const conta = await lerContaVigente(tx, tenantId);
  if (!conta || conta.id !== contaId) throw new ErroCadastro(409, "A conta de recebimento mudou. Recarregue antes de confirmar.");
  if (conta.pedido !== "PRONTA") throw new ErroCadastro(409, "A abertura da conta ainda não terminou.");
  if (conta.situacao === "ENCERRADA") throw new ErroCadastro(409, "O Asaas encerrou esta conta. O patrão precisa abrir ou informar outra.");
  if (conta.situacao === "APROVADA" && conta.confirmacao_anual !== "VENCIDA") throw new ErroCadastro(409, "Esta conta já está aprovada.");
  await aprovarConta(tx, { conta, autor: { origem: "ADMINISTRACAO", actorId }, acao: "CONFIRMAR_CONTA_RECEBIMENTO", motivo, agora });
}

export async function localizarTeste(tx: Transacao, aviso: AvisoPagamento): Promise<{ teste: Teste; conta: Conta } | undefined> {
  if (!aviso.gateway_payment_id) return undefined;
  const consulta = (filtro: ReturnType<typeof eq>) => tx.select({ teste: cobrancas_teste, conta: contas_recebimento }).from(cobrancas_teste).innerJoin(contas_recebimento, eq(contas_recebimento.id, cobrancas_teste.conta_id)).where(filtro);
  const [porPagamento] = await consulta(eq(cobrancas_teste.gateway_payment_id, aviso.gateway_payment_id));
  if (porPagamento || !aviso.referencia) return porPagamento;
  const [porReferencia] = await consulta(eq(cobrancas_teste.id, aviso.referencia));
  return porReferencia;
}

/** Aviso sobre a cobrança de teste. O dinheiro que chegou à carteira do CTG é a prova que libera uma conta que ninguém daqui abriu. */
export async function aplicarAvisoTeste(tx: Transacao, { teste, conta }: { teste: Teste; conta: Conta }, aviso: AvisoPagamento, recebidoEm: string): Promise<Conclusao> {
  if (teste.gateway_payment_id !== null && teste.gateway_payment_id !== aviso.gateway_payment_id) return { situacao: "CONFERIR", detalhe: "O provedor tem outra cobrança para o mesmo teste." };
  const doTeste = eq(cobrancas_teste.id, teste.id);
  const daCarteira = aviso.repasses.find(({ carteira }) => carteira === conta.carteira)?.situacao;
  // Repasse liquidado só existe em cobrança paga, mesmo que o aviso do pagamento venha depois.
  const pagou = teste.status !== "PAGA" && (aviso.sentido === "PAGO" || daCarteira === "FEITO");
  if (pagou && aviso.valor_centavos !== teste.valor_centavos) return { situacao: "CONFERIR", detalhe: "Valor da cobrança de teste diferente do combinado." };
  if (pagou) await tx.update(cobrancas_teste).set({ status: "PAGA", paga_em: recebidoEm, reservada_ate: null, liquido_centavos: aviso.liquido_centavos, gateway_payment_id: aviso.gateway_payment_id, updated_at: recebidoEm }).where(doTeste);
  if (daCarteira === "FEITO" && teste.repasse !== "FEITO") {
    await tx.update(cobrancas_teste).set({ repasse: "FEITO", updated_at: recebidoEm }).where(doTeste);
    // Conta aberta por este sistema depende da análise do Asaas; as outras não têm quem avise, e a prova é o dinheiro ter chegado.
    if (conta.vigente === 1 && conta.situacao !== "ENCERRADA" && (conta.origem !== "ABERTA" || conta.situacao === "APROVADA"))
      await aprovarConta(tx, { conta, autor: { origem: "PROVEDOR", actorId: null }, acao: "RECEBIMENTO_COMPROVADO", motivo: "A cobrança de teste foi paga e a parte do CTG chegou à conta.", agora: recebidoEm });
    return { situacao: "APLICADO", detalhe: "Cobrança de teste paga e repassada ao CTG." };
  }
  if (daCarteira === "RECUSADO" && teste.repasse === null) {
    await tx.update(cobrancas_teste).set({ repasse: "RECUSADO", updated_at: recebidoEm }).where(doTeste);
    return { situacao: "CONFERIR", detalhe: "O provedor não repassou a cobrança de teste ao CTG." };
  }
  if (pagou) return { situacao: "APLICADO", detalhe: "Cobrança de teste paga." };
  if (aviso.sentido === "CANCELADO" && teste.status !== "PAGA" && teste.status !== "CANCELADA") {
    await tx.update(cobrancas_teste).set({ status: "CANCELADA", reservada_ate: null, gateway_payment_id: aviso.gateway_payment_id, updated_at: recebidoEm }).where(doTeste);
    return { situacao: "APLICADO", detalhe: "Cobrança de teste cancelada." };
  }
  if (aviso.sentido === "CONFERIR" || aviso.sentido === "REPASSE") return { situacao: "CONFERIR", detalhe: "O provedor informou um problema na cobrança de teste." };
  return { situacao: "IGNORADO", detalhe: "Aviso sem efeito na cobrança de teste." };
}
