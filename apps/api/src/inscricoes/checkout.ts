import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { checkoutSchema, cobrancaPublicaSchema, metodoOnlineSchema, rodeioPublicoSchema, situacaoCobrancaSchema, statusRodeioSchema, TERMO_INSCRICAO, tipoMotorSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { CobrancaPublica, MetodoOnline, RodeioPublico } from "@gestao-campeira/contracts";
import { calculatePaymentSplit, estimateGatewayFee, validatePaymentMethodWindow } from "@gestao-campeira/engines";
import { categorias, cobrancas_online, entidades_tradicionalistas, inscricao_membros, inscricoes, modalidades, mutation_receipts, openDatabase, rodeios, tenants, transacoes_financeiras } from "@gestao-campeira/db";
import type { Pagamentos } from "../adapters/index.js";
import { FalhaProvedor } from "../adapters/pagamento.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { podeReceber, RESERVA_MS } from "../financeiro/recebimento.js";
import { jsonCanonico } from "../prefila/rotas.js";
import { conferirEquipe, ErroInscricao, exigirModalidadeAberta, gravarCadastro, localizarPorCpf, proximoCodigo, reconciliarCadastro } from "./equipe.js";
import type { Categoria, Modalidade, Transacao } from "./equipe.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Rodeio = typeof rodeios.$inferSelect;
type Entidade = typeof tenants.$inferSelect;
const reciboSchema = z.strictObject({ inscricao_id: uuidV7Schema, transacao_id: uuidV7Schema });
const slugSchema = z.string().trim().min(1).max(120);
const DIAS_PARA_PAGAR = 2;
/** Cobrança paga cuja inscrição ainda não entrou na prova, ou que a secretaria decidiu devolver. */
const SITUACAO_PAGA: Readonly<Record<string, z.infer<typeof situacaoCobrancaSchema>>> = { PENDENTE: "PAGA_AGUARDANDO_SECRETARIA", CANCELADO: "PAGA_A_DEVOLVER" };

/** Vencimento em data civil de Brasília, sem passar do primeiro dia do rodeio. */
function vencimento(dataInicio: string, agora: Date): string {
  const limite = new Date(agora.getTime() - 3 * 3_600_000 + DIAS_PARA_PAGAR * 86_400_000).toISOString().slice(0, 10);
  return limite < dataInicio ? limite : dataInicio;
}

/** Valores da inscrição online. Fora do modelo de split, a plataforma não retém taxa sobre a inscrição. */
function calcularPreco(taxas: Pagamentos["taxas"], entidade: Entidade, rodeio: Rodeio, base: number, metodo: MetodoOnline) {
  const taxaPlataformaBps = rodeio.modelo_cobranca === "SPLIT_COM_PISO" ? entidade.taxa_split_padrao_bps : 0;
  const repassarTaxaCompetidor = entidade.repassar_taxa_competidor === 1;
  const semProvedor = calculatePaymentSplit({ valorBaseCentavos: base, taxaPlataformaBps, taxaGatewayCentavos: 0, repassarTaxaCompetidor: true });
  const taxaGatewayCentavos = estimateGatewayFee({ valorCentavos: repassarTaxaCompetidor ? semProvedor.valorBrutoCentavos : base, repassarTaxaCompetidor, ...(metodo === "PIX" ? taxas.pix : taxas.cartao) });
  if (!repassarTaxaCompetidor && semProvedor.taxaPlataformaCentavos + taxaGatewayCentavos >= base) return null;
  return calculatePaymentSplit({ valorBaseCentavos: base, taxaPlataformaBps, taxaGatewayCentavos, repassarTaxaCompetidor });
}

const valorOnline = (modalidade: Modalidade, categoria: Categoria | null) => categoria?.valor_override_centavos ?? modalidade.valor_online_centavos;
const valorBalcao = (modalidade: Modalidade, categoria: Categoria | null) => categoria?.valor_override_centavos ?? modalidade.valor_balcao_centavos;

async function localizarRodeio(tx: Transacao, slug: string): Promise<{ rodeio: Rodeio; entidade: Entidade } | null> {
  const [linha] = await tx.select({ rodeio: rodeios, entidade: tenants }).from(rodeios).innerJoin(tenants, eq(tenants.id, rodeios.tenant_id))
    .where(and(eq(rodeios.slug, slug), eq(tenants.ativo, 1)));
  return linha && linha.rodeio.status !== "RASCUNHO" ? linha : null;
}

async function lerCobranca(tx: Transacao, inscricaoId: string, slug: string): Promise<CobrancaPublica | null> {
  const [linha] = await tx.select({ cobranca: cobrancas_online, transacao: transacoes_financeiras, inscricao: inscricoes, modalidade: modalidades.nome }).from(cobrancas_online)
    .innerJoin(transacoes_financeiras, eq(transacoes_financeiras.id, cobrancas_online.transacao_id)).innerJoin(inscricoes, eq(inscricoes.id, cobrancas_online.inscricao_id))
    .innerJoin(modalidades, eq(modalidades.id, inscricoes.modalidade_id)).innerJoin(rodeios, eq(rodeios.id, cobrancas_online.rodeio_id))
    .where(and(eq(cobrancas_online.inscricao_id, inscricaoId), eq(rodeios.slug, slug)));
  if (!linha) return null;
  const { cobranca, transacao, inscricao } = linha;
  const aberta = transacao.status === "PENDENTE" && cobranca.status === "ABERTA";
  return cobrancaPublicaSchema.parse({
    inscricao_id: inscricao.id, codigo_formacao: inscricao.codigo_formacao, modalidade: linha.modalidade, metodo: transacao.metodo,
    situacao: transacao.status === "PAGO" ? SITUACAO_PAGA[inscricao.status_pagamento] ?? "PAGA" : transacao.status === "ESTORNADO" ? "ESTORNADA" : transacao.status === "CANCELADO" ? "CANCELADA" : aberta ? "AGUARDANDO_PAGAMENTO" : "EM_PREPARACAO",
    valor_inscricao_centavos: inscricao.valor_devido_centavos, valor_total_centavos: transacao.valor_bruto_centavos, vence_em: cobranca.vence_em,
    pix_copia_e_cola: aberta ? cobranca.pix_copia_e_cola : null, url_pagamento: aberta ? cobranca.url_pagamento : null, demonstracao: cobranca.provider === "SANDBOX",
  });
}

/**
 * Pede a cobrança ao provedor uma única vez. A reserva impede dois pedidos simultâneos; se o processo cair no meio,
 * ela vence e a próxima tentativa procura no provedor antes de criar outra.
 */
async function garantirCobranca(banco: Banco, pagamentos: Pagamentos, transacaoId: string, { nome, cpf }: z.infer<typeof checkoutSchema>["pagador"]): Promise<"PRONTA" | "EM_CURSO"> {
  const { adapter } = pagamentos;
  const pendente = and(eq(cobrancas_online.transacao_id, transacaoId), inArray(cobrancas_online.status, ["CRIANDO", "FALHOU"]));
  const pedido = await repetirTransacao(() => banco.transaction(async (tx) => {
    const [linha] = await tx.select({ cobranca: cobrancas_online, transacao: transacoes_financeiras, codigo: inscricoes.codigo_formacao, rodeio: rodeios, entidade: tenants })
      .from(cobrancas_online).innerJoin(transacoes_financeiras, eq(transacoes_financeiras.id, cobrancas_online.transacao_id)).innerJoin(inscricoes, eq(inscricoes.id, cobrancas_online.inscricao_id))
      .innerJoin(rodeios, eq(rodeios.id, cobrancas_online.rodeio_id)).innerJoin(tenants, eq(tenants.id, cobrancas_online.tenant_id)).where(eq(cobrancas_online.transacao_id, transacaoId));
    if (!linha) throw new Error("Cobrança ausente.");
    if (!["CRIANDO", "FALHOU"].includes(linha.cobranca.status) || linha.transacao.status !== "PENDENTE") return "PRONTA" as const;
    if (linha.cobranca.provider !== adapter.provider) throw new ErroInscricao(409, "O provedor de pagamento mudou. Faça uma nova inscrição.");
    if (linha.rodeio.status !== "INSCRICOES_ABERTAS") throw new ErroInscricao(409, "As inscrições online deste rodeio estão encerradas.");
    // A conta pode ter sido trocada ou suspensa depois da inscrição. Sem repasse, a parte do CTG ficaria com a plataforma.
    if (!podeReceber(pagamentos, linha.entidade)) throw new ErroInscricao(409, "Sua inscrição está guardada, mas este rodeio não está recebendo pagamento online agora. Procure a secretaria.");
    const agora = new Date(), carteira = adapter.exigeSubconta ? linha.entidade.gateway_subaccount_id : null;
    const reserva = await tx.update(cobrancas_online).set({ reservada_ate: new Date(agora.getTime() + RESERVA_MS).toISOString(), tentativas: sql`${cobrancas_online.tentativas} + 1`, updated_at: agora.toISOString() })
      .where(and(pendente, or(isNull(cobrancas_online.reservada_ate), lt(cobrancas_online.reservada_ate, agora.toISOString())))).returning({ id: cobrancas_online.transacao_id });
    if (!reserva.length) return "EM_CURSO" as const;
    return { referencia: transacaoId, metodo: metodoOnlineSchema.parse(linha.transacao.metodo), valor_centavos: linha.transacao.valor_bruto_centavos, vence_em: linha.cobranca.vence_em,
      descricao: `Inscrição ${linha.codigo} — ${linha.rodeio.nome}`.slice(0, 200), pagador: { nome, documento: cpf },
      repasse: carteira ? { carteira, valor_centavos: linha.transacao.valor_liquido_ctg_centavos } : null };
  }));
  if (typeof pedido === "string") return pedido;
  let criada: Awaited<ReturnType<typeof adapter.obterOuCriar>>;
  try { criada = await adapter.obterOuCriar(pedido); }
  catch (erro) {
    await repetirTransacao(() => banco.update(cobrancas_online).set({ status: "FALHOU", reservada_ate: null, updated_at: new Date().toISOString() }).where(pendente));
    throw erro;
  }
  await repetirTransacao(() => banco.transaction(async (tx) => {
    // O aviso de pagamento pode chegar antes desta gravação; nesse caso a transação já guarda o identificador do provedor.
    const alterada = await tx.update(cobrancas_online).set({ status: "ABERTA", reservada_ate: null, pix_copia_e_cola: criada.pix_copia_e_cola, url_pagamento: criada.url_pagamento, updated_at: new Date().toISOString() })
      .where(pendente).returning({ id: cobrancas_online.transacao_id });
    if (alterada.length) await tx.update(transacoes_financeiras).set({ gateway_payment_id: criada.gateway_payment_id }).where(eq(transacoes_financeiras.id, transacaoId));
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
      const janela = validatePaymentMethodWindow(rodeio.data_inicio, new Date().toISOString(), rodeio.aceitar_cartao_online === 1, rodeio.cartao_cutoff_dias_antes);
      const recebe = podeReceber(pagamentos, entidade) ? pagamentos : null;
      const preco = (modalidade: Modalidade, categoria: Categoria | null) => {
        const base = valorOnline(modalidade, categoria);
        const total = (metodo: MetodoOnline) => recebe && base > 0 ? calcularPreco(recebe.taxas, entidade, rodeio, base, metodo)?.valorBrutoCentavos ?? null : null;
        return { inscricao_centavos: base, total_pix_centavos: total("PIX"), total_cartao_centavos: janela.cartaoPermitido ? total("CARTAO_CREDITO") : null, balcao_centavos: valorBalcao(modalidade, categoria) };
      };
      return rodeioPublicoSchema.parse({
        nome: rodeio.nome, slug: rodeio.slug, entidade: entidade.nome_entidade, local_parque: rodeio.local_parque, cidade: rodeio.cidade, uf: rodeio.uf, data_inicio: rodeio.data_inicio, data_fim: rodeio.data_fim,
        status: statusRodeioSchema.parse(rodeio.status), inscricoes_abertas: rodeio.status === "INSCRICOES_ABERTAS", termo: TERMO_INSCRICAO,
        pagamento_online: { disponivel: recebe !== null, demonstracao: recebe?.adapter.provider === "SANDBOX", cartao: recebe !== null && janela.cartaoPermitido, motivo_bloqueio_cartao: janela.motivoBloqueioCartao ?? null, dias_ate_inicio: janela.diasAteInicio },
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
    const cobranca = await banco.transaction((tx) => lerCobranca(tx, params.data.inscricaoId, params.data.slug));
    if (!cobranca) return reply.code(404).send({ erro: "Cobrança não encontrada." });
    return reply.header("cache-control", "no-store").send(cobranca);
  });

  api.post("/api/v1/publico/rodeios/:slug/checkout", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.object({ slug: slugSchema }).safeParse(request.params);
    const corpo = checkoutSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira os dados da inscrição, o pagador e o aceite do termo." });
    const { slug } = params.data;
    const { client_mutation_id, pagador, ...entrada } = corpo.data;
    if (!pagamentos) return reply.code(503).send({ erro: "O pagamento online não está disponível neste portal." });
    try {
      const recibo = await repetirTransacao(() => banco.transaction(async (tx) => {
        const encontrado = await localizarRodeio(tx, slug);
        if (!encontrado) throw new ErroInscricao(404, "Rodeio não encontrado.");
        const { rodeio, entidade } = encontrado;
        const escopo = { tenant_id: entidade.id, rodeio_id: rodeio.id };
        const hash = createHash("sha256").update(jsonCanonico(["checkout", rodeio.id, corpo.data])).digest("hex");
        const [anterior] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
        if (anterior) {
          if (anterior.tenant_id !== entidade.id || anterior.request_hash !== hash) throw new ErroInscricao(409, "Identificador da solicitação já utilizado.");
          return reciboSchema.parse(JSON.parse(anterior.result_json));
        }
        if (rodeio.status !== "INSCRICOES_ABERTAS") throw new ErroInscricao(409, "As inscrições online deste rodeio estão encerradas.");
        if (!podeReceber(pagamentos, entidade)) throw new ErroInscricao(409, "Este rodeio ainda não recebe pagamento online. Procure a secretaria.");
        if (entrada.termo_aceite_versao !== TERMO_INSCRICAO.versao) throw new ErroInscricao(409, "O termo de inscrição foi atualizado. Leia e aceite a versão atual.");
        const agora = new Date(), registrado_em = agora.toISOString();
        const janela = validatePaymentMethodWindow(rodeio.data_inicio, registrado_em, rodeio.aceitar_cartao_online === 1, rodeio.cartao_cutoff_dias_antes);
        if (entrada.metodo === "CARTAO_CREDITO" && !janela.cartaoPermitido) throw new ErroInscricao(409, janela.motivoBloqueioCartao ?? "O pagamento com cartão está encerrado. Utilize Pix.");
        const { modalidade, categoria } = await exigirModalidadeAberta(tx, { ...escopo, modalidade_id: entrada.modalidade_id, categoria_id: entrada.categoria_id ?? null });
        const membros = await conferirEquipe(tx, { membros: entrada.membros, modalidade, categoria, dataInicio: rodeio.data_inicio, permiteTurboSimplificado: false });
        if (entrada.entidade_representada_id) {
          const [representada] = await tx.select({ id: entidades_tradicionalistas.id }).from(entidades_tradicionalistas).where(eq(entidades_tradicionalistas.id, entrada.entidade_representada_id));
          if (!representada) throw new ErroInscricao(422, "Entidade tradicionalista inválida.");
        }
        const base = valorOnline(modalidade, categoria);
        if (base === 0) throw new ErroInscricao(409, "Esta modalidade não tem cobrança online. Procure a secretaria.");
        const preco = calcularPreco(pagamentos.taxas, entidade, rodeio, base, entrada.metodo);
        if (!preco) throw new ErroInscricao(409, "O valor desta modalidade não cobre as taxas do pagamento online. Procure a secretaria.");
        const cadastrados = await localizarPorCpf(tx, membros.map(({ cpf }) => cpf));
        const equipe = membros.map((membro) => {
          const cadastro = reconciliarCadastro(cadastrados.get(membro.cpf), membro, registrado_em);
          // Mesma resposta de um dado inválido: o portal não confirma o que existe no cadastro de um CPF.
          if ("conflitos" in cadastro) throw new ErroInscricao(422, "Confira a equipe, a idade e o consentimento do responsável. Se estiver tudo certo, procure a secretaria.");
          return { membro, cadastro };
        });
        const existentes = await tx.select({ codigo: inscricoes.codigo_formacao }).from(inscricoes).where(and(eq(inscricoes.tenant_id, entidade.id), eq(inscricoes.rodeio_id, rodeio.id)));
        const inscricao_id = v7(), transacao_id = v7();
        for (const { cadastro } of equipe) await gravarCadastro(tx, cadastro);
        await tx.insert(inscricoes).values({
          id: inscricao_id, client_mutation_id, ...escopo, modalidade_id: modalidade.id, categoria_id: categoria?.id ?? null, codigo_formacao: proximoCodigo("ON", existentes.map(({ codigo }) => codigo)),
          entidade_representada_id: entrada.entidade_representada_id ?? null, status_pagamento: "PENDENTE", valor_devido_centavos: base, valor_pago_centavos: 0,
          termo_aceite_versao: entrada.termo_aceite_versao, termo_aceite_em: registrado_em, termo_aceite_ip: request.ip, created_at: registrado_em, updated_at: registrado_em,
        });
        await tx.insert(inscricao_membros).values(equipe.map(({ membro, cadastro }, indice) => ({ id: v7(), inscricao_id, competidor_id: cadastro.competidor.id, ordem_na_equipe: indice + 1,
          nome_cavalo_opcional: membro.nome_cavalo_opcional ?? null, chave_cavalo_compartilhado: membro.chave_cavalo_compartilhado ?? null })));
        await tx.insert(transacoes_financeiras).values({
          id: transacao_id, client_mutation_id: v7(), ...escopo, inscricao_id, tipo: "INSCRICAO", origem: "ONLINE", metodo: entrada.metodo, valor_bruto_centavos: preco.valorBrutoCentavos,
          taxa_plataforma_centavos: preco.taxaPlataformaCentavos, taxa_gateway_centavos: preco.taxaGatewayCentavos, valor_liquido_ctg_centavos: preco.valorLiquidoCtgCentavos, status: "PENDENTE", created_at: registrado_em,
        });
        await tx.insert(cobrancas_online).values({ transacao_id, ...escopo, inscricao_id, provider: pagamentos.adapter.provider, vence_em: vencimento(rodeio.data_inicio, agora), created_at: registrado_em, updated_at: registrado_em });
        const dados = { inscricao_id, transacao_id };
        await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id: entidade.id, request_hash: hash, result_json: JSON.stringify(dados), created_at: registrado_em });
        return dados;
      }));
      if (await garantirCobranca(banco, pagamentos, recibo.transacao_id, pagador) === "EM_CURSO") return reply.header("retry-after", "3").code(503).send({ erro: "A cobrança está sendo gerada. Aguarde alguns segundos e tente novamente." });
      return reply.header("cache-control", "no-store").code(201).send(await banco.transaction((tx) => lerCobranca(tx, recibo.inscricao_id, slug)));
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
