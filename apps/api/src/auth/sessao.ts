import { createHash } from "node:crypto";
import { compare } from "bcryptjs";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { pinSchema, roleSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { rodeios, tenants, usuarios } from "@gestao-campeira/db";
import type { openDatabase } from "@gestao-campeira/db";
import { tentarPin } from "./tentativas.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Papel = z.infer<typeof roleSchema>;
const sessaoSchema = z.object({
  sub: uuidV7Schema,
  tenant_id: uuidV7Schema,
  rodeio_id: uuidV7Schema.optional(),
  iat: z.number().int(), marca: z.string().optional(),
});
/** Segundo em que a pessoa criou a senha pelo link, ou zero. Quem redefine a senha pode ter perdido o aparelho: a sessão aberta antes disso não vale mais, nem a do PIN. */
const senhaTrocadaEm = sql<number>`coalesce((select max(cast(strftime('%s', links_acesso.usado_em) as integer)) from links_acesso where links_acesso.usuario_id = ${usuarios.id}), 0)`;

/** Identifica a senha ou o PIN da entrada sem revelar nada dele. O relógio da sessão conta segundos: só a marca distingue o antigo do novo quando a entrada e a troca caem no mesmo segundo. */
const marcaDe = (hash: string | null) => createHash("sha256").update(hash ?? "").digest("base64url").slice(0, 16);
/** O que toda conferência de sessão precisa ler da pessoa. */
export const colunasDaSessao = { senha: usuarios.password_hash, pin: usuarios.pin_cancha_hash, senhaTrocadaEm };
/** Só a sessão aberta com o PIN diz o rodeio dela: trocar o PIN encerra essa, e trocar a senha encerra a outra. */
export const sessaoContinua = (sessao: { iat: number; marca?: string; rodeio_id?: string }, conta: { senha: string | null; pin: string | null; senhaTrocadaEm: number }) =>
  sessao.iat >= Number(conta.senhaTrocadaEm) && (sessao.marca === undefined || sessao.marca === marcaDe(sessao.rodeio_id ? conta.pin : conta.senha));

const loginSchema = z.strictObject({
  email: z.email().max(254).transform((email) => email.toLowerCase()),
  senha: z.string().min(1).refine((senha) => Buffer.byteLength(senha, "utf8") <= 72),
  tenant_slug: z.string().trim().min(1).max(100).optional(),
});
/** `aparelho` é o papel que o Hub deu a este aparelho na última vez que alguém entrou por ele. Um papel que não vale não é erro: o aparelho só conta como desconhecido. */
const loginPinSchema = z.strictObject({ rodeio_id: uuidV7Schema, pin: pinSchema, aparelho: z.string().max(4096).optional() });
/** Não tem `sub` nem entidade, então não abre nada: só diz de quem é o aparelho, para os erros de um desconhecido não deixarem um jurado de fora no meio da prova. */
const aparelhoSchema = z.object({ aparelho_de: uuidV7Schema, rodeio_id: uuidV7Schema });
const VALIDADE_DO_APARELHO = "30d";
const hashSemUsuario = "$2b$12$El4K70Wp1n8QldN4a8P5XerGl1cNQKV5I5hKdhJvOy8n0lbbIYE6a";

export class ErroDeSessao extends Error {
  constructor(readonly statusCode: 401 | 403 | 404, mensagem: string) {
    super(mensagem);
  }
}

export async function exigirSessao(
  banco: Banco, request: FastifyRequest, papeis: readonly Papel[], rodeioId?: string,
) {
  let sessao: z.infer<typeof sessaoSchema>;
  try {
    sessao = sessaoSchema.parse(await request.jwtVerify());
  } catch {
    throw new ErroDeSessao(401, "Sessão inválida ou expirada.");
  }

  const [usuario] = await banco.select({ id: usuarios.id, role: usuarios.role, ...colunasDaSessao })
    .from(usuarios).innerJoin(tenants, eq(tenants.id, usuarios.tenant_id))
    .where(and(eq(usuarios.id, sessao.sub), eq(usuarios.tenant_id, sessao.tenant_id), eq(usuarios.ativo, 1), eq(tenants.ativo, 1)));
  if (!usuario || !sessaoContinua(sessao, usuario)) throw new ErroDeSessao(401, "Sessão inválida ou expirada.");
  const papel = roleSchema.parse(usuario.role);
  if (!papeis.includes(papel)) throw new ErroDeSessao(403, "Seu perfil não tem acesso a esta operação.");

  if (rodeioId) {
    const [rodeio] = await banco.select({ id: rodeios.id }).from(rodeios)
      .where(and(eq(rodeios.id, rodeioId), eq(rodeios.tenant_id, sessao.tenant_id)));
    if (!rodeio || (sessao.rodeio_id && sessao.rodeio_id !== rodeioId)) throw new ErroDeSessao(404, "Rodeio não encontrado.");
  } else if (sessao.rodeio_id) {
    throw new ErroDeSessao(403, "A sessão por PIN é restrita ao rodeio.");
  }
  return { actorId: usuario.id, tenantId: sessao.tenant_id, papel };
}

function lerAparelho(api: FastifyInstance, papel: string | undefined, rodeioId: string): string | null {
  if (!papel) return null;
  try {
    const dados = aparelhoSchema.parse(api.jwt.verify(papel));
    return dados.rodeio_id === rodeioId ? dados.aparelho_de : null;
  } catch { return null; }
}

/** Na internet, o PIN só abre o teste do tablet, que é do jurado. Seis dígitos de um patrão, adivinhados de vários endereços, abririam a equipe e a conta de recebimento: essas pessoas entram na nuvem com a senha. */
const PAPEIS_DO_PIN_NA_NUVEM = ["JUIZ", "JUIZ_CHEFE"] satisfies Papel[];

export function registrarAutenticacao(api: FastifyInstance, banco: Banco, servico: "NUVEM" | "HUB"): void {
  const limite = { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } };
  api.post("/api/v1/auth/login", limite, async (request, reply) => {
    const entrada = loginSchema.safeParse(request.body);
    if (!entrada.success) return reply.code(422).send({ erro: "Informe e-mail e senha válidos." });

    const { email, senha, tenant_slug } = entrada.data;
    const candidatos = await banco.select({
      id: usuarios.id, tenantId: usuarios.tenant_id, senha: usuarios.password_hash, role: usuarios.role,
    }).from(usuarios).innerJoin(tenants, eq(tenants.id, usuarios.tenant_id))
      .where(and(sql`lower(${usuarios.email}) = ${email}`, eq(usuarios.ativo, 1), eq(tenants.ativo, 1),
        isNotNull(usuarios.password_hash), tenant_slug ? eq(tenants.slug, tenant_slug) : undefined)).limit(2);

    const usuario = candidatos.length === 1 ? candidatos[0] : undefined;
    const confere = await compare(senha, usuario?.senha ?? hashSemUsuario);
    if (!usuario || !confere) return reply.code(401).send({ erro: "Credenciais inválidas." });

    reply.header("cache-control", "no-store");
    return { token: api.jwt.sign({ sub: usuario.id, tenant_id: usuario.tenantId, marca: marcaDe(usuario.senha) }), papel: roleSchema.parse(usuario.role) };
  });

  api.post("/api/v1/auth/login-pin", limite, async (request, reply) => {
    const entrada = loginPinSchema.safeParse(request.body);
    if (!entrada.success) return reply.code(422).send({ erro: "Informe o rodeio e um PIN de seis dígitos." });
    const { rodeio_id, pin } = entrada.data;
    const donoDoAparelho = lerAparelho(api, entrada.data.aparelho, rodeio_id);
    const candidatos = await banco.select({
      id: usuarios.id, tenantId: usuarios.tenant_id, pin: usuarios.pin_cancha_hash, role: usuarios.role,
    }).from(rodeios).innerJoin(tenants, eq(tenants.id, rodeios.tenant_id))
      .innerJoin(usuarios, eq(usuarios.tenant_id, rodeios.tenant_id))
      .where(and(eq(rodeios.id, rodeio_id), eq(usuarios.ativo, 1), eq(tenants.ativo, 1), isNotNull(usuarios.pin_cancha_hash),
        servico === "NUVEM" ? inArray(usuarios.role, PAPEIS_DO_PIN_NA_NUVEM) : undefined));

    const correspondencias: typeof candidatos = [];
    const chave = candidatos.some(({ id }) => id === donoDoAparelho) ? `aparelho:${donoDoAparelho}` : `rodeio:${rodeio_id}`;
    // Sem ninguém a conferir, o rodeio não existe aqui ou a equipe não tem PIN: não há o que adivinhar nem o que contar.
    if (candidatos.length) await tentarPin(banco, chave, "entre por um aparelho que já entrou neste rodeio.", async () => {
      for (const usuario of candidatos) if (usuario.pin && await compare(pin, usuario.pin)) correspondencias.push(usuario);
      return correspondencias.length === 1;
    });
    const usuario = correspondencias.length === 1 ? correspondencias[0] : undefined;
    if (!usuario) return reply.code(401).send({ erro: "Credenciais inválidas." });
    reply.header("cache-control", "no-store");
    return {
      token: api.jwt.sign({ sub: usuario.id, tenant_id: usuario.tenantId, rodeio_id, marca: marcaDe(usuario.pin) }),
      aparelho: api.jwt.sign({ aparelho_de: usuario.id, rodeio_id }, { expiresIn: VALIDADE_DO_APARELHO }),
      papel: roleSchema.parse(usuario.role),
    };
  });
}
