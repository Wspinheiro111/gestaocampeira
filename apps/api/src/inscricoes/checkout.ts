import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { checkoutSchema, cobrancaPublicaSchema, formaOnlineSchema, lotePrecoSchema, metodoOnlineSchema, rodeioPublicoSchema, situacaoCobrancaSchema, statusRodeioSchema, TERMO_INSCRICAO, tipoMotorSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { CobrancaPublica, FormaOnline, MetodoOnline, ParteCobranca, PlanoPagamento, PrecoPublico, RodeioPublico } from "@gestao-campeira/contracts";
import { dividirEmCobrancas, parcelarNoCartao, precoComTaxas, precoDoLote, validatePaymentMethodWindow, vencimentosMensais } from "@gestao-campeira/engines";
import { categorias, cobrancas_online, entidades_tradicionalistas, inscricao_membros, inscricoes, modalidades, mutation_receipts, openDatabase, rodeios, tenants, transacoes_financeiras } from "@gestao-campeira/db";
import { acharProvedor } from "../adapters/index.js";
import type { Pagamentos, Provedor } from "../adapters/index.js";
import { CobrancaInexistente, FalhaProvedor } from "../adapters/pagamento.js";
import type { CobrancaCriada } from "../adapters/pagamento.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { cobrarComAcesso } from "../financeiro/credenciais.js";
import { lerContaVigente, provedorQueRecebe, RESERVA_MS } from "../financeiro/recebimento.js";
import { jsonCanonico } from "../prefila/rotas.js";
import { conferirEquipe, ErroInscricao, exigirModalidadeAberta, gravarCadastro, proximoCodigo } from "./equipe.js";
import type { Categoria, Modalidade, Transacao } from "./equipe.js";
import { cadastrosDoPortal, registrarAceiteDoResponsavel } from "./portal.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Rodeio = typeof rodeios.$inferSelect;
type Entidade = typeof tenants.$inferSelect;
/** `partes` são as transações que vêm depois da primeira, na ordem. Falta nos recibos antigos, que só tinham uma. */
const reciboSchema = z.strictObject({ inscricao_id: uuidV7Schema, transacao_id: uuidV7Schema, partes: z.array(uuidV7Schema).default([]) });
const slugSchema = z.string().trim().min(1).max(120);
const DIAS_PARA_PAGAR = 2;
type Pagador = z.infer<typeof checkoutSchema>["pagador"];
/** Cobrança paga cuja inscrição ainda não entrou na prova, ou que a secretaria decidiu devolver. */
const SITUACAO_PAGA: Readonly<Record<string, z.infer<typeof situacaoCobrancaSchema>>> = { PENDENTE: "PAGA_AGUARDANDO_SECRETARIA", PARCIAL: "PAGA_AGUARDANDO_SECRETARIA", CANCELADO: "PAGA_A_DEVOLVER", ESTORNADO: "PAGA_A_DEVOLVER" };

/** Data civil de Brasília, que não tem mais horário de verão. */
const diaCivil = (agora: Date, dias = 0) => new Date(agora.getTime() - 3 * 3_600_000 + dias * 86_400_000).toISOString().slice(0, 10);
/** Vencimento sem passar do primeiro dia do rodeio. */
function vencimento(dataInicio: string, agora: Date): string {
  const limite = diaCivil(agora, DIAS_PARA_PAGAR);
  return limite < dataInicio ? limite : dataInicio;
}
/** As parcelas mensais precisam terminar antes do rodeio começar: a inscrição só vai a sorteio quando está inteira. */
const vencimentosPix = (dataInicio: string, agora: Date, parcelas: number) => vencimentosMensais(vencimento(dataInicio, agora), parcelas, new Date(Date.parse(dataInicio) - 86_400_000).toISOString().slice(0, 10));

const lerLotes = (modalidade: Modalidade) => modalidade.lotes_json === null ? [] : z.array(lotePrecoSchema).parse(JSON.parse(modalidade.lotes_json));
/** Preço da internet hoje. A categoria com valor próprio não segue os lotes da prova. */
function valorOnline(modalidade: Modalidade, categoria: Categoria | null, agora: Date): ReturnType<typeof precoDoLote> {
  const proprio = categoria?.valor_override_centavos ?? null;
  return proprio === null ? precoDoLote(modalidade.valor_online_centavos, lerLotes(modalidade), diaCivil(agora)) : { valorCentavos: proprio, ate: null, proximoCentavos: null };
}

/** Taxas da entidade. Fora do modelo de split, a plataforma não retém taxa sobre a inscrição. */
const regraDePreco = (entidade: Entidade, rodeio: Rodeio, valorBaseCentavos: number) => ({
  valorBaseCentavos, taxaPlataformaBps: rodeio.modelo_cobranca === "SPLIT_COM_PISO" ? entidade.taxa_split_padrao_bps : 0, repassarTaxaCompetidor: entidade.repassar_taxa_competidor === 1,
});
type Oferta = { valores: NonNullable<ReturnType<typeof dividirEmCobrancas>>; vencimentos: string[] };
/** Cobranças que o plano gera hoje, já com valor e vencimento. É a mesma conta na vitrine e na gravação. Nulo quando a forma não está disponível. */
function montarPlano({ taxas, adapter }: Provedor, { entidade, rodeio, base, agora, cartao }: { entidade: Entidade; rodeio: Rodeio; base: number; agora: Date; cartao: boolean }, metodo: MetodoOnline, forma: FormaOnline, partes: number): Oferta | null {
  if (base <= 0 || (metodo === "CARTAO_CREDITO" && !cartao)) return null;
  const regra = regraDePreco(entidade, rodeio, base), primeiro = vencimento(rodeio.data_inicio, agora);
  if (forma === "UNICA") {
    const valor = precoComTaxas({ ...regra, taxas: metodo === "PIX" ? taxas.pix : taxas.cartao });
    return valor && { valores: [valor], vencimentos: [primeiro] };
  }
  if (forma === "CARTAO_PARCELADO") {
    // Quando o provedor divide o cartão na página dele, a inscrição continua sendo uma cobrança só.
    const valor = !adapter.parcelaNaPagina && partes >= 2 && partes <= rodeio.cartao_parcelas_max ? parcelarNoCartao({ ...regra, parcelas: partes, taxas: taxas.cartao_parcelado }) : null;
    // O cartão é autorizado de uma vez: o vencimento é o da autorização, e o banco cuida das faturas seguintes.
    return valor && { valores: Array.from({ length: partes }, () => valor), vencimentos: Array.from({ length: partes }, () => primeiro) };
  }
  if (forma === "PIX_DIVIDIDO" ? rodeio.pix_dividido !== 1 || partes < 2 : partes < 2 || partes > rodeio.pix_parcelas_max) return null;
  const vencimentos = forma === "PIX_DIVIDIDO" ? Array.from({ length: partes }, () => primeiro) : vencimentosPix(rodeio.data_inicio, agora, partes);
  const valores = dividirEmCobrancas({ ...regra, partes, taxas: taxas.pix });
  return valores && vencimentos && { valores, vencimentos };
}
const quantasPartes = (plano: PlanoPagamento, equipe: number) => plano.forma === "UNICA" ? 1 : plano.forma === "PIX_DIVIDIDO" ? equipe : plano.parcelas;
const somar = (valores: Oferta["valores"]) => valores.reduce((soma, { valorBrutoCentavos }) => soma + valorBrutoCentavos, 0);

const valorBalcao = (modalidade: Modalidade, categoria: Categoria | null) => categoria?.valor_override_centavos ?? modalidade.valor_balcao_centavos;

async function localizarRodeio(tx: Transacao, slug: string): Promise<{ rodeio: Rodeio; entidade: Entidade } | null> {
  const [linha] = await tx.select({ rodeio: rodeios, entidade: tenants }).from(rodeios).innerJoin(tenants, eq(tenants.id, rodeios.tenant_id))
    .where(and(eq(rodeios.slug, slug), eq(tenants.ativo, 1)));
  return linha && linha.rodeio.status !== "RASCUNHO" ? linha : null;
}

async function lerCobranca(tx: Transacao, pagamentos: Pagamentos | undefined, inscricaoId: string, slug: string): Promise<CobrancaPublica | null> {
  const linhas = await tx.select({ cobranca: cobrancas_online, transacao: transacoes_financeiras, inscricao: inscricoes, modalidade: modalidades.nome }).from(cobrancas_online)
    .innerJoin(transacoes_financeiras, eq(transacoes_financeiras.id, cobrancas_online.transacao_id)).innerJoin(inscricoes, eq(inscricoes.id, cobrancas_online.inscricao_id))
    .innerJoin(modalidades, eq(modalidades.id, inscricoes.modalidade_id)).innerJoin(rodeios, eq(rodeios.id, cobrancas_online.rodeio_id))
    .where(and(eq(cobrancas_online.inscricao_id, inscricaoId), eq(rodeios.slug, slug))).orderBy(asc(transacoes_financeiras.parcela_numero));
  const [linha] = linhas;
  if (!linha) return null;
  const { cobranca, transacao, inscricao } = linha, forma = formaOnlineSchema.parse(cobranca.forma);
  // Depois de paga, completada no balcão ou desfeita, os códigos que sobraram não podem mais ser pagos por engano.
  const emAberto = inscricao.status_pagamento === "PENDENTE" || inscricao.status_pagamento === "PARCIAL";
  const partes = linhas.map(({ cobranca, transacao }, indice): ParteCobranca => {
    const aberta = emAberto && transacao.status === "PENDENTE" && cobranca.status === "ABERTA";
    return { numero: transacao.parcela_numero ?? indice + 1, parcelas: 1, valor_total_centavos: transacao.valor_bruto_centavos, vence_em: cobranca.vence_em,
      situacao: transacao.status === "PAGO" ? "PAGA" : transacao.status === "ESTORNADO" ? "ESTORNADA" : transacao.status === "CANCELADO" || !emAberto ? "CANCELADA" : aberta ? "AGUARDANDO_PAGAMENTO" : "EM_PREPARACAO",
      pix_copia_e_cola: aberta ? cobranca.pix_copia_e_cola : null, url_pagamento: aberta ? cobranca.url_pagamento : null };
  });
  const total = partes.reduce((soma, { valor_total_centavos }) => soma + valor_total_centavos, 0), todas = (situacao: ParteCobranca["situacao"]) => partes.every((parte) => parte.situacao === situacao);
  const algumaPaga = partes.some(({ situacao }) => situacao === "PAGA"), primeira = partes.find(({ situacao }) => situacao !== "PAGA") ?? partes[0];
  const situacao = (): z.infer<typeof situacaoCobrancaSchema> => {
    if (algumaPaga && inscricao.status_pagamento === "PAGO") return "PAGA";
    if (todas("PAGA") || (algumaPaga && !emAberto)) return SITUACAO_PAGA[inscricao.status_pagamento] ?? "PAGA";
    if (algumaPaga) return "PAGA_EM_PARTE";
    if (partes.some((parte) => parte.situacao === "ESTORNADA")) return "ESTORNADA";
    return todas("CANCELADA") ? "CANCELADA" : partes.some((parte) => parte.situacao === "EM_PREPARACAO") ? "EM_PREPARACAO" : "AGUARDANDO_PAGAMENTO";
  };
  const doPlano = forma === "CARTAO_PARCELADO" && primeira ? [{ ...primeira, numero: 1, parcelas: partes.length, valor_total_centavos: total }] : partes;
  const unica = doPlano.length === 1 ? doPlano[0] : undefined;
  return cobrancaPublicaSchema.parse({
    inscricao_id: inscricao.id, codigo_formacao: inscricao.codigo_formacao, modalidade: linha.modalidade, metodo: transacao.metodo, situacao: situacao(),
    valor_inscricao_centavos: inscricao.valor_devido_centavos, valor_total_centavos: total, vence_em: primeira?.vence_em ?? cobranca.vence_em,
    pix_copia_e_cola: unica?.pix_copia_e_cola ?? null, url_pagamento: unica?.url_pagamento ?? null, demonstracao: acharProvedor(pagamentos, cobranca.provider)?.adapter.demonstracao ?? cobranca.provider === "SANDBOX", forma, partes: doPlano, provedor: cobranca.provider,
  });
}

/**
 * Pede ao provedor, uma única vez, a cobrança de uma parte ou, no cartão parcelado, a de todas as parcelas juntas. A reserva impede dois pedidos simultâneos; se o processo cair no meio,
 * ela vence e a próxima tentativa procura no provedor antes de criar outra.
 */
async function garantirCobranca(banco: Banco, pagamentos: Pagamentos, transacoes: readonly [string, ...string[]], { nome, cpf }: Pagador, email: string | null): Promise<"PRONTA" | "EM_CURSO"> {
  const [transacaoId] = transacoes, emPreparo = inArray(cobrancas_online.status, ["CRIANDO", "FALHOU"]);
  const pedido = await repetirTransacao(() => banco.transaction(async (tx) => {
    const linhas = await tx.select({ cobranca: cobrancas_online, transacao: transacoes_financeiras, codigo: inscricoes.codigo_formacao, rodeio: rodeios, entidade: tenants })
      .from(cobrancas_online).innerJoin(transacoes_financeiras, eq(transacoes_financeiras.id, cobrancas_online.transacao_id)).innerJoin(inscricoes, eq(inscricoes.id, cobrancas_online.inscricao_id))
      .innerJoin(rodeios, eq(rodeios.id, cobrancas_online.rodeio_id)).innerJoin(tenants, eq(tenants.id, cobrancas_online.tenant_id)).where(inArray(cobrancas_online.transacao_id, [...transacoes]));
    const linha = linhas.find(({ transacao }) => transacao.id === transacaoId);
    if (!linha || linhas.length !== transacoes.length) throw new Error("Cobrança ausente.");
    // No cartão parcelado, os avisos das parcelas podem chegar antes da resposta à criação do plano: só o que ainda está em preparo precisa ser completado.
    const pendentes = linhas.filter(({ cobranca, transacao }) => ["CRIANDO", "FALHOU"].includes(cobranca.status) && transacao.status === "PENDENTE").map(({ transacao }) => transacao.id);
    if (!pendentes.length) return "PRONTA" as const;
    // Uma parcela que já teve notícia do provedor prova que o plano existe lá. Daí em diante só se recupera, nunca se cria outro.
    const identificadas = linhas.flatMap(({ transacao }) => transacao.gateway_payment_id ? [{ indice: transacoes.indexOf(transacao.id), id: transacao.gateway_payment_id }] : []);
    const jaExiste = identificadas.length > 0 || pendentes.length < linhas.length;
    if (linha.rodeio.status !== "INSCRICOES_ABERTAS") { if (jaExiste) return "PRONTA" as const; throw new ErroInscricao(409, "As inscrições online deste rodeio estão encerradas."); }
    // A conta pode ter sido trocada ou suspensa depois da inscrição. Sem repasse, a parte do CTG ficaria com a plataforma.
    const provedor = provedorQueRecebe(pagamentos, linha.entidade);
    if (!provedor) { if (jaExiste) return "PRONTA" as const; throw new ErroInscricao(409, "Sua inscrição está guardada, mas este rodeio não está recebendo pagamento online agora. Procure a secretaria."); }
    const { adapter } = provedor;
    if (linha.cobranca.provider !== adapter.provider) { if (jaExiste) return "PRONTA" as const; throw new ErroInscricao(409, "O provedor de pagamento mudou. Faça uma nova inscrição."); }
    const contaId = adapter.exigeSubconta ? (await lerContaVigente(tx, linha.entidade.id))?.id ?? null : null;
    const agora = new Date(), carteira = adapter.exigeSubconta ? linha.entidade.gateway_subaccount_id : null, metodo = metodoOnlineSchema.parse(linha.transacao.metodo);
    // O prazo do cartão vale na hora de criar a cobrança, não só na da inscrição: repetir o pedido dias depois não o estica.
    const janela = validatePaymentMethodWindow(linha.rodeio.data_inicio, agora.toISOString(), linha.rodeio.aceitar_cartao_online === 1, linha.rodeio.cartao_cutoff_dias_antes);
    if (linhas.some(({ cobranca, transacao }) => pendentes.includes(transacao.id) && cobranca.reservada_ate !== null && cobranca.reservada_ate >= agora.toISOString())) return "EM_CURSO" as const;
    const reserva = await tx.update(cobrancas_online).set({ reservada_ate: new Date(agora.getTime() + RESERVA_MS).toISOString(), tentativas: sql`${cobrancas_online.tentativas} + 1`, updated_at: agora.toISOString() })
      .where(and(inArray(cobrancas_online.transacao_id, pendentes), emPreparo, or(isNull(cobrancas_online.reservada_ate), lt(cobrancas_online.reservada_ate, agora.toISOString())))).returning({ id: cobrancas_online.transacao_id });
    if (reserva.length !== pendentes.length) throw new Error("A reserva da cobrança não alcançou todas as partes em preparo.");
    return { provedor, contaId, pendentes, identificadas, recusa: jaExiste ? null : janela.motivoBloqueioCartao ?? null, cobranca: { referencia: transacaoId, metodo, valor_centavos: linha.transacao.valor_bruto_centavos, vence_em: linha.cobranca.vence_em,
      descricao: `Inscrição ${linha.codigo} — ${linha.rodeio.nome}`.slice(0, 200), pagador: { nome, documento: cpf }, criar: !jaExiste && (metodo === "PIX" || janela.cartaoPermitido),
      repasse: carteira ? { carteira, valor_centavos: linha.transacao.valor_liquido_ctg_centavos, plataforma_centavos: linha.transacao.taxa_plataforma_centavos } : null, parcelas: transacoes.length > 1 ? transacoes : [],
      email, vezes_max: linha.rodeio.cartao_parcelas_max, url_retorno: provedor.portal && `${provedor.portal}/r/${linha.rodeio.slug}?inscricao=${linha.cobranca.inscricao_id}` } };
  }));
  if (typeof pedido === "string") return pedido;
  const { provedor, contaId, cobranca, pendentes, identificadas, recusa } = pedido, pendente = and(inArray(cobrancas_online.transacao_id, pendentes), emPreparo);
  let criada: CobrancaCriada;
  try {
    criada = await cobrarComAcesso(banco, provedor, contaId, (acesso) => provedor.adapter.obterOuCriar({ ...cobranca, acesso }));
    const { parcelas } = criada;
    if (transacoes.length > 1 && (parcelas.length !== transacoes.length || identificadas.some(({ indice, id }) => parcelas[indice] !== id))) throw new FalhaProvedor("O plano encontrado no provedor não é o das parcelas já avisadas.");
  } catch (erro) {
    await repetirTransacao(() => banco.update(cobrancas_online).set({ status: "FALHOU", reservada_ate: null, updated_at: new Date().toISOString() }).where(pendente));
    if (erro instanceof CobrancaInexistente && recusa) throw new ErroInscricao(409, recusa);
    throw erro;
  }
  await repetirTransacao(() => banco.transaction(async (tx) => {
    // O aviso de pagamento pode chegar antes desta gravação; nesse caso a transação já guarda o identificador do provedor.
    const alterada = await tx.update(cobrancas_online).set({ status: "ABERTA", reservada_ate: null, pix_copia_e_cola: criada.pix_copia_e_cola, url_pagamento: criada.url_pagamento, updated_at: new Date().toISOString() })
      .where(pendente).returning({ id: cobrancas_online.transacao_id });
    for (const { id } of alterada) {
      const gateway_payment_id = transacoes.length > 1 ? criada.parcelas[transacoes.indexOf(id)] : criada.gateway_payment_id;
      // Na página do provedor o pagamento só ganha número quando a pessoa paga; o aviso traz.
      if (gateway_payment_id === null) continue;
      if (!gateway_payment_id) throw new Error("O provedor não identificou todas as parcelas.");
      await tx.update(transacoes_financeiras).set({ gateway_payment_id }).where(eq(transacoes_financeiras.id, id));
    }
  }));
  return "PRONTA";
}

export function registrarCheckout(api: FastifyInstance, banco: Banco, pagamentos: Pagamentos | undefined): void {
  api.get("/api/v1/publico/rodeios/:slug", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.object({ slug: slugSchema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    const dados = await banco.transaction(async (tx): Promise<RodeioPublico | null> => {
      const encontrado = await localizarRodeio(tx, params.data.slug);
      if (!encontrado) return null;
      const { rodeio, entidade } = encontrado;
      const provas = await tx.select().from(modalidades).where(and(eq(modalidades.rodeio_id, rodeio.id), eq(modalidades.tenant_id, entidade.id))).orderBy(asc(modalidades.ordem_exibicao), asc(modalidades.nome));
      const faixas = provas.length ? await tx.select().from(categorias).where(inArray(categorias.modalidade_id, provas.map(({ id }) => id))).orderBy(asc(categorias.nome)) : [];
      const agora = new Date(), janela = validatePaymentMethodWindow(rodeio.data_inicio, agora.toISOString(), rodeio.aceitar_cartao_online === 1, rodeio.cartao_cutoff_dias_antes);
      const recebe = provedorQueRecebe(pagamentos, entidade);
      const preco = (modalidade: Modalidade, categoria: Categoria | null): PrecoPublico => {
        const { valorCentavos: base, ate, proximoCentavos } = valorOnline(modalidade, categoria, agora);
        const oferta = (metodo: MetodoOnline, forma: FormaOnline, partes: number) => recebe ? montarPlano(recebe, { entidade, rodeio, base, agora, cartao: janela.cartaoPermitido }, metodo, forma, partes) : null;
        const total = (metodo: MetodoOnline) => { const unica = oferta(metodo, "UNICA", 1); return unica && somar(unica.valores); };
        const opcoes = <T,>(maximo: number, montar: (parcelas: number) => T | null) => Array.from({ length: Math.max(0, maximo - 1) }, (_, indice) => montar(indice + 2)).filter((item): item is T & {} => item !== null);
        const dividido = modalidade.tamanho_equipe > 1 ? oferta("PIX", "PIX_DIVIDIDO", modalidade.tamanho_equipe) : null;
        return {
          inscricao_centavos: base, total_pix_centavos: total("PIX"), total_cartao_centavos: total("CARTAO_CREDITO"), balcao_centavos: valorBalcao(modalidade, categoria),
          lote: ate !== null && proximoCentavos !== null ? { ate, proximo_centavos: proximoCentavos } : null,
          pix_dividido: dividido && { valores_centavos: dividido.valores.map(({ valorBrutoCentavos }) => valorBrutoCentavos) },
          pix_parcelado: opcoes(rodeio.pix_parcelas_max, (parcelas) => {
            const plano = oferta("PIX", "PIX_PARCELADO", parcelas);
            return plano && { parcelas: plano.valores.map(({ valorBrutoCentavos }, indice) => ({ valor_centavos: valorBrutoCentavos, vence_em: plano.vencimentos[indice] ?? rodeio.data_inicio })) };
          }),
          cartao_parcelado: opcoes(rodeio.cartao_parcelas_max, (parcelas) => {
            const plano = oferta("CARTAO_CREDITO", "CARTAO_PARCELADO", parcelas), [parcela] = plano?.valores ?? [];
            return plano && parcela ? { parcelas, valor_parcela_centavos: parcela.valorBrutoCentavos, total_centavos: somar(plano.valores) } : null;
          }),
        };
      };
      return rodeioPublicoSchema.parse({
        nome: rodeio.nome, slug: rodeio.slug, entidade: entidade.nome_entidade, local_parque: rodeio.local_parque, cidade: rodeio.cidade, uf: rodeio.uf, data_inicio: rodeio.data_inicio, data_fim: rodeio.data_fim,
        status: statusRodeioSchema.parse(rodeio.status), inscricoes_abertas: rodeio.status === "INSCRICOES_ABERTAS", termo: TERMO_INSCRICAO,
        pagamento_online: { disponivel: recebe !== null, demonstracao: recebe?.adapter.demonstracao ?? false, cartao: recebe !== null && janela.cartaoPermitido, motivo_bloqueio_cartao: janela.motivoBloqueioCartao ?? null, dias_ate_inicio: janela.diasAteInicio,
          provedor: recebe?.adapter.provider ?? null, exige_email: recebe?.adapter.exigeEmail ?? false, cartao_vezes_na_pagina: recebe?.adapter.parcelaNaPagina && janela.cartaoPermitido ? rodeio.cartao_parcelas_max : null },
        modalidades: provas.map((modalidade) => ({
          id: modalidade.id, nome: modalidade.nome, tipo_motor: tipoMotorSchema.parse(modalidade.tipo_motor), tamanho_equipe: modalidade.tamanho_equipe, porteira_aberta: modalidade.porteira_fechada_em === null, preco: preco(modalidade, null),
          recompra: modalidade.permite_recompra === 1 && modalidade.valor_recompra_centavos !== null && modalidade.max_recompras > 0 ? { valor_centavos: modalidade.valor_recompra_centavos, maximo: modalidade.max_recompras } : null,
          categorias: faixas.filter(({ modalidade_id }) => modalidade_id === modalidade.id).map((categoria) => ({
            id: categoria.id, nome: categoria.nome, idade_min: categoria.idade_min, idade_max: categoria.idade_max, genero: categoria.genero, exige_responsavel_menor: categoria.exige_responsavel_menor === 1, preco: preco(modalidade, categoria),
          })),
        })),
      });
    });
    if (!dados) return reply.code(404).send({ erro: "Rodeio não encontrado." });
    return reply.header("cache-control", "no-store").send(dados);
  });

  api.get("/api/v1/publico/rodeios/:slug/cobrancas/:inscricaoId", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.object({ slug: slugSchema, inscricaoId: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Cobrança inválida." });
    const cobranca = await banco.transaction((tx) => lerCobranca(tx, pagamentos, params.data.inscricaoId, params.data.slug));
    if (!cobranca) return reply.code(404).send({ erro: "Cobrança não encontrada." });
    return reply.header("cache-control", "no-store").send(cobranca);
  });

  api.post("/api/v1/publico/rodeios/:slug/checkout", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.object({ slug: slugSchema }).safeParse(request.params);
    const corpo = checkoutSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira os dados da inscrição, o pagador e o aceite do termo." });
    const { slug } = params.data;
    const { client_mutation_id, pagador, plano, valor_previsto_centavos, email_pagador, ...entrada } = corpo.data;
    // Um pedido repetido que começou antes de existir plano continua reconhecido pelo mesmo resumo.
    const { plano: _plano, ...semPlano } = corpo.data, pedido = plano.forma === "UNICA" ? semPlano : corpo.data;
    if (!pagamentos) return reply.code(503).send({ erro: "O pagamento online não está disponível neste portal." });
    try {
      const recibo = await repetirTransacao(() => banco.transaction(async (tx) => {
        const encontrado = await localizarRodeio(tx, slug);
        if (!encontrado) throw new ErroInscricao(404, "Rodeio não encontrado.");
        const { rodeio, entidade } = encontrado;
        const escopo = { tenant_id: entidade.id, rodeio_id: rodeio.id };
        const hash = createHash("sha256").update(jsonCanonico(["checkout", rodeio.id, pedido])).digest("hex");
        const [anterior] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
        if (anterior) {
          if (anterior.tenant_id !== entidade.id || anterior.request_hash !== hash) throw new ErroInscricao(409, "Identificador da solicitação já utilizado.");
          return reciboSchema.parse(JSON.parse(anterior.result_json));
        }
        if (rodeio.status !== "INSCRICOES_ABERTAS") throw new ErroInscricao(409, "As inscrições online deste rodeio estão encerradas.");
        const provedor = provedorQueRecebe(pagamentos, entidade);
        if (!provedor) throw new ErroInscricao(409, "Este rodeio ainda não recebe pagamento online. Procure a secretaria.");
        if (provedor.adapter.exigeEmail && !email_pagador) throw new ErroInscricao(422, "Informe o e-mail de quem vai pagar.");
        if (entrada.termo_aceite_versao !== TERMO_INSCRICAO.versao) throw new ErroInscricao(409, "O termo de inscrição foi atualizado. Leia e aceite a versão atual.");
        const agora = new Date(), registrado_em = agora.toISOString();
        const janela = validatePaymentMethodWindow(rodeio.data_inicio, registrado_em, rodeio.aceitar_cartao_online === 1, rodeio.cartao_cutoff_dias_antes);
        if (entrada.metodo === "CARTAO_CREDITO" && !janela.cartaoPermitido) throw new ErroInscricao(409, janela.motivoBloqueioCartao ?? "O pagamento com cartão está encerrado. Utilize Pix.");
        const { modalidade, categoria } = await exigirModalidadeAberta(tx, { ...escopo, modalidade_id: entrada.modalidade_id, categoria_id: entrada.categoria_id ?? null });
        const membros = registrarAceiteDoResponsavel(await conferirEquipe(tx, { membros: entrada.membros, modalidade, categoria, dataInicio: rodeio.data_inicio, permiteTurboSimplificado: false }), registrado_em);
        if (entrada.entidade_representada_id) {
          const [representada] = await tx.select({ id: entidades_tradicionalistas.id }).from(entidades_tradicionalistas).where(eq(entidades_tradicionalistas.id, entrada.entidade_representada_id));
          if (!representada) throw new ErroInscricao(422, "Entidade tradicionalista inválida.");
        }
        const { valorCentavos: base } = valorOnline(modalidade, categoria, agora);
        if (base === 0) throw new ErroInscricao(409, "Esta modalidade não tem cobrança online. Procure a secretaria.");
        const oferta = montarPlano(provedor, { entidade, rodeio, base, agora, cartao: janela.cartaoPermitido }, entrada.metodo, plano.forma, quantasPartes(plano, modalidade.tamanho_equipe));
        if (!oferta) throw new ErroInscricao(409, plano.forma === "UNICA" ? "O valor desta modalidade não cobre as taxas do pagamento online. Procure a secretaria." : "Esta forma de pagamento não está mais disponível. Recarregue a página e escolha outra.");
        if (valor_previsto_centavos !== undefined && valor_previsto_centavos !== somar(oferta.valores)) throw new ErroInscricao(409, "O valor da inscrição mudou. Recarregue a página e confira o novo valor.");
        const equipe = await cadastrosDoPortal(tx, membros, registrado_em);
        const existentes = await tx.select({ codigo: inscricoes.codigo_formacao }).from(inscricoes).where(and(eq(inscricoes.tenant_id, entidade.id), eq(inscricoes.rodeio_id, rodeio.id)));
        const inscricao_id = v7(), transacao_id = v7(), partes = oferta.valores.slice(1).map(() => v7());
        for (const { cadastro } of equipe) await gravarCadastro(tx, cadastro);
        await tx.insert(inscricoes).values({
          id: inscricao_id, client_mutation_id, ...escopo, modalidade_id: modalidade.id, categoria_id: categoria?.id ?? null, codigo_formacao: proximoCodigo("ON", existentes.map(({ codigo }) => codigo)),
          entidade_representada_id: entrada.entidade_representada_id ?? null, status_pagamento: "PENDENTE", valor_devido_centavos: base, valor_pago_centavos: 0,
          termo_aceite_versao: entrada.termo_aceite_versao, termo_aceite_em: registrado_em, termo_aceite_ip: request.ip, created_at: registrado_em, updated_at: registrado_em,
        });
        await tx.insert(inscricao_membros).values(equipe.map(({ membro, cadastro }, indice) => ({ id: v7(), inscricao_id, competidor_id: cadastro.competidor.id, ordem_na_equipe: indice + 1,
          nome_cavalo_opcional: membro.nome_cavalo_opcional ?? null, chave_cavalo_compartilhado: membro.chave_cavalo_compartilhado ?? null })));
        const total = oferta.valores.length > 1 ? oferta.valores.length : null;
        for (const [indice, id] of [transacao_id, ...partes].entries()) {
          const valor = oferta.valores[indice], vence_em = oferta.vencimentos[indice];
          if (!valor || !vence_em) throw new Error("Plano de pagamento incompleto.");
          await tx.insert(transacoes_financeiras).values({
            id, client_mutation_id: v7(), ...escopo, inscricao_id, tipo: "INSCRICAO", origem: "ONLINE", metodo: entrada.metodo, valor_bruto_centavos: valor.valorBrutoCentavos,
            taxa_plataforma_centavos: valor.taxaPlataformaCentavos, taxa_gateway_centavos: valor.taxaGatewayCentavos, valor_liquido_ctg_centavos: valor.valorLiquidoCtgCentavos, status: "PENDENTE", created_at: registrado_em,
            parcela_numero: total && indice + 1, parcela_total: total,
          });
          await tx.insert(cobrancas_online).values({ transacao_id: id, ...escopo, inscricao_id, provider: provedor.adapter.provider, vence_em, forma: plano.forma, created_at: registrado_em, updated_at: registrado_em });
        }
        const dados = { inscricao_id, transacao_id, partes };
        await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id: entidade.id, request_hash: hash, result_json: JSON.stringify(dados), created_at: registrado_em });
        return dados;
      }));
      // No Pix cada parte é uma cobrança, com o pagador dela. Uma de cada vez: se a terceira falhar, repetir o pedido retoma dali.
      const cobrancas: { transacoes: [string, ...string[]]; de: Pagador }[] = plano.forma === "CARTAO_PARCELADO" ? [{ transacoes: [recibo.transacao_id, ...recibo.partes], de: pagador }]
        : [recibo.transacao_id, ...recibo.partes].map((id, indice) => ({ transacoes: [id], de: (plano.forma === "PIX_DIVIDIDO" && indice > 0 ? plano.demais_pagadores[indice - 1] : undefined) ?? pagador }));
      let emCurso = false;
      for (const { transacoes, de } of cobrancas) emCurso = await garantirCobranca(banco, pagamentos, transacoes, de, email_pagador ?? null) === "EM_CURSO" || emCurso;
      if (emCurso) return reply.header("retry-after", "3").code(503).send({ erro: "A cobrança está sendo gerada. Aguarde alguns segundos e tente novamente." });
      return reply.header("cache-control", "no-store").code(201).send(await banco.transaction((tx) => lerCobranca(tx, pagamentos, recibo.inscricao_id, slug)));
    } catch (erro) {
      if (erro instanceof ErroInscricao) return reply.code(erro.status).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      if (erro instanceof FalhaProvedor) {
        request.log.warn({ id: request.id, motivo: erro.message }, "Provedor de pagamento não gerou a cobrança");
        return reply.header("retry-after", "10").code(502).send({ erro: "Sua inscrição foi guardada, mas a cobrança ainda não foi gerada. Tente novamente em instantes." });
      }
      throw erro;
    }
  });
}
