import { and, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { Server } from "socket.io";
import type { Socket } from "socket.io";
import { z } from "zod";
import { roleSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { canchas, openDatabase, rodeios, tenants, usuarios } from "@gestao-campeira/db";
import { colunasDaSessao, sessaoContinua } from "../auth/sessao.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
declare module "fastify" {
  interface FastifyInstance { salas: Server }
}
const claimsSchema = z.object({
  sub: uuidV7Schema, tenant_id: uuidV7Schema, rodeio_id: uuidV7Schema.optional(), exp: z.number().int().positive(), iat: z.number().int(), marca: z.string().optional(),
});
const papeisInternos = ["SUPER_ADMIN", "PATRAO", "DIRETOR_CAMPEIRO", "JUIZ_CHEFE", "JUIZ", "NARRADOR"];

/** O último dado do aviso vem do aparelho e pode não ser uma função. Chamá-lo sem conferir derrubaria o servidor de todos. */
function confirmacao(dados: unknown[]): (resultado: { ok: boolean }) => void {
  const responder = dados.at(-1);
  return (resultado) => { if (typeof responder === "function") responder(resultado); };
}

// As permissões podem mudar enquanto o tablet permanece conectado.
export async function emitirInterno(api: FastifyInstance, banco: Banco, canchaId: string, evento: string, dados: unknown): Promise<void> {
  try {
    const sockets = await api.salas.in(`cancha:${canchaId}:interno`).fetchSockets();
    const sessoes = sockets.flatMap((socket) => {
      const claims = claimsSchema.safeParse(socket.data.sessao);
      return claims.success ? [{ socket, claims: claims.data }] : [];
    });
    if (!sessoes.length) return;
    const contas = await banco.select({ id: usuarios.id, tenant: usuarios.tenant_id, papel: usuarios.role, ...colunasDaSessao }).from(usuarios)
      .innerJoin(tenants, eq(tenants.id, usuarios.tenant_id))
      .where(and(inArray(usuarios.id, sessoes.map((item) => item.claims.sub)), eq(usuarios.ativo, 1), eq(tenants.ativo, 1)));
    for (const { socket, claims } of sessoes) {
      if (claims.exp * 1000 > Date.now() && contas.some((conta) => conta.id === claims.sub && conta.tenant === claims.tenant_id && sessaoContinua(claims, conta) && papeisInternos.includes(conta.papel))) socket.emit(evento, dados);
      else await socket.leave(`cancha:${canchaId}:interno`);
    }
  } catch { api.log.error("Não foi possível entregar atualização interna da cancha."); }
}

export function criarSalas(api: FastifyInstance, banco: Banco, origem: string, aoEntrarNoRodeio?: (socket: Socket, rodeioId: string) => Promise<void>, hubVazio: (() => Promise<boolean>) | null = null): Server {
  const io = new Server(api.server, { cors: { origin: origem }, maxHttpBufferSize: 16_384 });
  api.decorate("salas", io);
  io.use(async (socket, next) => {
    try {
      const token = z.string().min(1).max(4096).parse(socket.handshake.auth.token);
      const claims = claimsSchema.parse(api.jwt.verify(token));
      // Recusar é definitivo para o aparelho. Com sessão boa e Hub ainda vazio, fechar a conexão faz ele tentar de novo até o rodeio chegar.
      if (await hubVazio?.()) { socket.conn.close(); return next(new Error("Hub sem rodeio.")); }
      const [usuario] = await banco.select({ role: usuarios.role, ...colunasDaSessao }).from(usuarios)
        .innerJoin(tenants, eq(tenants.id, usuarios.tenant_id))
        .where(and(eq(usuarios.id, claims.sub), eq(usuarios.tenant_id, claims.tenant_id), eq(usuarios.ativo, 1), eq(tenants.ativo, 1)));
      if (!usuario || !sessaoContinua(claims, usuario) || !roleSchema.safeParse(usuario.role).success || claims.exp * 1000 <= Date.now()) return next(new Error("Sessão inválida."));
      socket.data.sessao = claims;
      return next();
    } catch {
      return next(new Error("Sessão inválida."));
    }
  });
  io.on("connection", (socket) => {
    const sessao = claimsSchema.parse(socket.data.sessao);
    const vencimento = setTimeout(() => socket.disconnect(true), Math.max(0, sessao.exp * 1000 - Date.now()));
    vencimento.unref();
    socket.once("disconnect", () => clearTimeout(vencimento));
    socket.on("cancha:entrar", async (...dados: unknown[]) => {
      const confirmar = confirmacao(dados), id = uuidV7Schema.safeParse(dados[0]);
      if (!id.success) { confirmar({ ok: false }); return; }
      try {
        const [cancha] = await banco.select({ id: canchas.id, papel: usuarios.role }).from(canchas)
          .innerJoin(usuarios, and(eq(usuarios.id, sessao.sub), eq(usuarios.tenant_id, canchas.tenant_id), eq(usuarios.ativo, 1)))
          .innerJoin(tenants, and(eq(tenants.id, canchas.tenant_id), eq(tenants.ativo, 1)))
          .where(and(eq(canchas.id, id.data), eq(canchas.tenant_id, sessao.tenant_id),
            sessao.rodeio_id ? eq(canchas.rodeio_id, sessao.rodeio_id) : undefined));
        if (!cancha) { confirmar({ ok: false }); return; }
        await socket.join(`cancha:${cancha.id}`);
        await socket.leave(`cancha:${cancha.id}:interno`);
        if (papeisInternos.includes(cancha.papel)) {
          await socket.join(`cancha:${cancha.id}:interno`);
        }
        confirmar({ ok: true });
      } catch {
        confirmar({ ok: false });
      }
    });
    socket.on("rodeio:entrar", async (...dados: unknown[]) => {
      const confirmar = confirmacao(dados), id = uuidV7Schema.safeParse(dados[0]);
      if (!id.success) { confirmar({ ok: false }); return; }
      try {
        const [rodeio] = await banco.select({ id: rodeios.id }).from(rodeios)
          .innerJoin(usuarios, and(eq(usuarios.id, sessao.sub), eq(usuarios.tenant_id, rodeios.tenant_id), eq(usuarios.ativo, 1)))
          .innerJoin(tenants, and(eq(tenants.id, rodeios.tenant_id), eq(tenants.ativo, 1)))
          .where(and(eq(rodeios.id, id.data), eq(rodeios.tenant_id, sessao.tenant_id), sessao.rodeio_id ? eq(rodeios.id, sessao.rodeio_id) : undefined));
        if (!rodeio) { confirmar({ ok: false }); return; }
        await socket.join(`rodeio:${rodeio.id}`);
        confirmar({ ok: true });
        await aoEntrarNoRodeio?.(socket, rodeio.id);
      } catch {
        confirmar({ ok: false });
      }
    });
  });
  return io;
}
