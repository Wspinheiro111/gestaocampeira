import { compare } from "bcryptjs";
import { and, asc, eq, gte } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { abrirContaSchema, COBRANCA_TESTE_CENTAVOS, COBRANCAS_TESTE_POR_DIA, informarCarteiraSchema, recebimentoSalvoSchema, testarRecebimentoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { cobrancas_teste, usuarios } from "@gestao-campeira/db";
import { estimateGatewayFee } from "@gestao-campeira/engines";
import type { ContasAdapter } from "../adapters/contas.js";
import type { Pagamentos } from "../adapters/index.js";
import { FalhaProvedor, RecusaProvedor } from "../adapters/pagamento.js";
import { exigirSessao } from "../auth/sessao.js";
import { repetirTransacao } from "../db/transacao.js";
import { auditarEntidade } from "../plataforma/auditoria.js";
import { campo, camposInvalidos, comRecibo, ErroCadastro, hojeEmBrasilia, responderErro, semDetalhe } from "../rodeios/mutacao.js";
import type { Banco, Transacao } from "../rodeios/mutacao.js";
import { apresentarRecebimento, carteiraDeOutra, concluirAbertura, concluirTeste, lerContaVigente, lerEntidadeDaConta, situacaoDoTeste, trocarConta } from "./recebimento.js";

type Sessao = { tenantId: string; actorId: string };
type Provedor = Pagamentos & { contas: ContasAdapter };
type Pedido<E> = Sessao & { entrada: E; provedor: Provedor; gravar: (aplicar: (tx: Transacao, agora: string) => Promise<string>) => Promise<string> };
const reciboSchema = z.strictObject({ id: uuidV7Schema });
const DIA_MS = 86_400_000;

/** O patrão liga a conta do CTG no provedor, acompanha a aprovação e prova com um Pix de verdade que o dinheiro chega. */
export function registrarRecebimento(api: FastifyInstance, banco: Banco, pagamentos: Pagamentos | undefined): void {
  function responderFalha(request: FastifyRequest, reply: FastifyReply, erro: unknown) {
    if (!(erro instanceof FalhaProvedor)) return responderErro(reply, erro);
    request.log.warn({ id: request.id, motivo: erro.message }, "Provedor de pagamento não atendeu o pedido da conta de recebimento");
    return reply.header("cache-control", "no-store").code(424).send({ erro: erro instanceof RecusaProvedor ? `O Asaas não aceitou: ${erro.motivos.join(" ")}` : "O Asaas não respondeu agora. O pedido ficou guardado: tente de novo em instantes." });
  }
  /** Só o patrão ativo decide. Quando o pedido escolhe para onde vai o dinheiro, a senha também é conferida, fora da trava do banco. */
  async function conferirPatrao(sessao: Sessao, senha: string | null) {
    const proprio = and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1), eq(usuarios.role, "PATRAO"));
    if (senha === null) return proprio;
    const [pessoa] = await banco.select({ hash: usuarios.password_hash }).from(usuarios).where(proprio);
    if (!pessoa?.hash || !await compare(senha, pessoa.hash)) throw campo("senha", "Senha incorreta.");
    return and(proprio, eq(usuarios.password_hash, pessoa.hash));
  }
  function rota<E extends { client_mutation_id: string; senha?: string }>(acao: string, limite: number, formato: z.ZodType<E>, executar: (pedido: Pedido<E>) => Promise<void>): void {
    api.post(`/api/v1/entidade/recebimento/${acao}`, { config: { rateLimit: { max: limite, timeWindow: "1 minute" } } }, async (request, reply) => {
      const { tenantId, actorId } = await exigirSessao(banco, request, ["PATRAO"]);
      const corpo = formato.safeParse(request.body, semDetalhe);
      if (!corpo.success) return reply.code(422).send(camposInvalidos(corpo.error));
      if (!pagamentos?.contas) return reply.code(409).send({ erro: "Esta instalação não usa conta de recebimento." });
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
        await executar({ tenantId, actorId, entrada: corpo.data, provedor: { ...pagamentos, contas: pagamentos.contas }, gravar });
        const recebimento = await repetirTransacao(() => banco.transaction((tx) => apresentarRecebimento(tx, tenantId, pagamentos)));
        return reply.header("cache-control", "no-store").send(recebimentoSalvoSchema.parse({ recebimento }));
      } catch (erro) { return responderFalha(request, reply, erro); }
    });
  }

  rota("abrir", 5, abrirContaSchema, async ({ tenantId, actorId, entrada: { conta: dados, motivo }, provedor, gravar }) => {
    const id = await gravar(async (tx, agora) => {
      const { cnpj } = await lerEntidadeDaConta(tx, tenantId);
      if (!cnpj) throw new ErroCadastro(409, "O CTG está sem CNPJ. Peça à administração do sistema para completar o cadastro.");
      const atual = await lerContaVigente(tx, tenantId);
      // O pedido que não terminou é retomado na mesma linha, com os dados corrigidos.
      if (atual && atual.pedido !== "PRONTA") return atual.id;
      if (atual && atual.origem !== "INFORMADA" && atual.situacao !== "ENCERRADA") throw new ErroCadastro(409, "O CTG já tem conta aberta no Asaas.");
      if (atual && !motivo) throw campo("motivo", "Diga por que o CTG vai trocar de conta.");
      return (await trocarConta(tx, { tenantId, actorId }, atual, { origem: "ABERTA", pedido: "CRIANDO", carteira: null }, motivo ?? "Primeira conta do CTG.", agora)).id;
    });
    await concluirAbertura(banco, provedor.contas, id, { tenantId, actorId }, dados);
  });

  rota("informar", 5, informarCarteiraSchema, async ({ tenantId, actorId, entrada: { carteira, motivo }, gravar }) => {
    await gravar(async (tx, agora) => {
      const atual = await lerContaVigente(tx, tenantId);
      if (atual?.carteira === carteira) throw campo("carteira", "O CTG já usa esta conta.");
      if (atual?.pedido === "PRONTA" && !motivo) throw campo("motivo", "Diga por que o CTG vai trocar de conta.");
      if (await carteiraDeOutra(tx, carteira, tenantId)) throw campo("carteira", "Esta conta já está ligada a outra entidade. Confira o código.");
      const nova = await trocarConta(tx, { tenantId, actorId }, atual, { origem: "INFORMADA", pedido: "PRONTA", carteira }, motivo ?? "O pedido de abertura não foi concluído.", agora);
      await auditarEntidade(tx, { tenantId, autor: { origem: "ENTIDADE", actorId }, agora, entidade: "contas_recebimento", id: nova.id, acao: "INFORMAR_CONTA_RECEBIMENTO", motivo: motivo ?? "O CTG já tinha conta no Asaas.", anterior: null, novo: { carteira, origem_conta: nova.origem } });
      return nova.id;
    });
  });

  rota("teste", 10, testarRecebimentoSchema, async ({ tenantId, actorId, provedor, gravar }) => {
    const id = await gravar(async (tx, agora) => {
      const conta = await lerContaVigente(tx, tenantId);
      if (!conta || conta.pedido !== "PRONTA") throw new ErroCadastro(409, "Ligue a conta do CTG antes de testar.");
      if (conta.situacao === "ENCERRADA") throw new ErroCadastro(409, "O Asaas encerrou esta conta. Abra ou informe outra.");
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
      const repasse = COBRANCA_TESTE_CENTAVOS - estimateGatewayFee({ valorCentavos: COBRANCA_TESTE_CENTAVOS, repassarTaxaCompetidor: false, ...provedor.taxas.pix });
      if (repasse <= 0) throw new ErroCadastro(409, "A taxa do Pix configurada nesta instalação é maior que o valor do teste. Fale com a administração do sistema.");
      const nova = { id: v7(), valor_centavos: COBRANCA_TESTE_CENTAVOS, repasse_centavos: repasse, vence_em: hojeEmBrasilia(new Date(Date.parse(agora) + DIA_MS).toISOString()) };
      await tx.insert(cobrancas_teste).values({ ...nova, conta_id: conta.id, criada_por: actorId, created_at: agora, updated_at: agora });
      await auditarEntidade(tx, { tenantId, autor: { origem: "ENTIDADE", actorId }, agora, entidade: "cobrancas_teste", id: nova.id, acao: "TESTAR_RECEBIMENTO", motivo: "O patrão gerou um Pix de teste para conferir se o dinheiro chega.",
        anterior: null, novo: { valor_centavos: nova.valor_centavos, repasse_centavos: nova.repasse_centavos, carteira: conta.carteira } });
      return nova.id;
    });
    await concluirTeste(banco, provedor, id);
  });
}
