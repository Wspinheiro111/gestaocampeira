import { compare } from "bcryptjs";
import { and, asc, eq, gte, isNull } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { abrirContaSchema, COBRANCA_TESTE_CENTAVOS, COBRANCAS_TESTE_POR_DIA, concluirLigacaoSchema, informarCarteiraSchema, ligacaoIniciadaSchema, ligarMercadoPagoSchema, PLATAFORMA_TESTE_CENTAVOS, recebimentoSalvoSchema, testarRecebimentoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { autorizacoes_recebimento, cobrancas_teste, contas_recebimento, usuarios } from "@gestao-campeira/db";
import { estimateGatewayFee } from "@gestao-campeira/engines";
import { acharProvedor } from "../adapters/index.js";
import type { Pagamentos } from "../adapters/index.js";
import { ConcessaoRecusada } from "../adapters/mercado-pago-chamada.js";
import { AutorizacaoRecusada, FalhaProvedor, RecusaProvedor } from "../adapters/pagamento.js";
import { exigirSessao } from "../auth/sessao.js";
import { repetirTransacao } from "../db/transacao.js";
import { auditarEntidade } from "../plataforma/auditoria.js";
import { campo, camposInvalidos, comRecibo, ErroCadastro, hojeEmBrasilia, responderErro, semDetalhe } from "../rodeios/mutacao.js";
import type { Banco, Transacao } from "../rodeios/mutacao.js";
import { guardarCredencial } from "./credenciais.js";
import { apresentarRecebimento, carteiraDeOutra, concluirAbertura, concluirTeste, espelharConta, lerContaVigente, lerEntidadeDaConta, nomeDoProvedor, situacaoDoTeste, trocarConta } from "./recebimento.js";

type Sessao = { tenantId: string; actorId: string };
/** A empresa com quem o pedido fala, para a mensagem de erro dizer o nome certo. */
type Falante = "ASAAS" | "MERCADO_PAGO" | null;
type Pedido<E> = Sessao & { entrada: E; gravar: (aplicar: (tx: Transacao, agora: string) => Promise<string>) => Promise<string> };
const reciboSchema = z.strictObject({ id: uuidV7Schema });
const DIA_MS = 86_400_000;
/** O código que o Mercado Pago devolve vale 10 minutos; o pedido acompanha, com folga para o patrão entrar na conta dele. */
const PRAZO_LIGACAO_MS = 30 * 60_000;
const SEM_PROVEDOR = "Esta instalação não usa conta de recebimento.";

/** O patrão liga a conta do CTG no provedor, acompanha a aprovação e prova com um Pix de verdade que o dinheiro chega. */
export function registrarRecebimento(api: FastifyInstance, banco: Banco, pagamentos: Pagamentos | undefined): void {
  function responderFalha(request: FastifyRequest, reply: FastifyReply, falante: string | null, erro: unknown) {
    if (!(erro instanceof FalhaProvedor)) return responderErro(reply, erro);
    const nome = nomeDoProvedor(falante ?? "");
    request.log.warn({ id: request.id, motivo: erro.message }, "Provedor de pagamento não atendeu o pedido da conta de recebimento");
    return reply.header("cache-control", "no-store").code(424).send({ erro: erro instanceof RecusaProvedor ? `O ${nome} não aceitou: ${erro.motivos.join(" ")}`
      : erro instanceof AutorizacaoRecusada ? "O Mercado Pago não aceita mais a autorização deste CTG. Ligue a conta de novo."
      : `O ${nome} não respondeu agora. O pedido ficou guardado: tente de novo em instantes.` });
  }
  /** Só o patrão ativo decide. Quando o pedido escolhe para onde vai o dinheiro, a senha também é conferida, fora da trava do banco. */
  async function conferirPatrao(sessao: Sessao, senha: string | null) {
    const proprio = and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1), eq(usuarios.role, "PATRAO"));
    if (senha === null) return proprio;
    const [pessoa] = await banco.select({ hash: usuarios.password_hash }).from(usuarios).where(proprio);
    if (!pessoa?.hash || !await compare(senha, pessoa.hash)) throw campo("senha", "Senha incorreta.");
    return and(proprio, eq(usuarios.password_hash, pessoa.hash));
  }
  function rota<E extends { client_mutation_id: string; senha?: string }>(acao: string, falante: Falante, limite: number, formato: z.ZodType<E>, executar: (pedido: Pedido<E>) => Promise<{ url: string } | void>): void {
    api.post(`/api/v1/entidade/recebimento/${acao}`, { config: { rateLimit: { max: limite, timeWindow: "1 minute" } } }, async (request, reply) => {
      const { tenantId, actorId } = await exigirSessao(banco, request, ["PATRAO"]);
      const corpo = formato.safeParse(request.body, semDetalhe);
      if (!corpo.success) return reply.code(422).send(camposInvalidos(corpo.error));
      if (!pagamentos?.some(({ adapter }) => adapter.exigeSubconta) || (falante && !acharProvedor(pagamentos, falante))) return reply.code(409).send({ erro: falante && pagamentos ? `Esta instalação não usa o ${nomeDoProvedor(falante)}.` : SEM_PROVEDOR });
      const { senha, ...semSenha } = corpo.data;
      try {
        const patrao = await conferirPatrao({ tenantId, actorId }, senha ?? null);
        const gravar: Pedido<E>["gravar"] = async (aplicar) => {
          const { id } = await comRecibo(banco, { client_mutation_id: corpo.data.client_mutation_id, tenantId, resumo: [`${acao}-recebimento`, actorId, semSenha], resultado: reciboSchema }, async (tx, agora) => {
            const [ativo] = await tx.select({ id: usuarios.id }).from(usuarios).where(patrao);
            if (!ativo) throw new ErroCadastro(403, "Seu perfil não tem mais acesso a esta operação.");
            return { id: await aplicar(tx, agora) };
          });
          return id;
        };
        const ligacao = await executar({ tenantId, actorId, entrada: corpo.data, gravar });
        if (ligacao) return reply.header("cache-control", "no-store").send(ligacaoIniciadaSchema.parse(ligacao));
        const recebimento = await repetirTransacao(() => banco.transaction((tx) => apresentarRecebimento(tx, tenantId, pagamentos)));
        return reply.header("cache-control", "no-store").send(recebimentoSalvoSchema.parse({ recebimento }));
      } catch (erro) { return responderFalha(request, reply, falante ?? (await lerContaVigente(banco, tenantId))?.provider ?? null, erro); }
    });
  }

  const contasDoAsaas = () => { const contas = acharProvedor(pagamentos, "ASAAS")?.contas; if (!contas) throw new ErroCadastro(409, SEM_PROVEDOR); return contas; };
  const mercadoPago = () => { const lido = acharProvedor(pagamentos, "MERCADO_PAGO")?.mercadoPago; if (!lido) throw new ErroCadastro(409, SEM_PROVEDOR); return lido; };

  rota("abrir", "ASAAS", 5, abrirContaSchema, async ({ tenantId, actorId, entrada: { conta: dados, motivo }, gravar }) => {
    const id = await gravar(async (tx, agora) => {
      const { cnpj } = await lerEntidadeDaConta(tx, tenantId);
      if (!cnpj) throw new ErroCadastro(409, "O CTG está sem CNPJ. Peça à administração do sistema para completar o cadastro.");
      const atual = await lerContaVigente(tx, tenantId);
      // O pedido que não terminou é retomado na mesma linha, com os dados corrigidos.
      if (atual && atual.pedido !== "PRONTA") return atual.id;
      if (atual?.provider === "ASAAS" && atual.origem !== "INFORMADA" && atual.situacao !== "ENCERRADA") throw new ErroCadastro(409, "O CTG já tem conta aberta no Asaas.");
      if (atual && !motivo) throw campo("motivo", "Diga por que o CTG vai trocar de conta.");
      return (await trocarConta(tx, { tenantId, actorId }, atual, { provider: "ASAAS", origem: "ABERTA", pedido: "CRIANDO", carteira: null }, motivo ?? "Primeira conta do CTG.", agora)).id;
    });
    await concluirAbertura(banco, contasDoAsaas(), id, { tenantId, actorId }, dados);
  });

  rota("informar", "ASAAS", 5, informarCarteiraSchema, async ({ tenantId, actorId, entrada: { carteira, motivo }, gravar }) => {
    await gravar(async (tx, agora) => {
      const atual = await lerContaVigente(tx, tenantId);
      if (atual?.provider === "ASAAS" && atual.carteira === carteira) throw campo("carteira", "O CTG já usa esta conta.");
      if (atual?.pedido === "PRONTA" && !motivo) throw campo("motivo", "Diga por que o CTG vai trocar de conta.");
      if (await carteiraDeOutra(tx, "ASAAS", carteira, tenantId)) throw campo("carteira", "Esta conta já está ligada a outra entidade. Confira o código.");
      const nova = await trocarConta(tx, { tenantId, actorId }, atual, { provider: "ASAAS", origem: "INFORMADA", pedido: "PRONTA", carteira }, motivo ?? "O pedido de abertura não foi concluído.", agora);
      await auditarEntidade(tx, { tenantId, autor: { origem: "ENTIDADE", actorId }, agora, entidade: "contas_recebimento", id: nova.id, acao: "INFORMAR_CONTA_RECEBIMENTO", motivo: motivo ?? "O CTG já tinha conta no Asaas.", anterior: null, novo: { carteira, origem_conta: nova.origem } });
      return nova.id;
    });
  });

  /** O patrão vai à página do Mercado Pago com um pedido assinado, que vale uma vez e só para quem o fez. */
  rota("mercado-pago/ligar", "MERCADO_PAGO", 5, ligarMercadoPagoSchema, async ({ tenantId, actorId, entrada: { motivo }, gravar }) => {
    const { ligacao } = mercadoPago();
    const id = await gravar(async (tx, agora) => {
      const atual = await lerContaVigente(tx, tenantId);
      if (atual?.pedido === "PRONTA" && !motivo) throw campo("motivo", "Diga por que o CTG vai ligar outra conta.");
      const novo = { id: v7(), tenant_id: tenantId, criada_por: actorId, motivo: motivo ?? null, expira_em: new Date(Date.parse(agora) + PRAZO_LIGACAO_MS).toISOString(), created_at: agora };
      await tx.insert(autorizacoes_recebimento).values(novo);
      return novo.id;
    });
    return { url: ligacao.endereco(id) };
  });

  rota("mercado-pago/concluir", "MERCADO_PAGO", 10, concluirLigacaoSchema, async ({ tenantId, actorId, entrada: { codigo, estado }, gravar }) => {
    const provedor = mercadoPago(), pedidoId = provedor.ligacao.lerEstado(estado), agora = new Date().toISOString();
    const [pedido] = pedidoId ? await repetirTransacao(() => banco.update(autorizacoes_recebimento).set({ usada_em: agora })
      .where(and(eq(autorizacoes_recebimento.id, pedidoId), eq(autorizacoes_recebimento.tenant_id, tenantId), eq(autorizacoes_recebimento.criada_por, actorId), isNull(autorizacoes_recebimento.usada_em), gte(autorizacoes_recebimento.expira_em, agora))).returning()) : [];
    // Pedido já usado: se foi por esta mesma solicitação, o recibo devolve o resultado; senão, é preciso começar de novo.
    if (!pedido) { await gravar(() => Promise.reject(new ErroCadastro(409, "Este pedido de ligação não vale mais. Comece de novo pela tela do CTG."))); return; }
    let autorizacao: Awaited<ReturnType<typeof provedor.ligacao.trocarCodigo>>;
    try { autorizacao = await provedor.ligacao.trocarCodigo(pedido.id, codigo); }
    catch (erro) {
      if (!(erro instanceof FalhaProvedor)) throw erro;
      throw new ErroCadastro(424, erro instanceof ConcessaoRecusada ? "O Mercado Pago não aceitou a autorização. Comece de novo pela tela do CTG." : "O Mercado Pago não respondeu agora. Comece de novo pela tela do CTG em instantes.");
    }
    // O e-mail só ajuda o patrão a reconhecer a conta: sem ele a ligação continua.
    const email = await provedor.ligacao.lerEmail(autorizacao.acesso).catch(() => null), { conta: carteira } = autorizacao;
    await gravar(async (tx, agora) => {
      const atual = await lerContaVigente(tx, tenantId), autor = { origem: "ENTIDADE", actorId } as const;
      if (atual?.provider === "MERCADO_PAGO" && atual.carteira === carteira) {
        await guardarCredencial(tx, provedor, atual.id, autorizacao, agora);
        await tx.update(contas_recebimento).set({ email: email ?? atual.email, updated_at: agora }).where(eq(contas_recebimento.id, atual.id));
        await auditarEntidade(tx, { tenantId, autor, agora, entidade: "contas_recebimento", id: atual.id, acao: "RELIGAR_MERCADO_PAGO", motivo: pedido.motivo ?? "O patrão autorizou de novo a mesma conta.", anterior: null, novo: { carteira } });
        await espelharConta(tx, tenantId);
        return atual.id;
      }
      if (atual?.pedido === "PRONTA" && !pedido.motivo) throw new ErroCadastro(409, "O CTG já tem outra conta ligada. Recarregue a página e diga o motivo da troca.");
      if (await carteiraDeOutra(tx, "MERCADO_PAGO", carteira, tenantId)) throw new ErroCadastro(409, "Esta conta do Mercado Pago já está ligada a outra entidade daqui. Entre lá com a conta do CTG.");
      const nova = await trocarConta(tx, { tenantId, actorId }, atual, { provider: "MERCADO_PAGO", origem: "AUTORIZADA", pedido: "PRONTA", carteira, email }, pedido.motivo ?? "Conta do CTG no Mercado Pago.", agora);
      await guardarCredencial(tx, provedor, nova.id, autorizacao, agora);
      await auditarEntidade(tx, { tenantId, autor, agora, entidade: "contas_recebimento", id: nova.id, acao: "LIGAR_MERCADO_PAGO", motivo: pedido.motivo ?? "O patrão autorizou a conta do CTG no Mercado Pago.", anterior: null, novo: { carteira, origem_conta: nova.origem, email } });
      return nova.id;
    });
  });

  rota("teste", null, 10, testarRecebimentoSchema, async ({ tenantId, actorId, entrada: { email }, gravar }) => {
    const id = await gravar(async (tx, agora) => {
      const conta = await lerContaVigente(tx, tenantId);
      if (!conta || conta.pedido !== "PRONTA") throw new ErroCadastro(409, "Ligue a conta do CTG antes de testar.");
      if (conta.situacao === "ENCERRADA") throw new ErroCadastro(409, `O ${nomeDoProvedor(conta.provider)} encerrou esta conta. Abra ou informe outra.`);
      const provedor = acharProvedor(pagamentos, conta.provider);
      if (!provedor) throw new ErroCadastro(409, `Esta instalação não usa mais o ${nomeDoProvedor(conta.provider)}. Ligue outra conta.`);
      if (provedor.adapter.exigeEmail && !email) throw campo("email", "Informe o e-mail de quem vai pagar o teste.");
      if (provedor.adapter.exigeEmail && email === conta.email?.toLowerCase()) throw campo("email", "Este é o e-mail da conta do CTG. Informe o de quem vai pagar.");
      if (conta.origem === "ABERTA" && conta.situacao !== "APROVADA") throw new ErroCadastro(409, "O teste fica disponível quando o Asaas aprovar a conta.");
      // Uma cobrança vive no máximo dois dias; mais velha que isso já venceu.
      const recentes = await tx.select().from(cobrancas_teste).where(and(eq(cobrancas_teste.conta_id, conta.id), gte(cobrancas_teste.created_at, new Date(Date.parse(agora) - 2 * DIA_MS).toISOString()))).orderBy(asc(cobrancas_teste.created_at));
      for (const teste of recentes) {
        const situacao = situacaoDoTeste(teste, agora);
        if (situacao === "ABERTA") throw new ErroCadastro(409, "Já existe uma cobrança de teste esperando pagamento.");
        if (situacao === "CRIANDO" || situacao === "FALHOU") return teste.id;
      }
      const hoje = hojeEmBrasilia(agora);
      if (recentes.filter(({ created_at }) => hojeEmBrasilia(created_at) === hoje).length >= COBRANCAS_TESTE_POR_DIA) throw new ErroCadastro(409, `São no máximo ${COBRANCAS_TESTE_POR_DIA} testes por dia. Tente amanhã.`);
      const repasse = COBRANCA_TESTE_CENTAVOS - estimateGatewayFee({ valorCentavos: COBRANCA_TESTE_CENTAVOS, repassarTaxaCompetidor: false, ...provedor.taxas.pix }) - (provedor.mercadoPago ? PLATAFORMA_TESTE_CENTAVOS : 0);
      if (repasse <= 0) throw new ErroCadastro(409, "A taxa do Pix configurada nesta instalação é maior que o valor do teste. Fale com a administração do sistema.");
      const nova = { id: v7(), valor_centavos: COBRANCA_TESTE_CENTAVOS, repasse_centavos: repasse, vence_em: hojeEmBrasilia(new Date(Date.parse(agora) + DIA_MS).toISOString()) };
      await tx.insert(cobrancas_teste).values({ ...nova, conta_id: conta.id, criada_por: actorId, created_at: agora, updated_at: agora });
      await auditarEntidade(tx, { tenantId, autor: { origem: "ENTIDADE", actorId }, agora, entidade: "cobrancas_teste", id: nova.id, acao: "TESTAR_RECEBIMENTO", motivo: "O patrão gerou um Pix de teste para conferir se o dinheiro chega.",
        anterior: null, novo: { valor_centavos: nova.valor_centavos, repasse_centavos: nova.repasse_centavos, carteira: conta.carteira } });
      return nova.id;
    });
    const provedor = acharProvedor(pagamentos, (await lerContaVigente(banco, tenantId))?.provider ?? null);
    if (!provedor) throw new ErroCadastro(409, "A conta de recebimento mudou. Recarregue a página e gere outro teste.");
    await concluirTeste(banco, provedor, id, email ?? null);
  });
}
