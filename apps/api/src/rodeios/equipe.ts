import { isDeepStrictEqual } from "node:util";
import { compare, hash } from "bcryptjs";
import { and, asc, eq, isNotNull, ne, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { criarMembroEquipeSchema, definirPinSchema, definirSenhaSchema, editarMembroEquipeSchema, enderecoErpSchema, equipeRodeioSchema, gerarLinkSchema, membroEquipeSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { MembroEquipe } from "@gestao-campeira/contracts";
import { tenants, usuarios } from "@gestao-campeira/db";
import { apresentarLink, cancelarLinks, criarLink, linkGravadoSchema } from "../acesso/links.js";
import { enderecoErpValido, servidorErp } from "../adapters/erp.js";
import { resumoDoPin } from "../auth/pin.js";
import { exigirSessao } from "../auth/sessao.js";
import { auditar, campo, ErroCadastro, PAPEIS_CADASTRO, registrarMutacao, versaoDaLinha } from "./mutacao.js";
import type { Banco, Contexto, Leitor } from "./mutacao.js";

type Linha = typeof usuarios.$inferSelect;
const SO_PATRAO = ["PATRAO"] as const;
/** O PIN tem só um milhão de combinações: um custo maior não o protege e deixaria lenta a entrada, que confere a equipe inteira. */
const CUSTO_PIN = 10, CUSTO_SENHA = 12, TENTATIVAS = 20;

function apresentar(linha: Linha): MembroEquipe {
  const { id, nome, email, role, ativo } = linha;
  return membroEquipeSchema.parse({ id, nome, email, papel: role, ativo, tem_pin: linha.pin_cancha_hash !== null, tem_senha: linha.password_hash !== null, versao: versaoDaLinha(linha) });
}
/** Nem o PIN, nem a senha, nem a impressão deles entram na auditoria. */
const paraAuditoria = ({ id, nome, email, role, ativo, pin_cancha_hash, password_hash }: Linha) => ({ id, nome, email, papel: role, ativo, tem_pin: pin_cancha_hash !== null, tem_senha: password_hash !== null });
const daEntidade = (tenantId: string) => and(eq(usuarios.tenant_id, tenantId), ne(usuarios.role, "SUPER_ADMIN"));

async function relerMembro({ tx, tenantId, alvoId }: Contexto): Promise<Linha> {
  const [linha] = await tx.select().from(usuarios).where(and(eq(usuarios.id, alvoId), daEntidade(tenantId)));
  if (!linha) throw new ErroCadastro(404, "Pessoa não encontrada na equipe.");
  return linha;
}
/** A sessão foi conferida antes de esperar a vez no banco. Quem acabou de ser desativado não muda mais ninguém, e assim sempre resta um patrão. */
async function exigirPatrao({ tx, tenantId, actorId }: Contexto): Promise<void> {
  const [ator] = await tx.select({ id: usuarios.id }).from(usuarios).where(and(eq(usuarios.id, actorId), eq(usuarios.tenant_id, tenantId), eq(usuarios.ativo, 1), eq(usuarios.role, "PATRAO")));
  if (!ator) throw new ErroCadastro(403, "Seu perfil não pode mais alterar a equipe.");
}
/** A entrada por e-mail exige uma conta só em toda a plataforma: repetir um e-mail trancaria os dois donos para fora. */
async function exigirEmailLivre({ tx, alvoId }: Contexto, email: string | null): Promise<void> {
  if (!email) return;
  const [ocupado] = await tx.select({ id: usuarios.id }).from(usuarios).where(and(sql`lower(${usuarios.email}) = ${email}`, ne(usuarios.id, alvoId))).limit(1);
  if (ocupado) throw campo("membro.email", "Este e-mail não pode ser usado. Informe outro.");
}
const pinsDosOutros = (banco: Leitor, tenantId: string, alvoId: string | null) => banco.select({ id: usuarios.id, pin: usuarios.pin_cancha_hash }).from(usuarios)
  .where(and(eq(usuarios.tenant_id, tenantId), isNotNull(usuarios.pin_cancha_hash), alvoId ? ne(usuarios.id, alvoId) : undefined)).orderBy(asc(usuarios.id));

const resultado = z.strictObject({ membro: membroEquipeSchema });

export function registrarEquipe(api: FastifyInstance, banco: Banco, segredo: string): void {
  api.get("/api/v1/rodeios/:id/equipe", async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    const { tenantId, actorId, papel } = await exigirSessao(banco, request, PAPEIS_CADASTRO, params.data.id);
    const linhas = await banco.select().from(usuarios).where(daEntidade(tenantId)).orderBy(sql`${usuarios.ativo} desc`, asc(usuarios.nome), asc(usuarios.id));
    return reply.header("cache-control", "no-store").send(equipeRodeioSchema.parse({ equipe: linhas.map(apresentar), eu: actorId, pode_editar: papel === "PATRAO" }));
  });

  // A equipe é da entidade, não do rodeio: a tesouraria pode precisar de acesso depois do encerramento.
  const base = { papeis: SO_PATRAO, situacoes: null, resultado, codigo: 200 } as const;
  registrarMutacao(api, banco, { ...base, caminho: "equipe", acao: "criar-usuario", codigo: 201, corpo: criarMembroEquipeSchema,
    aplicar: async (contexto, { membro: { nome, email, papel } }) => {
      await exigirPatrao(contexto); await exigirEmailLivre(contexto, email);
      const { tx, tenantId, alvoId, agora } = contexto;
      await tx.insert(usuarios).values({ id: alvoId, tenant_id: tenantId, nome, email, role: papel, ativo: 1, created_at: agora });
      const gravado = await relerMembro(contexto);
      await auditar(contexto, { entidade: "usuarios", id: alvoId, acao: "CRIAR_USUARIO", motivo: "Cadastro na equipe pela patronagem.", anterior: null, novo: paraAuditoria(gravado) });
      return { membro: apresentar(gravado) };
    } });
  registrarMutacao(api, banco, { ...base, caminho: "equipe/:alvoId/editar", acao: "editar-usuario", corpo: editarMembroEquipeSchema,
    aplicar: async (contexto, { membro: { nome, email, papel, ativo }, versao_esperada, motivo }) => {
      await exigirPatrao(contexto);
      const atual = await relerMembro(contexto), { tx, tenantId, alvoId, actorId } = contexto;
      if (versaoDaLinha(atual) !== versao_esperada) throw new ErroCadastro(409, "Esta pessoa foi alterada por outro usuário. Recarregue antes de salvar.");
      if (alvoId === actorId && (papel !== atual.role || ativo !== 1)) throw new ErroCadastro(409, "Você não pode desativar o próprio acesso nem mudar a própria função.");
      if (!motivo && (papel !== atual.role || ativo !== atual.ativo)) throw campo("motivo", "Informe o motivo para mudar a função ou o acesso.");
      if (!email && atual.password_hash) throw campo("membro.email", "Esta pessoa entra com e-mail e senha. Retire a senha antes de apagar o e-mail.");
      await exigirEmailLivre(contexto, email);
      await tx.update(usuarios).set({ nome, email, role: papel, ativo }).where(and(eq(usuarios.id, alvoId), eq(usuarios.tenant_id, tenantId)));
      if (email !== atual.email || ativo !== 1) await cancelarLinks(tx, alvoId, contexto.agora);
      const gravado = await relerMembro(contexto);
      await auditar(contexto, { entidade: "usuarios", id: alvoId, acao: "EDITAR_USUARIO", motivo: motivo ?? "Edição da equipe pela patronagem.", anterior: paraAuditoria(atual), novo: paraAuditoria(gravado) });
      return { membro: apresentar(gravado) };
    } });
  registrarMutacao(api, banco, { ...base, caminho: "equipe/:alvoId/pin", acao: "definir-pin", corpo: definirPinSchema, tentativas: TENTATIVAS,
    resumir: ({ pin }) => pin && resumoDoPin(segredo, pin),
    preparar: async ({ pin }, { tenantId }, alvoId) => {
      const outros = await pinsDosOutros(banco, tenantId, alvoId);
      if (!pin) return { novo: null, outros };
      // Conta desativada também entra: ao voltar, os dois donos do mesmo PIN ficariam sem conseguir entrar.
      for (const outro of outros) if (outro.pin && await compare(pin, outro.pin)) throw campo("pin", "Escolha outro PIN.");
      return { novo: await hash(pin, CUSTO_PIN), outros };
    },
    aplicar: async (contexto, _entrada, preparado) => {
      if (!preparado) throw new Error("PIN sem preparo.");
      await exigirPatrao(contexto);
      const atual = await relerMembro(contexto), { tx, tenantId, alvoId } = contexto;
      if (!isDeepStrictEqual(await pinsDosOutros(tx, tenantId, alvoId), preparado.outros)) throw new ErroCadastro(409, "Outro PIN mudou ao mesmo tempo. Tente de novo.");
      await tx.update(usuarios).set({ pin_cancha_hash: preparado.novo }).where(and(eq(usuarios.id, alvoId), eq(usuarios.tenant_id, tenantId)));
      const gravado = await relerMembro(contexto);
      await auditar(contexto, { entidade: "usuarios", id: alvoId, acao: preparado.novo ? "DEFINIR_PIN" : "RETIRAR_PIN", motivo: preparado.novo ? "PIN de cancha definido pela patronagem." : "PIN de cancha retirado pela patronagem.", anterior: paraAuditoria(atual), novo: paraAuditoria(gravado) });
      return { membro: apresentar(gravado) };
    } });
  registrarMutacao(api, banco, { ...base, caminho: "equipe/:alvoId/senha", acao: "definir-senha", corpo: definirSenhaSchema, tentativas: TENTATIVAS,
    resumir: ({ senha }) => senha && resumoDoPin(segredo, senha),
    preparar: async ({ senha }) => ({ nova: senha === null ? null : await hash(senha, CUSTO_SENHA) }),
    aplicar: async (contexto, _entrada, preparado) => {
      if (!preparado) throw new Error("Senha sem preparo.");
      await exigirPatrao(contexto);
      const atual = await relerMembro(contexto), { tx, tenantId, alvoId, actorId } = contexto;
      if (preparado.nova && !atual.email) throw campo("senha", "Cadastre o e-mail desta pessoa antes de definir a senha.");
      if (!preparado.nova && alvoId === actorId) throw new ErroCadastro(409, "Você não pode retirar a própria senha.");
      await tx.update(usuarios).set({ password_hash: preparado.nova }).where(and(eq(usuarios.id, alvoId), eq(usuarios.tenant_id, tenantId)));
      const gravado = await relerMembro(contexto);
      await auditar(contexto, { entidade: "usuarios", id: alvoId, acao: preparado.nova ? "DEFINIR_SENHA" : "RETIRAR_SENHA", motivo: preparado.nova ? "Senha definida pela patronagem." : "Senha retirada pela patronagem.", anterior: paraAuditoria(atual), novo: paraAuditoria(gravado) });
      return { membro: apresentar(gravado) };
    } });

  registrarMutacao(api, banco, { ...base, caminho: "equipe/:alvoId/link", acao: "gerar-link-equipe", codigo: 201, corpo: gerarLinkSchema, resultado: z.strictObject({ link: linkGravadoSchema }), tentativas: TENTATIVAS,
    apresentar: ({ link }) => ({ link: apresentarLink(segredo, link) }),
    aplicar: async (contexto) => {
      await exigirPatrao(contexto);
      const atual = await relerMembro(contexto), { tx, alvoId, actorId, agora } = contexto;
      if (!atual.email) throw new ErroCadastro(409, "Cadastre o e-mail desta pessoa antes de gerar o link.");
      if (atual.ativo !== 1) throw new ErroCadastro(409, "Esta pessoa está sem acesso. Reative antes de gerar o link.");
      await cancelarLinks(tx, alvoId, agora);
      const link = await criarLink(tx, atual, { criadoPor: actorId, agora });
      await auditar(contexto, { entidade: "usuarios", id: alvoId, acao: "GERAR_LINK_ACESSO", motivo: "Link de acesso gerado pela patronagem.", anterior: null, novo: { tipo: link.tipo, expira_em: link.expira_em } });
      return { link };
    } });

  registrarMutacao(api, banco, { caminho: "erp", acao: "definir-erp", codigo: 200, papeis: SO_PATRAO, situacoes: null, corpo: enderecoErpSchema, resultado: z.strictObject({ servidor: z.string().nullable() }),
    aplicar: async (contexto, { url, motivo }) => {
      await exigirPatrao(contexto);
      const { tx, tenantId, agora } = contexto;
      if (url !== null && !enderecoErpValido(url)) throw campo("url", "Use um endereço https:// de um servidor na internet, sem usuário nem senha no link.");
      const [atual] = await tx.select({ url: tenants.webhook_erp_url }).from(tenants).where(eq(tenants.id, tenantId));
      if (!atual) throw new ErroCadastro(404, "Entidade não encontrada.");
      await tx.update(tenants).set({ webhook_erp_url: url, updated_at: agora }).where(eq(tenants.id, tenantId));
      // O link do ERP costuma trazer uma chave no caminho. Na auditoria e na resposta fica só o servidor.
      await auditar(contexto, { entidade: "tenants", id: tenantId, acao: "DEFINIR_ERP", motivo, anterior: { servidor: servidorErp(atual.url) }, novo: { servidor: servidorErp(url) } });
      return { servidor: servidorErp(url) };
    } });
}
