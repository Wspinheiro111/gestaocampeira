import { and, eq, ne } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Socket } from "socket.io";
import { z } from "zod";
import { avisoMidiaSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { canchas, openDatabase, rodeios, tenants } from "@gestao-campeira/db";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const LIMITE_CONEXOES = 2000, LIMITE_PEDIDOS = 20;
const acompanharSchema = z.strictObject({ rodeio_id: uuidV7Schema, cancha_id: uuidV7Schema });

export type CanalMidia = {
  /** Há retrato novo da cancha. `revisado` acende o selo de correção nas telas. */
  avisar(canchaId: string, revisado?: boolean): void;
  avisarRodeio(rodeioId: string): Promise<void>;
  /** Avisa depois do intervalo anti-gafe, quando o resultado passa a poder ser lido. */
  agendar(canchaId: string, atrasoMs: number): void;
  /** Muda a cada aviso: uma leitura começada antes dele não serve para depois. */
  versao(canchaId: string): number;
};
declare module "fastify" {
  interface FastifyInstance { midia: CanalMidia }
}

/**
 * Canal aberto de telão e transmissão. Não exige senha porque não carrega resultado: só diz que há algo novo para buscar na rota pública,
 * que aplica o intervalo de conferência e a proteção de nomes. Nada do canal autenticado passa por aqui.
 */
export function criarCanalMidia(api: FastifyInstance, banco: Banco): void {
  const canal = api.salas.of("/midia");
  const versoes = new Map<string, number>();
  const agendados = new Set<NodeJS.Timeout>();
  const midia: CanalMidia = {
    avisar(canchaId, revisado = false) {
      versoes.set(canchaId, (versoes.get(canchaId) ?? 0) + 1);
      canal.to(canchaId).emit("midia:atualizar", avisoMidiaSchema.parse({ cancha_id: canchaId, revisado }));
    },
    async avisarRodeio(rodeioId) {
      try { for (const { id } of await banco.select({ id: canchas.id }).from(canchas).where(eq(canchas.rodeio_id, rodeioId))) midia.avisar(id); }
      catch { api.log.error("Não foi possível avisar as telas do rodeio."); }
    },
    agendar(canchaId, atrasoMs) {
      const timer = setTimeout(() => { agendados.delete(timer); midia.avisar(canchaId); }, Math.min(Math.max(0, atrasoMs), 2147483647));
      timer.unref();
      agendados.add(timer);
    },
    versao: (canchaId) => versoes.get(canchaId) ?? 0,
  };
  api.decorate("midia", midia);
  api.addHook("onClose", () => { for (const timer of agendados) clearTimeout(timer); agendados.clear(); });
  canal.on("connection", (socket: Socket) => {
    if (canal.sockets.size > LIMITE_CONEXOES) { socket.disconnect(true); return; }
    let pedidos = 0;
    socket.on("acompanhar", async (...dados: unknown[]) => {
      const responder = dados.at(-1);
      const confirmar = (ok: boolean) => { if (typeof responder === "function") responder({ ok }); };
      if (++pedidos > LIMITE_PEDIDOS) { socket.disconnect(true); return; }
      const pedido = acompanharSchema.safeParse(dados[0]);
      if (!pedido.success) { confirmar(false); return; }
      try {
        const [cancha] = await banco.select({ id: canchas.id }).from(canchas).innerJoin(rodeios, eq(rodeios.id, canchas.rodeio_id)).innerJoin(tenants, eq(tenants.id, canchas.tenant_id))
          .where(and(eq(canchas.id, pedido.data.cancha_id), eq(canchas.rodeio_id, pedido.data.rodeio_id), eq(canchas.ativa, 1), eq(tenants.ativo, 1), ne(rodeios.status, "RASCUNHO")));
        if (!cancha) { confirmar(false); return; }
        // Uma tela mostra uma cancha: trocar de cancha deixa a anterior.
        for (const sala of socket.rooms) if (sala !== socket.id) await socket.leave(sala);
        await socket.join(cancha.id);
        confirmar(true);
      } catch { confirmar(false); }
    });
  });
}
