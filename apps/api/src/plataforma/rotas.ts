import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import {
  ACOES_ENTIDADE, ACORDO_ENTIDADE, buscarCtgSchema, cadastrarEntidadeSchema, confirmarContaSchema, ctgsEncontradosSchema, desligarCtgSchema, editarEntidadeSchema, editarPatraoSchema, entidadeCriadaSchema, entidadeDetalheSchema, entidadeGravadaSchema, entidadesPlataformaSchema, gerarLinkSchema, gestaoctgSalvoSchema, incluirPatraoSchema,
  ligarCtgSchema, linkGeradoSchema, papelEquipeSchema, patraoIncluidoSchema, patraoSalvoSchema, recebimentoSalvoSchema, situacaoEntidadeSchema, SLUG_PLATAFORMA, uuidV7Schema,
} from "@gestao-campeira/contracts";
import type { EntidadeCadastro, EntidadeGravada, PessoaEntidade } from "@gestao-campeira/contracts";
import { auditoria_entidades, ligacoes_gestaoctg, links_acesso, rodeios, tenants, usuarios } from "@gestao-campeira/db";
import { apresentarLink, cancelarLinks, criarLink, linkGravadoSchema } from "../acesso/links.js";
import { FalhaGestaoCtg } from "../adapters/gestaoctg.js";
import type { CtgExterno, GestaoCtgAdapter } from "../adapters/gestaoctg.js";
import type { Pagamentos } from "../adapters/index.js";
import { ErroDeSessao, exigirSessao } from "../auth/sessao.js";
import { apresentarRecebimento, confirmarConta } from "../financeiro/recebimento.js";
import { apresentarGestaoCtg, desligar, ligar } from "../gestaoctg/ligacao.js";
import { compararRegistros } from "../rodeios/auditoria.js";
import { campo, camposInvalidos, comRecibo, ErroCadastro, responderErro, semDetalhe, versaoDaLinha, versaoSeguinte } from "../rodeios/mutacao.js";
import type { Banco, Leitor, Transacao } from "../rodeios/mutacao.js";
import { auditarEntidade } from "./auditoria.js";

type Pessoa = typeof usuarios.$inferSelect;
type Entidade = typeof tenants.$inferSelect;
type Contexto = { tx: Transacao; actorId: string; entidadeId: string; alvoId: string; agora: string };
const ACOES = new Map<string, string>(Object.entries(ACOES_ENTIDADE));
const LIMITE_HISTORICO = 100;

/** Só a conta da administração, e só pela entidade reservada. */
async function exigirPlataforma(banco: Banco, request: FastifyRequest): Promise<{ actorId: string; tenantId: string }> {
  const { actorId, tenantId } = await exigirSessao(banco, request, ["SUPER_ADMIN"]);
  const [plataforma] = await banco.select({ id: tenants.id }).from(tenants).where(and(eq(tenants.id, tenantId), eq(tenants.slug, SLUG_PLATAFORMA)));
  if (!plataforma) throw new ErroDeSessao(403, "Seu perfil não tem acesso a esta operação.");
  return { actorId, tenantId };
}
const apresentarEntidade = ({ gateway_provider: _provedor, gateway_subaccount_id: _conta, kyc_subconta_aprovado: _kyc, webhook_erp_url: _erp, ...dados }: Entidade): EntidadeGravada => entidadeGravadaSchema.parse(dados);
const paraAuditoria = ({ nome, email, role, ativo, password_hash }: Pessoa) => ({ nome, email, papel: role, ativo, tem_senha: password_hash !== null });

async function lerEntidade(leitor: Leitor, id: string): Promise<Entidade> {
  const [linha] = await leitor.select().from(tenants).where(and(eq(tenants.id, id), ne(tenants.slug, SLUG_PLATAFORMA)));
  if (!linha) throw new ErroCadastro(404, "Entidade não encontrada.");
  return linha;
}
async function lerPatrao({ tx, entidadeId, alvoId }: Contexto): Promise<Pessoa> {
  const [linha] = await tx.select().from(usuarios).where(and(eq(usuarios.id, alvoId), eq(usuarios.tenant_id, entidadeId), eq(usuarios.role, "PATRAO")));
  if (!linha) throw new ErroCadastro(404, "Patrão não encontrado nesta entidade.");
  return linha;
}
async function apresentarPessoa(leitor: Leitor, linha: Pessoa, agora: string): Promise<PessoaEntidade> {
  const [link] = await leitor.select({ ate: links_acesso.expira_em }).from(links_acesso)
    .where(and(eq(links_acesso.usuario_id, linha.id), sql`${links_acesso.usado_em} IS NULL AND ${links_acesso.cancelado_em} IS NULL AND ${links_acesso.expira_em} > ${agora}`)).orderBy(desc(links_acesso.expira_em)).limit(1);
  return { id: linha.id, nome: linha.nome, email: linha.email, ativo: linha.ativo === 1 ? 1 : 0, tem_senha: linha.password_hash !== null, link_ate: link?.ate ?? null, versao: versaoDaLinha(linha) };
}
/** Durante a operação o computador do parque trabalha com a cópia que levou: mudar o acordo ou cortar o acesso deixaria os dois lados diferentes. */
async function exigirForaDaOperacao({ tx, entidadeId }: Contexto, mensagem: string): Promise<void> {
  const [aberto] = await tx.select({ nome: rodeios.nome }).from(rodeios).where(and(eq(rodeios.tenant_id, entidadeId), eq(rodeios.status, "EM_ANDAMENTO"))).limit(1);
  if (aberto) throw new ErroCadastro(409, `O rodeio ${aberto.nome} está acontecendo. ${mensagem}`);
}
async function exigirIdentidadeLivre({ tx, entidadeId }: Contexto, { slug, cnpj }: EntidadeCadastro): Promise<void> {
  const [mesmoSlug] = await tx.select({ id: tenants.id }).from(tenants).where(and(eq(tenants.slug, slug), ne(tenants.id, entidadeId))).limit(1);
  if (mesmoSlug) throw campo("entidade.slug", "Este identificador já é de outra entidade. Escolha outro.");
  if (!cnpj) return;
  const [mesmoCnpj] = await tx.select({ nome: tenants.nome_entidade }).from(tenants).where(and(eq(tenants.cnpj, cnpj), ne(tenants.id, entidadeId))).limit(1);
  if (mesmoCnpj) throw campo("entidade.cnpj", `Este CNPJ já está em ${mesmoCnpj.nome}.`);
}
/** A entrada é por e-mail, sem escolher a entidade: o mesmo e-mail em duas contas trancaria as duas. */
async function donoDoEmail(tx: Transacao, email: string, exceto: string): Promise<Pessoa | undefined> {
  const [dono] = await tx.select().from(usuarios).where(and(sql`lower(${usuarios.email}) = ${email}`, ne(usuarios.id, exceto))).limit(1);
  return dono;
}
const emailOcupado = () => campo("patrao.email", "Este e-mail já é de outra conta do sistema. Informe outro.");

export function registrarPlataforma(api: FastifyInstance, banco: Banco, segredo: string, gestaoctg: GestaoCtgAdapter | undefined, pagamentos: Pagamentos | undefined): void {
  type Mutacao<E, R, P> = { caminho: string; acao: string; codigo: 200 | 201; corpo: z.ZodType<E>; resultado: z.ZodType<R>; aplicar: (contexto: Contexto, entrada: E, preparado: P | undefined) => Promise<R>; apresentar?: (dados: R) => unknown;
    /** Conversa com outro sistema, feita antes de segurar o banco. */ preparar?: (entrada: E) => Promise<P> };
  function mutacao<E extends { client_mutation_id: string }, R, P = undefined>({ caminho, acao, codigo, corpo: formato, resultado, aplicar, apresentar, preparar }: Mutacao<E, R, P>): void {
    api.post(`/api/v1/plataforma/entidades${caminho}`, async (request, reply) => {
      const params = z.strictObject({ id: uuidV7Schema.optional(), alvoId: uuidV7Schema.optional() }).safeParse(request.params);
      if (!params.success) return reply.code(422).send({ erro: "Confira o endereço da solicitação." });
      const { actorId, tenantId } = await exigirPlataforma(banco, request);
      const corpo = formato.safeParse(request.body, semDetalhe);
      if (!corpo.success) return reply.code(422).send(camposInvalidos(corpo.error));
      const { id, alvoId } = params.data;
      try {
        const preparado = await preparar?.(corpo.data);
        const dados = await comRecibo(banco, { client_mutation_id: corpo.data.client_mutation_id, tenantId, resumo: [acao, id ?? null, alvoId ?? null, actorId, corpo.data], resultado }, async (tx, agora) => {
          // A sessão foi conferida antes de esperar a vez no banco.
          const [ator] = await tx.select({ id: usuarios.id }).from(usuarios).where(and(eq(usuarios.id, actorId), eq(usuarios.tenant_id, tenantId), eq(usuarios.ativo, 1), eq(usuarios.role, "SUPER_ADMIN")));
          if (!ator) throw new ErroCadastro(403, "Seu perfil não tem mais acesso a esta operação.");
          return aplicar({ tx, actorId, entidadeId: id ?? v7(), alvoId: alvoId ?? v7(), agora }, corpo.data, preparado);
        });
        return reply.header("cache-control", "no-store").code(codigo).send(apresentar ? apresentar(dados) : dados);
      } catch (erro) { return responderErro(reply, erro); }
    });
  }
  /** Confirma o CTG direto no GestãoCTG: o que a tela mostrou pode ter mudado. A falha espera o recibo, porque repetir um pedido já gravado não depende da outra ponta. */
  async function confirmarCtg(id: string): Promise<CtgExterno | ErroCadastro> {
    if (!gestaoctg) return new ErroCadastro(409, "A ligação com o GestãoCTG não está ativada nesta instalação.");
    try {
      const [ctg] = await gestaoctg.procurar({ id });
      return ctg?.id === id ? ctg : new ErroCadastro(409, "Este CTG não foi mais encontrado no GestãoCTG. Procure de novo.");
    } catch (erro) { if (erro instanceof FalhaGestaoCtg) return new ErroCadastro(424, erro.message); throw erro; }
  }
  const autor = ({ actorId }: Contexto) => ({ origem: "ADMINISTRACAO", actorId } as const);
  async function linkar(contexto: Contexto, pessoa: Pessoa, motivo: string) {
    const { tx, actorId, agora } = contexto;
    await cancelarLinks(tx, pessoa.id, agora);
    const link = await criarLink(tx, pessoa, { criadoPor: actorId, agora });
    await auditarEntidade(tx, { tenantId: pessoa.tenant_id, autor: autor(contexto), agora, entidade: "usuarios", id: pessoa.id, acao: "GERAR_LINK_ACESSO", motivo, anterior: null, novo: { tipo: link.tipo, expira_em: link.expira_em } });
    return link;
  }
  async function criarPatrao(contexto: Contexto, { nome, email }: { nome: string; email: string }, motivo: string): Promise<Pessoa> {
    const { tx, entidadeId, alvoId, agora } = contexto;
    await tx.insert(usuarios).values({ id: alvoId, tenant_id: entidadeId, nome, email, role: "PATRAO", ativo: 1, created_at: agora });
    const gravado = await lerPatrao(contexto);
    await auditarEntidade(tx, { tenantId: entidadeId, autor: autor(contexto), agora, entidade: "usuarios", id: alvoId, acao: "INCLUIR_PATRAO", motivo, anterior: null, novo: paraAuditoria(gravado) });
    return gravado;
  }

  api.get("/api/v1/plataforma/entidades", async (request, reply) => {
    await exigirPlataforma(banco, request);
    const linhas = await banco.select({
      id: tenants.id, nome_entidade: tenants.nome_entidade, slug: tenants.slug, cidade: tenants.cidade, uf: tenants.uf, ativo: tenants.ativo,
      entraram: sql<number>`(SELECT count(*) FROM usuarios u WHERE u.tenant_id = "tenants"."id" AND u.role = 'PATRAO' AND u.ativo = 1 AND u.password_hash IS NOT NULL)`,
      rodeios: sql<number>`(SELECT count(*) FROM rodeios r WHERE r.tenant_id = "tenants"."id")`,
      em_andamento: sql<number>`(SELECT count(*) FROM rodeios r WHERE r.tenant_id = "tenants"."id" AND r.status = 'EM_ANDAMENTO')`,
    }).from(tenants).where(ne(tenants.slug, SLUG_PLATAFORMA)).orderBy(desc(tenants.ativo), sql`${tenants.nome_entidade} COLLATE NOCASE`, asc(tenants.id));
    return reply.header("cache-control", "no-store").send(entidadesPlataformaSchema.parse({ entidades: linhas.map(({ entraram, rodeios: total, em_andamento, ...linha }) => ({ ...linha, patrao_entrou: Number(entraram) > 0, rodeios: Number(total), em_andamento: Number(em_andamento) })), gestaoctg: gestaoctg !== undefined }));
  });

  api.get("/api/v1/plataforma/entidades/:id", async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Entidade inválida." });
    await exigirPlataforma(banco, request);
    const { id } = params.data, agora = new Date().toISOString();
    try {
      const dados = await banco.transaction(async (tx) => {
        const entidade = await lerEntidade(tx, id), quem = alias(usuarios, "quem"), sobre = alias(usuarios, "sobre");
        const patroes = await tx.select().from(usuarios).where(and(eq(usuarios.tenant_id, id), eq(usuarios.role, "PATRAO"))).orderBy(desc(usuarios.ativo), asc(usuarios.nome), asc(usuarios.id));
        const linhas = await tx.select({ registro: auditoria_entidades, por: quem.nome, alvo: sobre.nome }).from(auditoria_entidades)
          .leftJoin(quem, eq(quem.id, auditoria_entidades.usuario_id)).leftJoin(sobre, and(eq(sobre.id, auditoria_entidades.registro_id), eq(sobre.tenant_id, id)))
          .where(eq(auditoria_entidades.tenant_id, id)).orderBy(desc(auditoria_entidades.created_at), desc(auditoria_entidades.id)).limit(LIMITE_HISTORICO);
        const pessoas: PessoaEntidade[] = [];
        for (const patrao of patroes) pessoas.push(await apresentarPessoa(tx, patrao, agora));
        return {
          entidade: apresentarEntidade(entidade), patroes: pessoas,
          rodeios: await tx.select({ id: rodeios.id, nome: rodeios.nome, status: rodeios.status, data_inicio: rodeios.data_inicio }).from(rodeios).where(eq(rodeios.tenant_id, id)).orderBy(desc(rodeios.data_inicio), asc(rodeios.nome)),
          historico: linhas.map(({ registro, por, alvo }) => ({ id: registro.id, em: registro.created_at, acao: registro.acao, titulo: ACOES.get(registro.acao) ?? registro.acao, origem: registro.origem, por, motivo: registro.motivo, alvo,
            ...compararRegistros(registro.valor_anterior_json, registro.valor_novo_json) })),
          gestaoctg: await apresentarGestaoCtg(tx, id, gestaoctg !== undefined), recebimento: await apresentarRecebimento(tx, id, pagamentos),
        };
      });
      return reply.header("cache-control", "no-store").send(entidadeDetalheSchema.parse(dados));
    } catch (erro) { return responderErro(reply, erro); }
  });

  // Só procura, nada é gravado. O limite segura quem tentar varrer os CTGs do outro sistema com uma conta tomada.
  api.post("/api/v1/plataforma/gestaoctg/busca", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
    await exigirPlataforma(banco, request);
    const corpo = buscarCtgSchema.safeParse(request.body, semDetalhe);
    if (!corpo.success) return reply.code(422).send({ erro: "Digite o CNPJ do CTG ou o e-mail do patrão." });
    if (!gestaoctg) return reply.code(409).send({ erro: "A ligação com o GestãoCTG não está ativada nesta instalação." });
    let ctgs: CtgExterno[];
    try { ctgs = await gestaoctg.procurar(corpo.data); }
    catch (erro) { if (erro instanceof FalhaGestaoCtg) return reply.code(424).send({ erro: erro.message }); throw erro; }
    const donos = ctgs.length ? await banco.select({ ctg_id: ligacoes_gestaoctg.ctg_id, nome: tenants.nome_entidade }).from(ligacoes_gestaoctg).innerJoin(tenants, eq(tenants.id, ligacoes_gestaoctg.tenant_id)).where(inArray(ligacoes_gestaoctg.ctg_id, ctgs.map(({ id }) => id))) : [];
    return reply.header("cache-control", "no-store").send(ctgsEncontradosSchema.parse({ ctgs: ctgs.map((ctg) => ({ ...ctg, ligado_a: donos.find(({ ctg_id }) => ctg_id === ctg.id)?.nome ?? null })) }));
  });

  mutacao({ caminho: "", acao: "criar-entidade", codigo: 201, corpo: cadastrarEntidadeSchema, resultado: z.strictObject({ entidade: entidadeGravadaSchema, link: linkGravadoSchema }),
    apresentar: ({ entidade, link }) => entidadeCriadaSchema.parse({ entidade, link: apresentarLink(segredo, link) }),
    preparar: async ({ gestaoctg_id }) => gestaoctg_id === undefined ? null : confirmarCtg(gestaoctg_id),
    aplicar: async (contexto, { entidade, patrao }, ctg) => {
      const { tx, entidadeId, agora } = contexto;
      if (ctg instanceof ErroCadastro) throw ctg;
      await exigirIdentidadeLivre(contexto, entidade);
      if (await donoDoEmail(tx, patrao.email, contexto.alvoId)) throw emailOcupado();
      await tx.insert(tenants).values({ id: entidadeId, ...entidade, ativo: 1, created_at: agora, updated_at: agora });
      const gravada = apresentarEntidade(await lerEntidade(tx, entidadeId));
      await auditarEntidade(tx, { tenantId: entidadeId, autor: autor(contexto), agora, entidade: "tenants", id: entidadeId, acao: "CRIAR_ENTIDADE", motivo: "Cadastro feito pela administração.", anterior: null, novo: gravada });
      if (ctg) await ligar(contexto, ctg, entidade.cnpj, "Cadastro trazido do GestãoCTG.");
      const pessoa = await criarPatrao(contexto, patrao, "Patrão informado no cadastro da entidade.");
      return { entidade: gravada, link: await linkar(contexto, pessoa, "Convite do patrão no cadastro da entidade.") };
    } });

  mutacao({ caminho: "/:id/editar", acao: "editar-entidade", codigo: 200, corpo: editarEntidadeSchema, resultado: z.strictObject({ entidade: entidadeGravadaSchema }),
    aplicar: async (contexto, { entidade, versao_esperada, motivo }) => {
      const { tx, entidadeId, agora } = contexto, atual = await lerEntidade(tx, entidadeId);
      if (atual.updated_at !== versao_esperada) throw new ErroCadastro(409, "Este cadastro foi alterado por outra pessoa. Recarregue antes de salvar.");
      if (ACORDO_ENTIDADE.some((chave) => entidade[chave] !== atual[chave])) {
        if (!motivo) throw campo("motivo", "Informe o motivo para mudar o acordo, o CNPJ ou o identificador.");
        await exigirForaDaOperacao(contexto, "O acordo com a entidade só muda depois do encerramento.");
      }
      await exigirIdentidadeLivre(contexto, entidade);
      await tx.update(tenants).set({ ...entidade, updated_at: versaoSeguinte(atual.updated_at, agora) }).where(eq(tenants.id, entidadeId));
      const gravada = apresentarEntidade(await lerEntidade(tx, entidadeId));
      await auditarEntidade(tx, { tenantId: entidadeId, autor: autor(contexto), agora, entidade: "tenants", id: entidadeId, acao: "EDITAR_ENTIDADE", motivo: motivo ?? "Edição do cadastro pela administração.", anterior: apresentarEntidade(atual), novo: gravada });
      return { entidade: gravada };
    } });

  mutacao({ caminho: "/:id/situacao", acao: "situacao-entidade", codigo: 200, corpo: situacaoEntidadeSchema, resultado: z.strictObject({ entidade: entidadeGravadaSchema }),
    aplicar: async (contexto, { ativo, versao_esperada, motivo }) => {
      const { tx, entidadeId, agora } = contexto, atual = await lerEntidade(tx, entidadeId);
      if (atual.updated_at !== versao_esperada) throw new ErroCadastro(409, "Este cadastro foi alterado por outra pessoa. Recarregue antes de salvar.");
      if (atual.ativo === ativo) throw new ErroCadastro(409, ativo ? "Esta entidade já está ativa." : "Esta entidade já está suspensa.");
      if (!ativo) await exigirForaDaOperacao(contexto, "Suspender agora derrubaria a operação do parque.");
      await tx.update(tenants).set({ ativo, updated_at: versaoSeguinte(atual.updated_at, agora) }).where(eq(tenants.id, entidadeId));
      const gravada = apresentarEntidade(await lerEntidade(tx, entidadeId));
      await auditarEntidade(tx, { tenantId: entidadeId, autor: autor(contexto), agora, entidade: "tenants", id: entidadeId, acao: ativo ? "REATIVAR_ENTIDADE" : "SUSPENDER_ENTIDADE", motivo, anterior: { ativo: atual.ativo }, novo: { ativo } });
      return { entidade: gravada };
    } });

  mutacao({ caminho: "/:id/gestaoctg/ligar", acao: "ligar-gestaoctg", codigo: 200, corpo: ligarCtgSchema, resultado: gestaoctgSalvoSchema,
    preparar: async ({ gestaoctg_id }) => confirmarCtg(gestaoctg_id),
    aplicar: async (contexto, { motivo }, ctg) => {
      const { tx, entidadeId } = contexto, entidade = await lerEntidade(tx, entidadeId);
      if (!ctg || ctg instanceof ErroCadastro) throw ctg ?? new ErroCadastro(409, "CTG não confirmado.");
      await ligar(contexto, ctg, entidade.cnpj, motivo);
      return { gestaoctg: await apresentarGestaoCtg(tx, entidadeId, true) };
    } });
  mutacao({ caminho: "/:id/gestaoctg/desligar", acao: "desligar-gestaoctg", codigo: 200, corpo: desligarCtgSchema, resultado: gestaoctgSalvoSchema,
    aplicar: async (contexto, { motivo }) => {
      const { tx, entidadeId } = contexto;
      await lerEntidade(tx, entidadeId);
      await desligar(contexto, motivo);
      return { gestaoctg: await apresentarGestaoCtg(tx, entidadeId, gestaoctg !== undefined) };
    } });

  // Para a conta que o provedor aprovou e cujo aviso não chegou: quem confirma olhou no painel do provedor, e isso fica registrado.
  mutacao({ caminho: "/:id/recebimento/confirmar", acao: "confirmar-recebimento", codigo: 200, corpo: confirmarContaSchema, resultado: recebimentoSalvoSchema,
    aplicar: async (contexto, { conta_id, motivo }) => {
      const { tx, entidadeId, agora } = contexto;
      if (!pagamentos?.some(({ adapter }) => adapter.exigeSubconta)) throw new ErroCadastro(409, "Esta instalação não usa conta de recebimento.");
      await lerEntidade(tx, entidadeId);
      await confirmarConta(tx, { tenantId: entidadeId, actorId: autor(contexto).actorId, contaId: conta_id, motivo, agora });
      return { recebimento: await apresentarRecebimento(tx, entidadeId, pagamentos) };
    } });

  mutacao({ caminho: "/:id/patroes", acao: "incluir-patrao", codigo: 201, corpo: incluirPatraoSchema, resultado: patraoIncluidoSchema.extend({ link: linkGravadoSchema.nullable() }),
    apresentar: ({ link, ...dados }) => patraoIncluidoSchema.parse({ ...dados, link: link && apresentarLink(segredo, link) }),
    aplicar: async (contexto, { patrao, motivo }) => {
      const { tx, entidadeId, agora } = contexto;
      await lerEntidade(tx, entidadeId);
      const dono = await donoDoEmail(tx, patrao.email, contexto.alvoId);
      if (!dono) {
        const pessoa = await criarPatrao(contexto, patrao, motivo), link = await linkar(contexto, pessoa, "Convite do patrão incluído pela administração.");
        return { pessoa: await apresentarPessoa(tx, pessoa, agora), era_da_equipe: null, link };
      }
      if (dono.tenant_id !== entidadeId) throw emailOcupado();
      if (dono.role === "PATRAO") throw campo("patrao.email", dono.ativo ? "Esta pessoa já é patrão desta entidade." : "Esta pessoa já foi patrão desta entidade. Reative o acesso na lista.");
      // Quem já trabalha na equipe continua com a mesma conta, a mesma senha e o mesmo histórico.
      const promovido = { ...contexto, alvoId: dono.id };
      await tx.update(usuarios).set({ role: "PATRAO", ativo: 1, nome: patrao.nome }).where(eq(usuarios.id, dono.id));
      const pessoa = await lerPatrao(promovido);
      await auditarEntidade(tx, { tenantId: entidadeId, autor: autor(contexto), agora, entidade: "usuarios", id: dono.id, acao: "PROMOVER_PATRAO", motivo, anterior: paraAuditoria(dono), novo: paraAuditoria(pessoa) });
      const link = pessoa.password_hash === null ? await linkar(promovido, pessoa, "Convite de quem passou da equipe a patrão.") : null;
      return { pessoa: await apresentarPessoa(tx, pessoa, agora), era_da_equipe: papelEquipeSchema.parse(dono.role), link };
    } });

  mutacao({ caminho: "/:id/patroes/:alvoId/editar", acao: "editar-patrao", codigo: 200, corpo: editarPatraoSchema, resultado: patraoSalvoSchema,
    aplicar: async (contexto, { patrao: { nome, email, ativo }, versao_esperada, motivo }) => {
      const { tx, entidadeId, alvoId, agora } = contexto, atual = await lerPatrao(contexto);
      if (versaoDaLinha(atual) !== versao_esperada) throw new ErroCadastro(409, "Esta pessoa foi alterada por outro usuário. Recarregue antes de salvar.");
      if (await donoDoEmail(tx, email, alvoId)) throw emailOcupado();
      if (!ativo && atual.ativo) {
        const [outro] = await tx.select({ id: usuarios.id }).from(usuarios).where(and(eq(usuarios.tenant_id, entidadeId), eq(usuarios.role, "PATRAO"), eq(usuarios.ativo, 1), ne(usuarios.id, alvoId))).limit(1);
        if (!outro) throw new ErroCadastro(409, "É o único patrão com acesso. Inclua o novo patrão antes de desativar este.");
      }
      await tx.update(usuarios).set({ nome, email, ativo }).where(and(eq(usuarios.id, alvoId), eq(usuarios.tenant_id, entidadeId)));
      // O convite foi para o endereço antigo: se estava errado, outra pessoa pode ter recebido.
      if (email !== atual.email || !ativo) await cancelarLinks(tx, alvoId, agora);
      const pessoa = await lerPatrao(contexto);
      await auditarEntidade(tx, { tenantId: entidadeId, autor: autor(contexto), agora, entidade: "usuarios", id: alvoId, acao: "EDITAR_PATRAO", motivo, anterior: paraAuditoria(atual), novo: paraAuditoria(pessoa) });
      return { pessoa: await apresentarPessoa(tx, pessoa, agora) };
    } });

  mutacao({ caminho: "/:id/patroes/:alvoId/link", acao: "link-patrao", codigo: 201, corpo: gerarLinkSchema, resultado: z.strictObject({ link: linkGravadoSchema }),
    apresentar: ({ link }) => linkGeradoSchema.parse({ link: apresentarLink(segredo, link) }),
    aplicar: async (contexto) => {
      if ((await lerEntidade(contexto.tx, contexto.entidadeId)).ativo !== 1) throw new ErroCadastro(409, "A entidade está suspensa. Reative antes de gerar o link.");
      const pessoa = await lerPatrao(contexto);
      if (pessoa.ativo !== 1) throw new ErroCadastro(409, "Esta pessoa está sem acesso. Reative antes de gerar o link.");
      if (!pessoa.email) throw new ErroCadastro(409, "Cadastre o e-mail desta pessoa antes de gerar o link.");
      return { link: await linkar(contexto, pessoa, "Link gerado pela administração.") };
    } });
}
