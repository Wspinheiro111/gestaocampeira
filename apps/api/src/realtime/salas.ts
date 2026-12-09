import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { Server } from "socket.io";
import { z } from "zod";
import { roleSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { canchas, openDatabase, tenants, usuarios } from "@gestao-campeira/db";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
declare module "fastify" {
  interface FastifyInstance { salas: Server }
}
const claimsSchema = z.object({
  sub: uuidV7Schema, tenant_id: uuidV7Schema, rodeio_id: uuidV7Schema.optional(), exp: z.number().int().positive(),
});

export function criarSalas(api: FastifyInstance, banco: Banco, origem: string): Server {
  const io = new Server(api.server, { cors: { origin: origem }, maxHttpBufferSize: 16_384 });
  api.decorate("salas", io);
  io.use(async (socket, next) => {
    try {
      const token = z.string().min(1).max(4096).parse(socket.handshake.auth.token);
      const claims = claimsSchema.parse(api.jwt.verify(token));
      const [usuario] = await banco.select({ role: usuarios.role }).from(usuarios)
        .innerJoin(tenants, eq(tenants.id, usuarios.tenant_id))
        .where(and(eq(usuarios.id, claims.sub), eq(usuarios.tenant_id, claims.tenant_id), eq(usuarios.ativo, 1), eq(tenants.ativo, 1)));
      if (!usuario || !roleSchema.safeParse(usuario.role).success || claims.exp * 1000 <= Date.now()) return next(new Error("Sessão inválida."));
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
    socket.on("cancha:entrar", async (entrada: unknown, confirmar?: (resultado: { ok: boolean }) => void) => {
      const id = uuidV7Schema.safeParse(entrada);
      if (!id.success) { confirmar?.({ ok: false }); return; }
      try {
        const [cancha] = await banco.select({ id: canchas.id }).from(canchas)
          .innerJoin(usuarios, and(eq(usuarios.id, sessao.sub), eq(usuarios.tenant_id, canchas.tenant_id), eq(usuarios.ativo, 1)))
          .innerJoin(tenants, and(eq(tenants.id, canchas.tenant_id), eq(tenants.ativo, 1)))
          .where(and(eq(canchas.id, id.data), eq(canchas.tenant_id, sessao.tenant_id),
            sessao.rodeio_id ? eq(canchas.rodeio_id, sessao.rodeio_id) : undefined));
        if (!cancha) { confirmar?.({ ok: false }); return; }
        await socket.join(`cancha:${cancha.id}`);
        confirmar?.({ ok: true });
      } catch {
        confirmar?.({ ok: false });
      }
    });
  });
  return io;
}
