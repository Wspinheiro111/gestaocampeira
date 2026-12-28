import { and, desc, eq, isNull, lt, or } from "drizzle-orm";
import { contas_recebimento, credenciais_recebimento } from "@gestao-campeira/db";
import type { MercadoPago, Provedor } from "../adapters/index.js";
import { ConcessaoRecusada } from "../adapters/mercado-pago-chamada.js";
import type { Autorizacao } from "../adapters/mercado-pago-ligacao.js";
import { AutorizacaoRecusada, FalhaProvedor } from "../adapters/pagamento.js";
import { repetirTransacao } from "../db/transacao.js";
import { auditarEntidade } from "../plataforma/auditoria.js";
import type { Banco, Leitor, Transacao } from "../rodeios/mutacao.js";
import { espelharConta, lerConta, RESERVA_MS } from "./recebimento.js";
import type { Conta } from "./recebimento.js";

type Credencial = typeof credenciais_recebimento.$inferSelect;
const HORA_MS = 3_600_000;
/** A autorização vale 180 dias. Renovar com dois meses de folga dá tempo de sobra para um servidor parado ou para o patrão ligar de novo. */
export const FOLGA_RENOVACAO_MS = 60 * 24 * HORA_MS;
const daConta = (contaId: string) => eq(credenciais_recebimento.conta_id, contaId);

async function lerCredencial(leitor: Leitor, contaId: string): Promise<Credencial | undefined> {
  const [credencial] = await leitor.select().from(credenciais_recebimento).where(daConta(contaId));
  return credencial;
}
const fechar = (guarda: MercadoPago["guarda"], contaId: string, { acesso, renovacao, expira_em }: Autorizacao) =>
  ({ acesso_cifrado: guarda.fechar(acesso, contaId), renovacao_cifrada: guarda.fechar(renovacao, contaId), expira_em, situacao: "VALIDA", reservada_ate: null });

export async function guardarCredencial(tx: Transacao, { guarda }: MercadoPago, contaId: string, autorizacao: Autorizacao, agora: string): Promise<void> {
  const valores = { ...fechar(guarda, contaId, autorizacao), updated_at: agora };
  if (await lerCredencial(tx, contaId)) await tx.update(credenciais_recebimento).set(valores).where(daConta(contaId));
  else await tx.insert(credenciais_recebimento).values({ conta_id: contaId, ...valores, created_at: agora });
}

/** O provedor não aceita mais esta autorização. Só vale se ela ainda for a guardada: outra pode ter entrado nesse meio-tempo. */
export async function marcarReconectar(banco: Banco, contaId: string, usada: string): Promise<void> {
  await repetirTransacao(() => banco.transaction(async (tx) => {
    const agora = new Date().toISOString();
    const mudou = await tx.update(credenciais_recebimento).set({ situacao: "RECONECTAR", reservada_ate: null, updated_at: agora }).where(and(daConta(contaId), eq(credenciais_recebimento.acesso_cifrado, usada), eq(credenciais_recebimento.situacao, "VALIDA"))).returning({ id: credenciais_recebimento.conta_id });
    if (!mudou.length) return;
    const conta = await lerConta(tx, contaId);
    await auditarEntidade(tx, { tenantId: conta.tenant_id, autor: { origem: "PROVEDOR", actorId: null }, agora, entidade: "contas_recebimento", id: contaId, acao: "SITUACAO_CONTA_RECEBIMENTO", motivo: "O Mercado Pago não aceita mais a autorização do CTG.", anterior: { ligacao: "VALIDA" }, novo: { ligacao: "RECONECTAR" } });
    if (conta.vigente === 1) await espelharConta(tx, conta.tenant_id);
  }));
}

/** Troca a autorização por uma nova. A renovação anterior deixa de valer no mesmo instante, por isso só um pedido por vez. */
export async function renovarCredencial(banco: Banco, { ligacao, guarda }: MercadoPago, contaId: string): Promise<void> {
  const instante = Date.now(), agora = new Date(instante).toISOString();
  const [reservada] = await repetirTransacao(() => banco.update(credenciais_recebimento).set({ reservada_ate: new Date(instante + RESERVA_MS).toISOString(), updated_at: agora })
    .where(and(daConta(contaId), eq(credenciais_recebimento.situacao, "VALIDA"), or(isNull(credenciais_recebimento.reservada_ate), lt(credenciais_recebimento.reservada_ate, agora)))).returning());
  if (!reservada) throw new FalhaProvedor("A autorização do Mercado Pago já está sendo renovada.");
  const { carteira } = await lerConta(banco, contaId), aMesma = and(daConta(contaId), eq(credenciais_recebimento.renovacao_cifrada, reservada.renovacao_cifrada));
  try {
    const nova = await ligacao.renovar(guarda.abrir(reservada.renovacao_cifrada, contaId));
    if (nova.conta !== carteira) throw new FalhaProvedor("O Mercado Pago renovou a autorização de outra conta.");
    await repetirTransacao(() => banco.update(credenciais_recebimento).set({ ...fechar(guarda, contaId, nova), updated_at: new Date().toISOString() }).where(aMesma));
  } catch (erro) {
    await repetirTransacao(() => banco.update(credenciais_recebimento).set({ reservada_ate: null }).where(aMesma));
    // Recusada a renovação, a autorização atual ainda cobra até o último dia; a tela avisa o patrão antes disso.
    if (erro instanceof ConcessaoRecusada && reservada.expira_em <= agora) await marcarReconectar(banco, contaId, reservada.acesso_cifrado);
    throw erro;
  }
}

/** Entrega a autorização da conta a quem vai falar com o provedor. Recusada lá, a conta para de vender e a tela pede ao patrão para ligar de novo. */
export async function comAcesso<T>(banco: Banco, mercadoPago: MercadoPago, contaId: string, usar: (acesso: string) => Promise<T>): Promise<T> {
  let credencial = await lerCredencial(banco, contaId);
  if (credencial?.situacao === "VALIDA" && Date.parse(credencial.expira_em) <= Date.now() + HORA_MS) {
    await renovarCredencial(banco, mercadoPago, contaId);
    credencial = await lerCredencial(banco, contaId);
  }
  if (credencial?.situacao !== "VALIDA") throw new AutorizacaoRecusada("A conta do Mercado Pago precisa ser ligada de novo.");
  try { return await usar(mercadoPago.guarda.abrir(credencial.acesso_cifrado, contaId)); }
  catch (erro) {
    if (erro instanceof AutorizacaoRecusada) await marcarReconectar(banco, contaId, credencial.acesso_cifrado);
    throw erro;
  }
}
/** Só o Mercado Pago cobra em nome do CTG; os outros usam a chave da plataforma. */
export const cobrarComAcesso = <T>(banco: Banco, { mercadoPago }: Provedor, contaId: string | null, cobrar: (acesso: string | null) => Promise<T>): Promise<T> => {
  if (!mercadoPago) return cobrar(null);
  if (!contaId) throw new Error("Cobrança no Mercado Pago sem conta de recebimento.");
  return comAcesso(banco, mercadoPago, contaId, cobrar);
};

/** Contas que já usaram este número no Mercado Pago, a vigente primeiro. A antiga continua respondendo pelas cobranças que ficaram abertas. */
export const contasComAutorizacao = (leitor: Leitor, filtro: { carteira: string } | { tenantId: string }): Promise<Conta[]> =>
  leitor.select({ conta: contas_recebimento }).from(contas_recebimento).innerJoin(credenciais_recebimento, daContaDe)
    .where(and(eq(contas_recebimento.provider, "MERCADO_PAGO"), eq(credenciais_recebimento.situacao, "VALIDA"), "carteira" in filtro ? eq(contas_recebimento.carteira, filtro.carteira) : eq(contas_recebimento.tenant_id, filtro.tenantId)))
    .orderBy(desc(contas_recebimento.vigente), desc(contas_recebimento.created_at)).then((linhas) => linhas.map(({ conta }) => conta));
const daContaDe = eq(credenciais_recebimento.conta_id, contas_recebimento.id);
