import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { membroInscricaoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import {
  audit_logs, canchas, categorias, competidores, creditos_competidores, entidades_tradicionalistas, homologacao_pin, hub_authorities, hub_sync_receipts, inscricao_membros, inscricoes, lacadores_entidade, mutation_receipts,
  modalidades, openDatabase, patrocinadores_midia, preflight_checklists, pre_inscricoes_fila,
  rodeios, tenants, transacoes_financeiras, usuarios,
} from "@gestao-campeira/db";
import { repetirTransacao } from "../db/transacao.js";
import { impedimentoDaCarga } from "../inscricoes/elegibilidade.js";
import { autoridadeDoRodeio, guardarCarga } from "./carga.js";
import type { SnapshotRodeio } from "./contrato.js";
import { assumiuPorTroca, avisoDeTroca, trocaDe } from "./troca-registro.js";
import { mesmoComputador } from "./credenciais.js";
import type { CredenciaisHub } from "./credenciais.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
const ASSUMIU_COM_HISTORICO = "Este computador assumiu o rodeio no lugar de outro. Use a recuperação, que traz também tudo o que já aconteceu.";

export function conferirToken(autorizacao: string | undefined, segredo: string): boolean {
  const valor = autorizacao?.startsWith("Bearer ") ? autorizacao.slice(7) : "";
  const enviado = Buffer.from(valor, "utf8");
  const esperado = Buffer.from(segredo, "utf8");
  return enviado.length === esperado.length && timingSafeEqual(enviado, esperado);
}

/** Último número de evento que a nuvem já recebeu deste Hub, somando todos os rodeios dele. */
export async function ultimaSequencia(tx: Transacao, tenantId: string, deviceId: string): Promise<number> {
  const [ultimo] = await tx.select({ seq: sql<number>`coalesce(max(${hub_sync_receipts.hub_seq}), 0)` }).from(hub_sync_receipts)
    .innerJoin(hub_authorities, and(eq(hub_authorities.rodeio_id, hub_sync_receipts.rodeio_id), eq(hub_authorities.tenant_id, hub_sync_receipts.tenant_id)))
    .where(and(eq(hub_authorities.tenant_id, tenantId), eq(hub_authorities.device_id, deviceId)));
  return Number(ultimo?.seq ?? 0);
}

/** Tudo o que o Hub precisa para operar o rodeio sem internet. */
export async function montarSnapshot(tx: Transacao, tenantId: string, rodeioId: string): Promise<SnapshotRodeio | null> {
  const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, rodeioId), eq(rodeios.tenant_id, tenantId)));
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
  const prefila = await tx.select().from(pre_inscricoes_fila).where(and(eq(pre_inscricoes_fila.rodeio_id, rodeio.id), eq(pre_inscricoes_fila.tenant_id, tenant.id)));
  const cpfs = [...new Set(prefila.flatMap((item) => z.array(membroInscricaoSchema).parse(JSON.parse(item.payload_membros_json)).map((membro) => membro.cpf)))];
  // Quem já se inscreveu em algum rodeio desta entidade vai junto: no balcão, a secretaria completa o cadastro pelo CPF ou nome sem depender da internet.
  const daEntidade = tx.select({ id: inscricao_membros.competidor_id }).from(inscricao_membros).innerJoin(inscricoes, eq(inscricoes.id, inscricao_membros.inscricao_id)).where(eq(inscricoes.tenant_id, tenant.id));
  const pessoas = await tx.select().from(competidores).where(or(inArray(competidores.id, daEntidade), cpfs.length ? inArray(competidores.cpf, cpfs) : undefined));
  const modalidadesDoRodeio = await tx.select().from(modalidades).where(and(eq(modalidades.rodeio_id, rodeio.id), eq(modalidades.tenant_id, tenant.id)));
  const idsModalidades = modalidadesDoRodeio.map(({ id }) => id);
  const auditorias = await tx.select().from(audit_logs).where(and(eq(audit_logs.rodeio_id, rodeio.id), eq(audit_logs.tenant_id, tenant.id)));
  const autorizacoes = await tx.select().from(homologacao_pin).where(and(eq(homologacao_pin.rodeio_id, rodeio.id), eq(homologacao_pin.tenant_id, tenant.id), eq(homologacao_pin.acao, "OVERRIDE_PREFLIGHT")));
  const creditos = await tx.select().from(creditos_competidores).where(and(eq(creditos_competidores.tenant_id, tenant.id), eq(creditos_competidores.reservado_rodeio_id, rodeio.id), eq(creditos_competidores.utilizado, 0)));
  const idsOrigens = [...new Set(creditos.map(({ rodeio_origem_id }) => rodeio_origem_id))];
  return {
    versao: 1, gerado_em: new Date().toISOString(), tenant, rodeio,
    // No parque só se entra com o PIN. A senha de cada um fica na nuvem, e o PIN de quem está sem acesso também.
    usuarios: (await tx.select().from(usuarios).where(eq(usuarios.tenant_id, tenant.id))).map((pessoa) => ({ ...pessoa, password_hash: null, pin_cancha_hash: pessoa.ativo === 1 ? pessoa.pin_cancha_hash : null })),
    entidades: await tx.select().from(entidades_tradicionalistas),
    competidores: pessoas,
    preflight: preVoo ?? null,
    auditorias,
    autorizacoes,
    canchas: await tx.select().from(canchas).where(and(eq(canchas.rodeio_id, rodeio.id), eq(canchas.tenant_id, tenant.id))),
    modalidades: modalidadesDoRodeio,
    categorias: idsModalidades.length ? await tx.select().from(categorias).where(inArray(categorias.modalidade_id, idsModalidades)) : [],
    prefila,
    inscricoes: inscricoesDoRodeio,
    membros,
    pagamentos: await tx.select().from(transacoes_financeiras).where(and(eq(transacoes_financeiras.rodeio_id, rodeio.id), eq(transacoes_financeiras.tenant_id, tenant.id))),
    creditos,
    // Só a ficha dos rodeios de onde os créditos vieram; nada deles volta a operar neste Hub.
    origens_creditos: idsOrigens.length ? await tx.select().from(rodeios).where(and(eq(rodeios.tenant_id, tenant.id), inArray(rodeios.id, idsOrigens))) : [],
    patrocinadores: await tx.select().from(patrocinadores_midia).where(and(eq(patrocinadores_midia.rodeio_id, rodeio.id), eq(patrocinadores_midia.tenant_id, tenant.id))),
    lacadores: await tx.select().from(lacadores_entidade).where(eq(lacadores_entidade.tenant_id, tenant.id)),
  };
}

export function registrarSnapshot(api: FastifyInstance, banco: Banco, credenciais: CredenciaisHub): void {
  api.post("/api/v1/sync/claim/:rodeioId", {
    config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    if (!credenciais.configurada) return reply.code(503).send({ erro: "Sincronização do Hub não configurada." });
    const credencial = await credenciais.porToken(request);
    if (!credencial) return reply.code(401).send({ erro: "Credencial de sincronização inválida." });
    const params = z.object({ rodeioId: uuidV7Schema }).safeParse(request.params);
    const corpo = z.strictObject({ client_mutation_id: uuidV7Schema, device_id: uuidV7Schema, ultima_seq: z.number().int().nonnegative().safe() }).safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira os dados do Hub." });
    const { rodeioId } = params.data;
    const { client_mutation_id, device_id, ultima_seq } = corpo.data;
    mesmoComputador(credencial, device_id);
    const hash = createHash("sha256").update(JSON.stringify(["claim-hub", rodeioId, device_id])).digest("hex");
    const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
      const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
      if (recibo) {
        if (recibo.tenant_id !== credencial.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
        return { status: 200, dados: z.object({ rodeio_id: uuidV7Schema, device_id: uuidV7Schema }).parse(JSON.parse(recibo.result_json)) } as const;
      }
      const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, rodeioId), eq(rodeios.tenant_id, credencial.tenantId)));
      if (!rodeio) return { status: 404, erro: "Rodeio não encontrado." } as const;
      if (rodeio.status !== "EM_ANDAMENTO") return { status: 409, erro: "Inicie a operação antes de reservar a autoridade do Hub." } as const;
      const troca = await trocaDe(tx, credencial.tenantId, device_id);
      if (troca) return { status: 409, ...avisoDeTroca(troca) } as const;
      if (await assumiuPorTroca(tx, credencial.tenantId, rodeioId, device_id)) return { status: 409, erro: ASSUMIU_COM_HISTORICO } as const;
      const [autoridade] = await tx.select().from(hub_authorities).where(eq(hub_authorities.rodeio_id, rodeioId));
      if (autoridade && autoridade.device_id !== device_id) return { status: 409, erro: "Outro Hub já possui autoridade para este rodeio." } as const;
      // Banco trocado com a mesma identidade recomeça a contagem, e a nuvem recusaria todos os eventos no meio do rodeio. Melhor descobrir agora.
      const recebida = await ultimaSequencia(tx, credencial.tenantId, device_id);
      if (ultima_seq !== recebida) return { status: 409, erro: `O banco deste Hub vai até o registro ${ultima_seq} e a nuvem recebeu dele até o ${recebida}. ${autoridade ? "Restaure o banco original deste Hub." : "Tente de novo; se continuar, restaure o banco original ou configure uma identidade nova (HUB_DEVICE_ID)."}` } as const;
      const agora = new Date().toISOString();
      if (!autoridade) {
        const impedimento = await impedimentoDaCarga(tx, rodeio);
        if (impedimento) return { status: 409, erro: impedimento } as const;
        await tx.insert(hub_authorities).values({ rodeio_id: rodeioId, tenant_id: credencial.tenantId, device_id, claimed_at: agora });
        // Dois Hubs da mesma entidade não podem gastar o mesmo crédito sem internet: os que estão livres agora ficam com este rodeio até ele terminar.
        await tx.update(creditos_competidores).set({ reservado_rodeio_id: rodeioId }).where(and(eq(creditos_competidores.tenant_id, credencial.tenantId), eq(creditos_competidores.utilizado, 0), isNull(creditos_competidores.reservado_rodeio_id)));
      }
      const dados = { rodeio_id: rodeioId, device_id };
      await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id: credencial.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: agora });
      return { status: 200, dados } as const;
    }));
    if ("erro" in resultado) { const { status, ...recusa } = resultado; return reply.code(status).send(recusa); }
    return reply.header("cache-control", "no-store").send(resultado.dados);
  });

  api.get("/api/v1/sync/snapshot/:rodeioId", {
    config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
  }, async (request, reply) => {
    if (!credenciais.configurada) return reply.code(503).send({ erro: "Sincronização do Hub não configurada." });
    const credencial = await credenciais.porToken(request);
    if (!credencial) return reply.code(401).send({ erro: "Credencial de sincronização inválida." });
    const params = z.object({ rodeioId: uuidV7Schema }).safeParse(request.params);
    if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
    const resultado = await banco.transaction((tx) => montarSnapshot(tx, credencial.tenantId, params.data.rodeioId));
    if (!resultado) return reply.code(404).send({ erro: "Rodeio não encontrado." });
    if (!["INSCRICOES_ABERTAS", "EM_ANDAMENTO"].includes(resultado.rodeio.status)) return reply.code(409).send({ erro: "O rodeio não está disponível para transferência." });
    const preVoo = resultado.preflight;
    const preVooAprovado = preVoo?.aprovado === 1 && resultado.rodeio.preflight_aprovado_em !== null
      && preVoo.check_banco_wal_ok === 1 && preVoo.check_https_lan_ok === 1 && preVoo.check_impressora_ok === 1
      && preVoo.check_tablet_jurado_ok === 1 && preVoo.check_ensaio_5_armadas_ok === 1 && preVoo.check_contingencia_pdf_ok === 1;
    const excecaoAuditada = resultado.rodeio.status === "EM_ANDAMENTO" && resultado.autorizacoes.some((autorizacao) =>
      resultado.auditorias.some((audit) => audit.id === autorizacao.audit_log_id && audit.acao === "OVERRIDE_PREFLIGHT"
        && audit.pin_verificado === 1 && audit.usuario_id === autorizacao.usuario_id && audit.registro_id === resultado.rodeio.id));
    if (!preVooAprovado && !excecaoAuditada) {
      return reply.code(409).send({ erro: "Aprove o pré-voo antes de transferir o rodeio." });
    }
    if (resultado.inscricoes.some(({ codigo_formacao }) => codigo_formacao.startsWith("SEC-"))
      || resultado.pagamentos.some(({ origem, sessao_caixa_id }) => origem === "SECRETARIA" || sessao_caixa_id !== null)) {
      return reply.code(409).send({ erro: "O rodeio já possui operações presenciais e exige recuperação do Hub existente." });
    }
    if (resultado.rodeio.status === "EM_ANDAMENTO") {
      const deviceId = uuidV7Schema.safeParse(request.headers["x-hub-device-id"]);
      if (!deviceId.success) return reply.code(401).send({ erro: "Informe a identidade do Hub autorizado." });
      const recusa = await banco.transaction(async (tx) => {
        const autoridade = await autoridadeDoRodeio(tx, credencial.tenantId, resultado.rodeio.id);
        if (autoridade?.device_id !== deviceId.data) return { status: 403, erro: "Hub sem autoridade para este rodeio." } as const;
        if (await assumiuPorTroca(tx, credencial.tenantId, resultado.rodeio.id, deviceId.data)) return { status: 409, erro: ASSUMIU_COM_HISTORICO } as const;
        await guardarCarga(tx, deviceId.data, resultado);
        return null;
      });
      if (recusa) return reply.code(recusa.status).send({ erro: recusa.erro });
    }
    reply.header("cache-control", "no-store");
    return resultado;
  });
}
