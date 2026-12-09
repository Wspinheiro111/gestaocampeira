import { timingSafeEqual } from "node:crypto";
import { and, eq, inArray, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { membroInscricaoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import {
  canchas, categorias, competidores, entidades_tradicionalistas, inscricao_membros, inscricoes,
  modalidades, openDatabase, patrocinadores_midia, preflight_checklists, pre_inscricoes_fila,
  rodeios, tenants, transacoes_financeiras, usuarios,
} from "@gestao-campeira/db";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];

function conferirToken(autorizacao: string | undefined, segredo: string): boolean {
  const valor = autorizacao?.startsWith("Bearer ") ? autorizacao.slice(7) : "";
  const enviado = Buffer.from(valor, "utf8");
  const esperado = Buffer.from(segredo, "utf8");
  return enviado.length === esperado.length && timingSafeEqual(enviado, esperado);
}

export function registrarSnapshot(api: FastifyInstance, banco: Banco, token: string | undefined): void {
  api.get("/api/v1/sync/snapshot/:rodeioId", {
    config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    if (!token) return reply.code(503).send({ erro: "Sincronização do Hub não configurada." });
    if (!conferirToken(request.headers.authorization, token)) return reply.code(401).send({ erro: "Credencial de sincronização inválida." });
    const params = z.object({ rodeioId: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    const resultado = await banco.transaction(async (tx) => {
      const [rodeio] = await tx.select().from(rodeios).where(eq(rodeios.id, params.data.rodeioId));
      if (!rodeio) return null;
      const [tenant] = await tx.select().from(tenants).where(and(eq(tenants.id, rodeio.tenant_id), eq(tenants.ativo, 1)));
      if (!tenant) return null;
      const [preVoo] = await tx.select().from(preflight_checklists).where(and(
        eq(preflight_checklists.rodeio_id, rodeio.id), eq(preflight_checklists.tenant_id, tenant.id),
      ));
      const inscricoesDoRodeio = await tx.select().from(inscricoes).where(and(eq(inscricoes.rodeio_id, rodeio.id), eq(inscricoes.tenant_id, tenant.id)));
      const idsInscricoes = inscricoesDoRodeio.map(({ id }) => id);
      const membros = idsInscricoes.length
        ? await tx.select().from(inscricao_membros).where(inArray(inscricao_membros.inscricao_id, idsInscricoes))
        : [];
      const idsCompetidores = [...new Set(membros.map(({ competidor_id }) => competidor_id))];
      const prefila = await tx.select().from(pre_inscricoes_fila).where(and(eq(pre_inscricoes_fila.rodeio_id, rodeio.id), eq(pre_inscricoes_fila.tenant_id, tenant.id)));
      const cpfs = [...new Set(prefila.flatMap((item) => z.array(membroInscricaoSchema).parse(JSON.parse(item.payload_membros_json)).map((membro) => membro.cpf)))];
      const pessoas = idsCompetidores.length || cpfs.length
        ? await tx.select().from(competidores).where(or(idsCompetidores.length ? inArray(competidores.id, idsCompetidores) : undefined,
          cpfs.length ? inArray(competidores.cpf, cpfs) : undefined))
        : [];
      const modalidadesDoRodeio = await tx.select().from(modalidades).where(and(eq(modalidades.rodeio_id, rodeio.id), eq(modalidades.tenant_id, tenant.id)));
      const idsModalidades = modalidadesDoRodeio.map(({ id }) => id);
      return {
        versao: 1, gerado_em: new Date().toISOString(), tenant, rodeio,
        usuarios: await tx.select().from(usuarios).where(eq(usuarios.tenant_id, tenant.id)),
        entidades: await tx.select().from(entidades_tradicionalistas),
        competidores: pessoas,
        preflight: preVoo ?? null,
        canchas: await tx.select().from(canchas).where(and(eq(canchas.rodeio_id, rodeio.id), eq(canchas.tenant_id, tenant.id))),
        modalidades: modalidadesDoRodeio,
        categorias: idsModalidades.length ? await tx.select().from(categorias).where(inArray(categorias.modalidade_id, idsModalidades)) : [],
        prefila,
        inscricoes: inscricoesDoRodeio,
        membros,
        pagamentos: await tx.select().from(transacoes_financeiras).where(and(eq(transacoes_financeiras.rodeio_id, rodeio.id), eq(transacoes_financeiras.tenant_id, tenant.id))),
        patrocinadores: await tx.select().from(patrocinadores_midia).where(and(eq(patrocinadores_midia.rodeio_id, rodeio.id), eq(patrocinadores_midia.tenant_id, tenant.id))),
      };
    });
    if (!resultado) return reply.code(404).send({ erro: "Rodeio não encontrado." });
    if (resultado.rodeio.status !== "INSCRICOES_ABERTAS") return reply.code(409).send({ erro: "O snapshot exige inscrições abertas antes da operação." });
    const preVoo = resultado.preflight;
    if (!preVoo || preVoo.aprovado !== 1 || resultado.rodeio.preflight_aprovado_em === null
      || preVoo.check_banco_wal_ok !== 1 || preVoo.check_https_lan_ok !== 1 || preVoo.check_impressora_ok !== 1
      || preVoo.check_tablet_jurado_ok !== 1 || preVoo.check_ensaio_5_armadas_ok !== 1 || preVoo.check_contingencia_pdf_ok !== 1) {
      return reply.code(409).send({ erro: "Aprove o pré-voo antes de transferir o rodeio." });
    }
    if (resultado.inscricoes.some(({ codigo_formacao }) => codigo_formacao.startsWith("SEC-"))
      || resultado.pagamentos.some(({ origem, sessao_caixa_id }) => origem === "SECRETARIA" || sessao_caixa_id !== null)) {
      return reply.code(409).send({ erro: "O rodeio já possui operações presenciais e exige recuperação do Hub existente." });
    }
    reply.header("cache-control", "no-store");
    return resultado;
  });
}
