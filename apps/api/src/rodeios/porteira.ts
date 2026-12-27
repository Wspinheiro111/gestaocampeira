import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { porteiraEventoSchema, porteiraSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { PorteiraEvento } from "@gestao-campeira/contracts";
import { audit_logs, local_event_store, modalidades, mutation_receipts, openDatabase, rodeios } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { ErroApuracao } from "../cancha/apurar.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { PAPEIS_CADASTRO, SITUACOES_CADASTRO, versaoSeguinte } from "./cadastro.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
type Entrada = Omit<PorteiraEvento, "porteira_fechada_em"> & { tenant_id: string; rodeio_id: string; actor_id: string; device_id: string; situacoes: readonly string[] };

/** Fechar a porteira encerra inscrições e recompras da modalidade; não mexe em volta, fila ou resultado. */
export async function aplicarPorteira(tx: Transacao, { modalidade_id, audit_id, acao, motivo, registrado_em, ...escopo }: Entrada): Promise<PorteiraEvento> {
  const daModalidade = and(eq(modalidades.id, modalidade_id), eq(modalidades.tenant_id, escopo.tenant_id), eq(modalidades.rodeio_id, escopo.rodeio_id));
  const [linha] = await tx.select({ fechada: modalidades.porteira_fechada_em, versao: modalidades.updated_at, status: rodeios.status }).from(modalidades)
    .innerJoin(rodeios, eq(rodeios.id, modalidades.rodeio_id)).where(daModalidade);
  if (!linha) throw new ErroApuracao("Modalidade não encontrada neste rodeio.");
  if (!escopo.situacoes.includes(linha.status)) throw new ErroApuracao(linha.status === "EM_ANDAMENTO" ? "O rodeio já começou: controle a porteira pelo Hub da cancha." : "A porteira só muda com o rodeio em andamento neste Hub.");
  if ((linha.fechada !== null) === (acao === "FECHAR")) throw new ErroApuracao(acao === "FECHAR" ? "A porteira desta modalidade já está fechada." : "A porteira desta modalidade já está aberta.");
  const porteira_fechada_em = acao === "FECHAR" ? registrado_em : null;
  await tx.update(modalidades).set({ porteira_fechada_em, updated_at: versaoSeguinte(linha.versao, registrado_em) }).where(daModalidade);
  await tx.insert(audit_logs).values({
    id: audit_id, tenant_id: escopo.tenant_id, rodeio_id: escopo.rodeio_id, entidade_alvo: "modalidades", registro_id: modalidade_id, acao: acao === "FECHAR" ? "FECHAR_PORTEIRA" : "REABRIR_PORTEIRA",
    usuario_id: escopo.actor_id, pin_verificado: 0, valor_anterior_json: JSON.stringify({ porteira_fechada_em: linha.fechada }), valor_novo_json: JSON.stringify({ porteira_fechada_em }),
    motivo, device_id: escopo.device_id, created_at: registrado_em,
  });
  return { modalidade_id, audit_id, acao, motivo, porteira_fechada_em, registrado_em };
}

export function registrarPorteira(api: FastifyInstance, banco: Banco, servico: "NUVEM" | "HUB"): void {
  api.post("/api/v1/modalidades/:id/porteira", async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params);
    const corpo = porteiraSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Informe a ação da porteira e um motivo com pelo menos 10 caracteres." });
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [modalidade] = await banco.select({ tenant_id: modalidades.tenant_id, rodeio_id: modalidades.rodeio_id }).from(modalidades).where(eq(modalidades.id, params.data.id));
    if (!modalidade) return reply.code(404).send({ erro: "Modalidade não encontrada." });
    const { tenant_id, rodeio_id } = modalidade;
    const sessao = await exigirSessao(banco, request, PAPEIS_CADASTRO, rodeio_id);
    const { client_mutation_id, device_id, acao, motivo } = corpo.data;
    const hash = createHash("sha256").update(JSON.stringify(["porteira", params.data.id, sessao.actorId, corpo.data])).digest("hex");
    try {
      const dados = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== tenant_id || recibo.request_hash !== hash) throw new ErroApuracao("Identificador da solicitação já utilizado.");
          return porteiraEventoSchema.parse(JSON.parse(recibo.result_json));
        }
        const agora = new Date().toISOString();
        const evento = await aplicarPorteira(tx, { modalidade_id: params.data.id, audit_id: v7(), acao, motivo, registrado_em: agora, tenant_id, rodeio_id, actor_id: sessao.actorId, device_id,
          situacoes: servico === "HUB" ? ["EM_ANDAMENTO"] : SITUACOES_CADASTRO });
        if (servico === "HUB") {
          await tx.insert(local_event_store).values({ tenant_id, rodeio_id, cancha_id: null, actor_user_id: sessao.actorId, device_id, client_mutation_id, event_type: "PORTEIRA_MODALIDADE_ATUALIZADA", payload_json: JSON.stringify(evento), occurred_at: agora });
        }
        await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id, request_hash: hash, result_json: JSON.stringify(evento), created_at: agora });
        return evento;
      }));
      return reply.header("cache-control", "no-store").send(dados);
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      throw erro;
    }
  });
}
