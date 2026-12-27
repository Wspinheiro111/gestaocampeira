import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import { metodoPagamentoSchema } from "@gestao-campeira/contracts";
import { competidores, creditos_competidores, inscricao_membros, inscricoes, modalidades, openDatabase, ordem_chamada, premiacoes_homologadas, rodeios, tenants, transacoes_financeiras, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { documentoCaixa, documentoInscricao, documentoPremiacao } from "@gestao-campeira/thermal";
import type { LinhaImpressa } from "@gestao-campeira/thermal";
import type { lerTurno } from "../caixa/turno.js";

type Leitor = Pick<Awaited<ReturnType<typeof openDatabase>>["db"], "select">;
type Escopo = { tenant_id: string; rodeio_id: string };
/** O papel pedido não existe ou ainda não pode sair. A API responde com a mensagem daqui. */
export class ErroDocumento extends Error {
  constructor(readonly statusCode: 404 | 409, mensagem: string) { super(mensagem); }
}

/** Falta de configuração é recusa certa, não dúvida: 503 faria a tela dizer que não sabe se gravou. */
export const SEM_PORTAL = "O Hub está sem o endereço público do portal, que vai no QR Code do comprovante. Nada foi gravado. Peça para configurar PUBLIC_PORTAL_URL.";

/** Lido do banco a cada via: a posição na fila anda e a sobra do crédito pode já ter sido gasta. Papel repetido não mostra número antigo. */
export async function documentoDaInscricao(banco: Leitor, escopo: Escopo, inscricaoId: string, portalUrl: string | undefined): Promise<LinhaImpressa[]> {
  if (!portalUrl) throw new ErroDocumento(409, SEM_PORTAL);
  const [linha] = await banco.select({ inscricao: inscricoes, modalidade: modalidades.nome, evento: rodeios.nome, slug: rodeios.slug, entidade: tenants.nome_entidade }).from(inscricoes)
    .innerJoin(modalidades, eq(modalidades.id, inscricoes.modalidade_id)).innerJoin(rodeios, eq(rodeios.id, inscricoes.rodeio_id)).innerJoin(tenants, eq(tenants.id, inscricoes.tenant_id))
    .where(and(eq(inscricoes.id, inscricaoId), eq(inscricoes.tenant_id, escopo.tenant_id), eq(inscricoes.rodeio_id, escopo.rodeio_id)));
  if (!linha) throw new ErroDocumento(404, "Inscrição não encontrada.");
  const { inscricao, ...identificacao } = linha;
  if (inscricao.status_pagamento !== "PAGO") throw new ErroDocumento(409, "Só a inscrição paga tem comprovante.");
  const pagamentos = await banco.select({ metodo: transacoes_financeiras.metodo, valor: transacoes_financeiras.valor_bruto_centavos }).from(transacoes_financeiras)
    .where(and(eq(transacoes_financeiras.inscricao_id, inscricao.id), inArray(transacoes_financeiras.tipo, ["INSCRICAO", "RECOMPRA"]), eq(transacoes_financeiras.status, "PAGO"))).orderBy(asc(transacoes_financeiras.created_at));
  const credito = pagamentos.find(({ metodo }) => metodo === "CREDITO"), direto = pagamentos.find(({ metodo }) => metodo !== "CREDITO");
  if (!credito && !direto) throw new ErroDocumento(409, "O pagamento desta inscrição não está registrado aqui.");
  const metodo = direto ? metodoPagamentoSchema.exclude(["CREDITO"]).parse(direto.metodo) : null;
  const integrantes = await banco.select({ nome: competidores.nome }).from(inscricao_membros).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id))
    .where(eq(inscricao_membros.inscricao_id, inscricao.id)).orderBy(asc(inscricao_membros.ordem_na_equipe));
  const [lugar] = await banco.select({ posicao: ordem_chamada.posicao }).from(ordem_chamada).innerJoin(voltas_baterias, eq(voltas_baterias.id, ordem_chamada.volta_id))
    .where(and(eq(ordem_chamada.inscricao_id, inscricao.id), inArray(ordem_chamada.status, ["AGUARDANDO", "NA_BRETE"]), inArray(voltas_baterias.status, ["EM_ANDAMENTO", "PAUSADA"])));
  const gastos = credito ? await banco.select({ id: creditos_competidores.id }).from(creditos_competidores).where(eq(creditos_competidores.utilizado_inscricao_id, inscricao.id)) : [];
  const [sobra] = gastos.length ? await banco.select({ valor: creditos_competidores.valor_centavos }).from(creditos_competidores)
    .where(and(isNotNull(creditos_competidores.credito_origem_id), inArray(creditos_competidores.credito_origem_id, gastos.map(({ id }) => id)), eq(creditos_competidores.utilizado, 0))) : [];
  return documentoInscricao({
    ...identificacao, codigo: inscricao.codigo_formacao, integrantes: integrantes.map(({ nome }) => nome), posicao: lugar?.posicao ?? null,
    // O preço da inscrição. A taxa do pagamento online é do provedor e fica no recibo dele.
    valorCentavos: inscricao.valor_devido_centavos, creditoCentavos: credito?.valor ?? 0, saldoCreditoCentavos: sobra?.valor ?? 0,
    pagamento: metodo === null ? "CRÉDITO" : metodo === "DINHEIRO" ? "DINHEIRO" : metodo === "PIX" ? "PIX" : "CARTÃO",
    origemPortal: portalUrl, turbo: inscricao.modo_turbo === 1, recompra: inscricao.is_recompra === 1,
  });
}

/** Recibo da SPEC 8.2. O código e a assinatura por PIN já estão gravados, então toda via é igual. */
export async function documentoDaPremiacao(banco: Leitor, escopo: Escopo, premiacaoId: string): Promise<{ recibo_codigo: string; linhas: LinhaImpressa[] }> {
  const [linha] = await banco.select({ premio: premiacoes_homologadas, modalidade: modalidades.nome, inscricao: inscricoes.codigo_formacao, diretor: usuarios.nome, evento: rodeios.nome, entidade: tenants.nome_entidade }).from(premiacoes_homologadas)
    .innerJoin(modalidades, eq(modalidades.id, premiacoes_homologadas.modalidade_id)).innerJoin(inscricoes, eq(inscricoes.id, premiacoes_homologadas.inscricao_id)).innerJoin(usuarios, eq(usuarios.id, premiacoes_homologadas.homologado_por))
    .innerJoin(rodeios, eq(rodeios.id, premiacoes_homologadas.rodeio_id)).innerJoin(tenants, eq(tenants.id, premiacoes_homologadas.tenant_id))
    .where(and(eq(premiacoes_homologadas.id, premiacaoId), eq(premiacoes_homologadas.rodeio_id, escopo.rodeio_id), eq(premiacoes_homologadas.tenant_id, escopo.tenant_id)));
  if (!linha?.premio.recibo_codigo) throw new ErroDocumento(404, "Premiação não encontrada.");
  const { premio, ...identificacao } = linha;
  const { recibo_codigo } = linha.premio;
  return { recibo_codigo, linhas: documentoPremiacao({ ...identificacao, codigo: recibo_codigo, forca: premio.forca, colocacao: premio.por_acordo_racha === 1 ? "RACHA" : premio.colocacao,
    valorCentavos: premio.valor_premio_centavos, homologadoEm: premio.homologado_por_pin_em }) };
}

/** Comprovante da SPEC 8.3. Só depois de fechado, quando os números não mudam mais. */
export function documentoDoTurno({ turno, identificacao, conferencia: { totais_centavos: totais, esperado_centavos, declarado_centavos } }: Awaited<ReturnType<typeof lerTurno>>): LinhaImpressa[] {
  if (!turno.fechado_em || declarado_centavos === null) throw new ErroDocumento(409, "Feche o turno antes de imprimir o comprovante.");
  return documentoCaixa({
    ...identificacao, abertoEm: turno.aberto_em, fechadoEm: turno.fechado_em, saldoInicialCentavos: turno.saldo_inicial_centavos,
    totaisCentavos: { DINHEIRO: totais.DINHEIRO, PIX: totais.PIX, CARTAO: totais.CARTAO_CREDITO + totais.CARTAO_DEBITO }, creditoCentavos: totais.CREDITO,
    esperadoCentavos: esperado_centavos, declaradoCentavos: declarado_centavos,
  });
}
