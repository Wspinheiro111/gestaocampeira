import { createHash } from "node:crypto";
import { and, eq, gt } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { codigoCurtoSchema, membroInscricaoSchema, preFilaRespostaSchema, preFilaSchema, TERMO_INSCRICAO, uuidV7Schema } from "@gestao-campeira/contracts";
import { mutation_receipts, pre_inscricoes_fila, rodeios, tenants } from "@gestao-campeira/db";
import type { openDatabase } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { exigirPrazoDeInscricao } from "../inscricoes/balcao.js";
import { conferirEquipe, ErroInscricao, exigirModalidadeAberta } from "../inscricoes/equipe.js";
import { registrarAceiteDoResponsavel } from "../inscricoes/portal.js";
import { reservarCodigo } from "./codigo.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];

export function jsonCanonico(valor: unknown): string {
  if (Array.isArray(valor)) return `[${valor.map(jsonCanonico).join(",")}]`;
  if (valor !== null && typeof valor === "object") {
    const entradas = Object.entries(valor).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b));
    return `{${entradas.map(([chave, item]) => `${JSON.stringify(chave)}:${jsonCanonico(item)}`).join(",")}}`;
  }
  return JSON.stringify(valor);
}

export function registrarConsultaPreFila(api: FastifyInstance, banco: Banco): void {
  api.get("/api/v1/rodeios/:id/pre-fila/:codigoCurto", {
    config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    const params = z.object({ id: uuidV7Schema, codigoCurto: codigoCurtoSchema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Confira o rodeio e o código da pré-fila." });
    const { id, codigoCurto } = params.data;
    const sessao = await exigirSessao(banco, request, ["SECRETARIA"], id);
    const [registro] = await banco.select({
      id: pre_inscricoes_fila.id, modalidade_id: pre_inscricoes_fila.modalidade_id,
      categoria_id: pre_inscricoes_fila.categoria_id, expira_em: pre_inscricoes_fila.expira_em,
      payload: pre_inscricoes_fila.payload_membros_json,
    }).from(pre_inscricoes_fila).where(and(eq(pre_inscricoes_fila.tenant_id, sessao.tenantId),
      eq(pre_inscricoes_fila.rodeio_id, id), eq(pre_inscricoes_fila.codigo_curto, codigoCurto),
      eq(pre_inscricoes_fila.status, "AGUARDANDO_BALCAO"), gt(pre_inscricoes_fila.expira_em, new Date().toISOString())));
    if (!registro) return reply.code(404).send({ erro: "Código de pré-fila indisponível." });
    const { payload, ...dados } = registro;
    reply.header("cache-control", "no-store");
    return { ...dados, membros: z.array(membroInscricaoSchema).parse(JSON.parse(payload)) };
  });
}

export function registrarPreFilaPublica(api: FastifyInstance, banco: Banco): void {
  api.post("/api/v1/publico/rodeios/:slug/pre-fila", {
    config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    const params = z.object({ slug: z.string().trim().min(1).max(120) }).safeParse(request.params);
    const entrada = preFilaSchema.safeParse(request.body);
    if (!params.success || !entrada.success) return reply.code(422).send({ erro: "Confira os dados da pré-fila." });

    const { client_mutation_id, modalidade_id, categoria_id, membros } = entrada.data;
    const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
      const [rodeio] = await tx.select({ id: rodeios.id, tenantId: rodeios.tenant_id, inicio: rodeios.data_inicio, status: rodeios.status })
        .from(rodeios).innerJoin(tenants, eq(tenants.id, rodeios.tenant_id))
        .where(and(eq(rodeios.slug, params.data.slug), eq(tenants.ativo, 1)));
      if (!rodeio || rodeio.status === "RASCUNHO") return { status: 404, erro: "Rodeio não encontrado." } as const;

      const hash = createHash("sha256").update(jsonCanonico(["pre-fila", rodeio.id, entrada.data])).digest("hex");
      const hashAnterior = createHash("sha256").update(JSON.stringify(["pre-fila", rodeio.id, entrada.data])).digest("hex");
      const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
      if (recibo) {
        if (recibo.tenant_id !== rodeio.tenantId || (recibo.request_hash !== hash && recibo.request_hash !== hashAnterior)) {
          return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
        }
        return { status: 201, dados: preFilaRespostaSchema.parse(JSON.parse(recibo.result_json)) } as const;
      }
      // Com o rodeio em andamento o código ainda serve para as provas que recebem inscrição no balcão.
      if (rodeio.status !== "INSCRICOES_ABERTAS" && rodeio.status !== "EM_ANDAMENTO") throw new ErroInscricao(409, "A pré-fila online deste rodeio está fechada.");
      if (entrada.data.termo_aceite_versao !== TERMO_INSCRICAO.versao) throw new ErroInscricao(409, "O termo de inscrição foi atualizado. Leia e aceite a versão atual.");
      const { modalidade, categoria } = await exigirModalidadeAberta(tx, { tenant_id: rodeio.tenantId, rodeio_id: rodeio.id, modalidade_id, categoria_id: categoria_id ?? null });
      await exigirPrazoDeInscricao(tx, modalidade);
      const agora = new Date();
      const equipe = registrarAceiteDoResponsavel(await conferirEquipe(tx, { membros, modalidade, categoria, dataInicio: rodeio.inicio, permiteTurboSimplificado: false }), agora.toISOString());
      const dados = await reservarCodigo(tx, { tenant_id: rodeio.tenantId, rodeio_id: rodeio.id, modalidade_id, categoria_id: categoria_id ?? null, membros: equipe, termo_aceite_versao: entrada.data.termo_aceite_versao, termo_aceite_ip: request.ip }, agora);
      await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id: rodeio.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: agora.toISOString() });
      return { status: 201, dados } as const;
    })).catch((erro: unknown) => {
      if (erro instanceof ErroInscricao) return { status: erro.status, erro: erro.message } as const;
      if (erro instanceof BancoOcupado) return { status: 503, erro: "Banco ocupado; tente novamente." } as const;
      throw erro;
    });
    if ("erro" in resultado) return (resultado.status === 503 ? reply.header("retry-after", "1") : reply).code(resultado.status).send({ erro: resultado.erro });
    return reply.code(resultado.status).header("cache-control", "no-store").send(resultado.dados);
  });
}
