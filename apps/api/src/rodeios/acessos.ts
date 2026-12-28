import { createHash } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { acessoParqueEventoSchema, acessoParqueSchema, acessosParqueSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { AcessoParqueEvento } from "@gestao-campeira/contracts";
import { audit_logs, local_event_store, mutation_receipts, rodeios, usuarios } from "@gestao-campeira/db";
import { conferirPin, resumoDoPin } from "../auth/pin.js";
import { exigirSessao } from "../auth/sessao.js";
import { ErroApuracao } from "../cancha/apurar.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import type { Banco, Leitor, Transacao } from "./mutacao.js";

/** Quem pode tirar um jurado do sistema no parque, na hora e sem internet. Os demais acessos o patrão muda pela internet. */
export const PAPEIS_ACESSO = ["PATRAO", "DIRETOR_CAMPEIRO", "JUIZ_CHEFE"] as const;
type Escopo = { tenant_id: string; rodeio_id: string; actor_id: string; device_id: string };

/** Quem tirou por último o acesso da pessoa, no parque ou pela internet. Vale a ordem em que cada lado gravou, porque um corte feito sem internet chega à nuvem depois da hora em que aconteceu. */
export async function ultimoCorte(tx: Leitor, tenantId: string, usuarioId: string) {
  const [ultimo] = await tx.select({ acao: audit_logs.acao, motivo: audit_logs.motivo, em: audit_logs.created_at, por: audit_logs.usuario_id }).from(audit_logs)
    .where(and(eq(audit_logs.registro_id, usuarioId), inArray(audit_logs.acao, ["EDITAR_USUARIO", "RETIRAR_ACESSO"]), eq(audit_logs.tenant_id, tenantId),
      sql`json_extract(${audit_logs.valor_anterior_json}, '$.ativo') = 1 and json_extract(${audit_logs.valor_novo_json}, '$.ativo') = 0`)).orderBy(sql`${audit_logs}.rowid desc`).limit(1);
  return ultimo;
}
/** O parque só devolve o acesso que ele mesmo tirou. */
export async function corteNoParque(tx: Leitor, tenantId: string, usuarioId: string) {
  const corte = await ultimoCorte(tx, tenantId, usuarioId);
  return corte?.acao === "RETIRAR_ACESSO" ? corte : null;
}

/**
 * A mesma decisão no parque, na nuvem e no computador que for refeito. Nunca recusa: quando ela chega à nuvem, já valeu no parque, e o patrão pode ter mudado
 * a pessoa no meio do caminho. Aí vale o patrão, e o parque fica sabendo na leitura seguinte.
 */
export async function aplicarAcesso(tx: Transacao, { usuario_id, audit_id, acao, motivo, registrado_em }: AcessoParqueEvento, escopo: Escopo): Promise<void> {
  const daPessoa = and(eq(usuarios.id, usuario_id), eq(usuarios.tenant_id, escopo.tenant_id));
  const [pessoa] = await tx.select({ ativo: usuarios.ativo, papel: usuarios.role }).from(usuarios).where(daPessoa);
  if (!pessoa) throw new ErroApuracao("Esta pessoa não é da equipe desta entidade.");
  const devolve = acao === "DEVOLVER" && await corteNoParque(tx, escopo.tenant_id, usuario_id) !== null;
  // Quem virou patrão enquanto o parque estava sem internet continua dentro: sempre resta alguém para mudar a equipe.
  const ativo = pessoa.papel === "PATRAO" ? pessoa.ativo : acao === "RETIRAR" ? 0 : devolve ? 1 : pessoa.ativo;
  await tx.update(usuarios).set({ ativo }).where(daPessoa);
  await tx.insert(audit_logs).values({ id: audit_id, tenant_id: escopo.tenant_id, rodeio_id: escopo.rodeio_id, entidade_alvo: "usuarios", registro_id: usuario_id, acao: acao === "RETIRAR" ? "RETIRAR_ACESSO" : "DEVOLVER_ACESSO",
    usuario_id: escopo.actor_id, pin_verificado: 1, valor_anterior_json: JSON.stringify({ ativo: pessoa.ativo }), valor_novo_json: JSON.stringify({ ativo }), motivo, device_id: escopo.device_id, created_at: registrado_em });
}

/** Só no computador do parque. Pela internet, quem muda a equipe é o patrão, na tela de cadastro. */
export function registrarAcessosDoParque(api: FastifyInstance, banco: Banco, segredo: string): void {
  const juradosDe = (tenantId: string) => and(eq(usuarios.tenant_id, tenantId), eq(usuarios.role, "JUIZ"));
  api.get("/api/v1/rodeios/:id/acessos", async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    const { tenantId } = await exigirSessao(banco, request, PAPEIS_ACESSO, params.data.id);
    const dados = await banco.transaction(async (tx) => {
      const jurados = [];
      for (const { id, nome, ativo, pin } of await tx.select({ id: usuarios.id, nome: usuarios.nome, ativo: usuarios.ativo, pin: usuarios.pin_cancha_hash }).from(usuarios).where(juradosDe(tenantId)).orderBy(asc(usuarios.nome), asc(usuarios.id))) {
        const corte = ativo === 1 ? null : await corteNoParque(tx, tenantId, id);
        const [responsavel] = corte ? await tx.select({ nome: usuarios.nome }).from(usuarios).where(eq(usuarios.id, corte.por)) : [];
        jurados.push({ id, nome, ativo, tem_pin: pin !== null, corte: corte && responsavel ? { motivo: corte.motivo, em: corte.em, responsavel: responsavel.nome } : null });
      }
      return { jurados };
    });
    return reply.header("cache-control", "no-store").send(acessosParqueSchema.parse(dados));
  });

  api.post("/api/v1/rodeios/:id/acessos/:usuarioId", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema, usuarioId: uuidV7Schema }).safeParse(request.params), corpo = acessoParqueSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Informe o motivo, com pelo menos 10 caracteres, e o PIN de seis dígitos." });
    const { id: rodeio_id, usuarioId } = params.data, { pin, client_mutation_id, device_id, acao, motivo } = corpo.data;
    const sessao = await exigirSessao(banco, request, PAPEIS_ACESSO, rodeio_id), { tenantId: tenant_id, actorId: actor_id } = sessao;
    const hash = createHash("sha256").update(JSON.stringify(["acesso-no-parque", rodeio_id, usuarioId, actor_id, device_id, acao, motivo, resumoDoPin(segredo, pin)])).digest("hex");
    try {
      const pinValido = await conferirPin(banco, sessao, pin, PAPEIS_ACESSO);
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== tenant_id || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          return { status: 200, dados: acessoParqueEventoSchema.parse(JSON.parse(recibo.result_json)) } as const;
        }
        if (!await pinValido(tx)) return { status: 403, erro: "PIN inválido ou perfil sem autorização." } as const;
        const [rodeio] = await tx.select({ status: rodeios.status }).from(rodeios).where(and(eq(rodeios.id, rodeio_id), eq(rodeios.tenant_id, tenant_id)));
        if (rodeio?.status !== "EM_ANDAMENTO") return { status: 409, erro: "O acesso só muda por aqui com o rodeio em andamento neste computador." } as const;
        const [jurado] = await tx.select({ ativo: usuarios.ativo }).from(usuarios).where(and(eq(usuarios.id, usuarioId), juradosDe(tenant_id)));
        if (!jurado) return { status: 404, erro: "Jurado não encontrado na equipe." } as const;
        if ((jurado.ativo === 0) === (acao === "RETIRAR")) return { status: 409, erro: acao === "RETIRAR" ? "Este jurado já está sem acesso." : "Este jurado já está com acesso." } as const;
        if (acao === "DEVOLVER" && !await corteNoParque(tx, tenant_id, usuarioId)) return { status: 409, erro: "Este acesso não foi tirado aqui no parque. Só o patrão devolve, pela internet, no cadastro da equipe." } as const;
        const evento = { usuario_id: usuarioId, audit_id: v7(), acao, motivo, registrado_em: new Date().toISOString() };
        await aplicarAcesso(tx, evento, { tenant_id, rodeio_id, actor_id, device_id });
        await tx.insert(local_event_store).values({ tenant_id, rodeio_id, cancha_id: null, actor_user_id: actor_id, device_id, client_mutation_id, event_type: "ACESSO_EQUIPE_ATUALIZADO", payload_json: JSON.stringify(evento), occurred_at: evento.registrado_em });
        await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id, request_hash: hash, result_json: JSON.stringify(evento), created_at: evento.registrado_em });
        return { status: 200, dados: evento } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
      // A sessão já não vale. Fechar a conexão faz o aparelho perguntar de novo e sair da tela agora, sem esperar a próxima consulta.
      if (acao === "RETIRAR") for (const socket of await api.salas.fetchSockets()) if (z.object({ sub: z.string() }).safeParse(socket.data.sessao).data?.sub === usuarioId) socket.disconnect(true);
      return reply.header("cache-control", "no-store").send(resultado.dados);
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      throw erro;
    }
  });
}
