import { hash } from "bcryptjs";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { consultarLinkSchema, esqueciSenhaRespostaSchema, esqueciSenhaSchema, linkConsultadoSchema, linkUsadoSchema, usarLinkSchema, VALIDADE_PEDIDO_MINUTOS } from "@gestao-campeira/contracts";
import { links_acesso, tenants, usuarios } from "@gestao-campeira/db";
import type { Email } from "../adapters/email.js";
import { resumoDoPin } from "../auth/pin.js";
import { auditarEntidade } from "../plataforma/auditoria.js";
import { camposInvalidos, comRecibo, ErroCadastro, responderErro, semDetalhe } from "../rodeios/mutacao.js";
import type { Banco, Leitor } from "../rodeios/mutacao.js";
import { abrirCodigo, apresentarLink, cancelarLinks, criarLink, linkGravadoSchema } from "./links.js";

/** Mesmo custo da senha definida pela patronagem. */
const CUSTO_SENHA = 12, PEDIDOS_POR_HORA = 3, HORA = 3_600_000;
const porMinuto = (max: number) => ({ config: { rateLimit: { max, timeWindow: "1 minute" } } });

type Configuracao = { segredo: string; webOrigin: string; email: Email | undefined };

async function lerLink(leitor: Leitor, id: string) {
  const [linha] = await leitor.select({ link: links_acesso, pessoa: usuarios, entidade: tenants.nome_entidade }).from(links_acesso)
    .innerJoin(usuarios, and(eq(usuarios.id, links_acesso.usuario_id), eq(usuarios.tenant_id, links_acesso.tenant_id), eq(usuarios.ativo, 1)))
    .innerJoin(tenants, and(eq(tenants.id, links_acesso.tenant_id), eq(tenants.ativo, 1)))
    .where(eq(links_acesso.id, id));
  return linha;
}
type Linha = NonNullable<Awaited<ReturnType<typeof lerLink>>>;
/** Quem tem o código recebeu o link de verdade: dá para dizer por que ele não abre mais. */
function conferir(linha: Linha | undefined, agora: string): Linha & { pessoa: { email: string } } {
  if (!linha?.pessoa.email) throw new ErroCadastro(404, "Este link não vale. Confira se ele foi copiado inteiro ou peça um novo.");
  if (linha.link.usado_em) throw new ErroCadastro(410, "Este link já foi usado. Entre com a senha que você criou ou peça um novo.");
  if (linha.link.cancelado_em) throw new ErroCadastro(410, "Este link foi trocado por outro. Use o mais recente ou peça um novo.");
  if (linha.link.expira_em <= agora) throw new ErroCadastro(410, "Este link venceu. Peça um novo.");
  return { ...linha, pessoa: { ...linha.pessoa, email: linha.pessoa.email } };
}

export function registrarAcesso(api: FastifyInstance, banco: Banco, { segredo, webOrigin, email }: Configuracao): void {
  api.post("/api/v1/acesso/consultar", porMinuto(20), async (request, reply) => {
    const corpo = consultarLinkSchema.safeParse(request.body, semDetalhe);
    if (!corpo.success) return reply.code(422).send(camposInvalidos(corpo.error));
    try {
      const id = abrirCodigo(segredo, corpo.data.codigo);
      const { link, pessoa, entidade } = conferir(id ? await lerLink(banco, id) : undefined, new Date().toISOString());
      return reply.header("cache-control", "no-store").send(linkConsultadoSchema.parse({ tipo: link.tipo, nome: pessoa.nome, email: pessoa.email, entidade, papel: pessoa.role, expira_em: link.expira_em }));
    } catch (erro) { return responderErro(reply, erro); }
  });

  api.post("/api/v1/acesso/usar", porMinuto(10), async (request, reply) => {
    const corpo = usarLinkSchema.safeParse(request.body, semDetalhe);
    if (!corpo.success) return reply.code(422).send(camposInvalidos(corpo.error));
    const { client_mutation_id, codigo, senha } = corpo.data;
    try {
      const id = abrirCodigo(segredo, codigo), antes = id ? await lerLink(banco, id) : undefined;
      if (!id || !antes) throw new ErroCadastro(404, "Este link não vale. Confira se ele foi copiado inteiro ou peça um novo.");
      // Link encerrado não gasta bcrypt. A recusa fica para dentro da transação, porque repetir a mesma solicitação precisa devolver o que ela já gravou.
      const nova = antes.link.usado_em || antes.link.cancelado_em ? null : await hash(senha, CUSTO_SENHA);
      const dados = await comRecibo(banco, { client_mutation_id, tenantId: antes.link.tenant_id, resumo: ["usar-link", id, resumoDoPin(segredo, senha)], resultado: linkUsadoSchema }, async (tx, agora) => {
        const { link, pessoa } = conferir(await lerLink(tx, id), agora);
        if (!nova) throw new Error("Senha sem preparo.");
        await tx.update(usuarios).set({ password_hash: nova }).where(and(eq(usuarios.id, pessoa.id), eq(usuarios.tenant_id, link.tenant_id)));
        await tx.update(links_acesso).set({ usado_em: agora }).where(eq(links_acesso.id, id));
        await cancelarLinks(tx, pessoa.id, agora);
        await auditarEntidade(tx, { tenantId: link.tenant_id, autor: { origem: "PROPRIA_PESSOA", actorId: null }, agora, entidade: "usuarios", id: pessoa.id, acao: "USAR_LINK_ACESSO",
          motivo: link.tipo === "CONVITE" ? "Primeira senha criada pelo link de convite." : "Senha nova criada pelo link de redefinição.", anterior: { tem_senha: pessoa.password_hash !== null }, novo: { tem_senha: true } });
        return linkUsadoSchema.parse({ email: pessoa.email, papel: pessoa.role });
      });
      return reply.header("cache-control", "no-store").send(dados);
    } catch (erro) { return responderErro(reply, erro); }
  });

  /** Envios ainda em andamento: a API só fecha depois deles. */
  const pendentes = new Set<Promise<void>>();
  async function mandarLink(client_mutation_id: string, para: string): Promise<void> {
    if (!email) return;
    const [conta, repetida] = await banco.select({ pessoa: usuarios, entidade: tenants.nome_entidade }).from(usuarios).innerJoin(tenants, and(eq(tenants.id, usuarios.tenant_id), eq(tenants.ativo, 1)))
      .where(and(sql`lower(${usuarios.email}) = ${para}`, eq(usuarios.ativo, 1))).limit(2);
    if (!conta?.pessoa.email || repetida) return;
    const { pessoa, entidade } = conta;
    let novo = false;
    const link = await comRecibo(banco, { client_mutation_id, tenantId: pessoa.tenant_id, resumo: ["pedir-link", pessoa.id], resultado: linkGravadoSchema.nullable() }, async (tx, agora) => {
      const recentes = await tx.select({ id: links_acesso.id }).from(links_acesso).where(and(eq(links_acesso.usuario_id, pessoa.id), isNull(links_acesso.criado_por), gt(links_acesso.created_at, new Date(Date.parse(agora) - HORA).toISOString())));
      if (recentes.length >= PEDIDOS_POR_HORA) return null;
      novo = true;
      const gravado = await criarLink(tx, pessoa, { criadoPor: null, agora, validadeMs: VALIDADE_PEDIDO_MINUTOS * 60_000 });
      await auditarEntidade(tx, { tenantId: pessoa.tenant_id, autor: { origem: "PROPRIA_PESSOA", actorId: null }, agora, entidade: "usuarios", id: pessoa.id, acao: "PEDIR_LINK_ACESSO", motivo: "Pedido feito na tela de entrada.", anterior: null, novo: { tipo: gravado.tipo, expira_em: gravado.expira_em } });
      return gravado;
    });
    if (!link || !novo) return;
    await email.enviar({ para, assunto: "Crie uma senha nova no GestãoCampeira", texto: [
      `Olá, ${pessoa.nome}.`, `Recebemos um pedido para criar uma senha nova no GestãoCampeira, na conta de ${entidade}.`,
      `Abra este endereço em até ${VALIDADE_PEDIDO_MINUTOS} minutos:\n${webOrigin}${apresentarLink(segredo, link).caminho}`,
      "Se não foi você, ignore esta mensagem. Nada muda na sua conta.",
    ].join("\n\n") });
  }
  api.post("/api/v1/acesso/esqueci", porMinuto(5), async (request, reply) => {
    const corpo = esqueciSenhaSchema.safeParse(request.body, semDetalhe);
    if (!corpo.success) return reply.code(422).send(camposInvalidos(corpo.error));
    // A resposta não espera a busca nem o envio: a demora também contaria se a conta existe.
    const envio = mandarLink(corpo.data.client_mutation_id, corpo.data.email)
      .catch(() => { request.log.error({ id: request.id }, "Falha ao enviar o link de acesso por e-mail."); }).finally(() => { pendentes.delete(envio); });
    pendentes.add(envio);
    return reply.header("cache-control", "no-store").send(esqueciSenhaRespostaSchema.parse({ envio: email !== undefined }));
  });
  api.addHook("preClose", async () => { await Promise.all(pendentes); email?.fechar(); });
}
