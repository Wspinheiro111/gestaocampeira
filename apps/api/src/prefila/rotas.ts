import { createHash, randomInt } from "node:crypto";
import { and, eq, gt, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { calculateAgeOnDate, codigoCurtoSchema, membroInscricaoSchema, membrosParaRodeioSchema, preFilaSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { categorias, entidades_tradicionalistas, modalidades, mutation_receipts, pre_inscricoes_fila, rodeios, tenants } from "@gestao-campeira/db";
import type { openDatabase } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const alfabeto = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const resultadoSchema = z.strictObject({ codigo_curto: codigoCurtoSchema, expira_em: z.iso.datetime() });

export function jsonCanonico(valor: unknown): string {
  if (Array.isArray(valor)) return `[${valor.map(jsonCanonico).join(",")}]`;
  if (valor !== null && typeof valor === "object") {
    const entradas = Object.entries(valor).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b));
    return `{${entradas.map(([chave, item]) => `${JSON.stringify(chave)}:${jsonCanonico(item)}`).join(",")}}`;
  }
  return JSON.stringify(valor);
}

function novoCodigo(): string {
  return Array.from({ length: 4 }, () => alfabeto.charAt(randomInt(alfabeto.length))).join("");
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
    const resultado = await banco.transaction(async (tx) => {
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
        return { status: 201, dados: resultadoSchema.parse(JSON.parse(recibo.result_json)) } as const;
      }
      if (rodeio.status !== "INSCRICOES_ABERTAS") {
        return { status: 409, erro: "A pré-fila online deste rodeio está fechada." } as const;
      }
      const [modalidade] = await tx.select().from(modalidades).where(and(eq(modalidades.id, modalidade_id),
        eq(modalidades.rodeio_id, rodeio.id), eq(modalidades.tenant_id, rodeio.tenantId)));
      if (!modalidade) return { status: 404, erro: "Modalidade não encontrada." } as const;
      if (modalidade.porteira_fechada_em) return { status: 409, erro: "A porteira desta modalidade está fechada." } as const;

      const [categoria] = await tx.select().from(categorias).where(and(eq(categorias.modalidade_id, modalidade.id),
        categoria_id ? eq(categorias.id, categoria_id) : undefined)).limit(1);
      if (categoria_id && !categoria) return { status: 422, erro: "A categoria não pertence a esta modalidade." } as const;
      if (!categoria_id && categoria) return { status: 422, erro: "Selecione uma categoria da modalidade." } as const;

      const equipe = membrosParaRodeioSchema({
        dataInicio: rodeio.inicio, tamanhoEquipe: modalidade.tamanho_equipe, exigeIdade: true,
        exigeResponsavel: categoria?.exige_responsavel_menor === 1, permiteTurboSimplificado: false,
      }).safeParse(membros);
      if (!equipe.success) return { status: 422, erro: "Confira a equipe, a idade e o consentimento do responsável." } as const;

      for (const membro of equipe.data) {
        if (categoria?.genero && membro.genero !== categoria.genero) return { status: 422, erro: "Integrante fora da categoria selecionada." } as const;
        if (categoria && membro.data_nascimento) {
          const idade = calculateAgeOnDate(membro.data_nascimento, rodeio.inicio);
          if ((categoria.idade_min !== null && idade < categoria.idade_min) || (categoria.idade_max !== null && idade > categoria.idade_max)) {
            return { status: 422, erro: "Integrante fora da faixa etária da categoria." } as const;
          }
        }
      }
      const entidades = [...new Set(equipe.data.flatMap(({ entidade_padrao_id }) => entidade_padrao_id ? [entidade_padrao_id] : []))];
      if (entidades.length) {
        const encontradas = await tx.select({ id: entidades_tradicionalistas.id }).from(entidades_tradicionalistas)
          .where(inArray(entidades_tradicionalistas.id, entidades));
        if (encontradas.length !== entidades.length) return { status: 422, erro: "Entidade tradicionalista inválida." } as const;
      }

      const agora = new Date();
      const expira_em = new Date(agora.getTime() + 12 * 3_600_000).toISOString();
      for (let tentativa = 0; tentativa < 12; tentativa++) {
        const codigo_curto = novoCodigo();
        const [existente] = await tx.select({ id: pre_inscricoes_fila.id }).from(pre_inscricoes_fila)
          .where(and(eq(pre_inscricoes_fila.tenant_id, rodeio.tenantId), eq(pre_inscricoes_fila.rodeio_id, rodeio.id), eq(pre_inscricoes_fila.codigo_curto, codigo_curto)));
        if (existente) continue;
        const dados = { codigo_curto, expira_em };
        await tx.insert(pre_inscricoes_fila).values({
          id: v7(), tenant_id: rodeio.tenantId, rodeio_id: rodeio.id, modalidade_id, categoria_id,
          codigo_curto, payload_membros_json: JSON.stringify(equipe.data), expira_em, created_at: agora.toISOString(),
        });
        await tx.insert(mutation_receipts).values({
          client_mutation_id, tenant_id: rodeio.tenantId, request_hash: hash,
          result_json: JSON.stringify(dados), created_at: agora.toISOString(),
        });
        return { status: 201, dados } as const;
      }
      return { status: 503, erro: "Não foi possível reservar um código. Tente novamente." } as const;
    });
    if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
    return reply.code(resultado.status).header("cache-control", "no-store").send(resultado.dados);
  });
}
