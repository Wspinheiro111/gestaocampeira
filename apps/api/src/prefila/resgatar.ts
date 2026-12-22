import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { calculateAgeOnDate, codigoCurtoSchema, membroInscricaoSchema, membrosParaRodeioSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { insertIntoLiveQueue } from "@gestao-campeira/engines";
import { imprimirInscricao } from "@gestao-campeira/thermal";
import type { PerfilBobina } from "@gestao-campeira/thermal";
import {
  categorias, competidores, inscricao_membros, inscricoes, local_event_store, modalidades, mutation_receipts,
  openDatabase, ordem_chamada, pre_inscricoes_fila, rodeios, sessoes_caixa, tenants, transacoes_financeiras, voltas_baterias,
} from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
const bodySchema = z.strictObject({
  client_mutation_id: uuidV7Schema,
  codigo_curto: codigoCurtoSchema,
  sessao_caixa_id: uuidV7Schema,
  device_id: z.string().trim().min(1).max(200),
  metodo: z.enum(["DINHEIRO", "PIX", "CARTAO_CREDITO", "CARTAO_DEBITO"]),
});
const resultadoSchema = z.strictObject({ inscricao_id: uuidV7Schema, codigo_formacao: z.string(), posicao: z.number().int().positive().nullable(), comprovante_base64: z.string().optional() });
class SemPosicao extends Error {}

export function registrarResgate(api: FastifyInstance, banco: Banco, portalUrl: string | undefined, perfil: PerfilBobina): void {
  api.post("/api/v1/rodeios/:id/inscricoes/turbo", async (request, reply) => {
    const params = z.object({ id: uuidV7Schema }).safeParse(request.params);
    const body = bodySchema.safeParse(request.body);
    if (!params.success || !body.success) return reply.code(422).send({ erro: "Confira os dados da inscrição." });
    const entrada = body.data;
    const rodeioId = params.data.id;
    const sessao = await exigirSessao(banco, request, ["SECRETARIA"], rodeioId);
    const hash = createHash("sha256").update(JSON.stringify(["resgate-prefila", rodeioId, sessao.actorId, entrada])).digest("hex");
    const resultado = await banco.transaction(async (tx) => {
      const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, entrada.client_mutation_id));
      if (recibo) {
        if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
        return { status: 201, dados: resultadoSchema.parse(JSON.parse(recibo.result_json)) } as const;
      }
      if (!portalUrl) return { status: 503, erro: "Configure o endereço público do portal para gerar o comprovante." } as const;
      const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, rodeioId), eq(rodeios.tenant_id, sessao.tenantId)));
      if (!rodeio || rodeio.status !== "EM_ANDAMENTO") return { status: 409, erro: "O rodeio precisa estar em andamento." } as const;
      const [caixa] = await tx.select().from(sessoes_caixa).where(and(eq(sessoes_caixa.id, entrada.sessao_caixa_id),
        eq(sessoes_caixa.tenant_id, sessao.tenantId), eq(sessoes_caixa.rodeio_id, rodeioId),
        eq(sessoes_caixa.operador_id, sessao.actorId), isNull(sessoes_caixa.fechado_em)));
      if (!caixa) return { status: 409, erro: "Abra um turno de caixa para registrar o pagamento." } as const;
      const [fila] = await tx.select().from(pre_inscricoes_fila).where(and(eq(pre_inscricoes_fila.tenant_id, sessao.tenantId),
        eq(pre_inscricoes_fila.rodeio_id, rodeioId), eq(pre_inscricoes_fila.codigo_curto, entrada.codigo_curto)));
      const agora = new Date().toISOString();
      if (!fila || fila.status !== "AGUARDANDO_BALCAO" || fila.expira_em <= agora) return { status: 404, erro: "Código de pré-fila indisponível." } as const;
      const [modalidade] = await tx.select().from(modalidades).where(and(eq(modalidades.id, fila.modalidade_id),
        eq(modalidades.tenant_id, sessao.tenantId), eq(modalidades.rodeio_id, rodeioId)));
      if (!modalidade || modalidade.porteira_fechada_em) return { status: 409, erro: "A modalidade está indisponível ou com porteira fechada." } as const;
      const [categoria] = fila.categoria_id
        ? await tx.select().from(categorias).where(and(eq(categorias.id, fila.categoria_id), eq(categorias.modalidade_id, modalidade.id)))
        : [];
      if (fila.categoria_id && !categoria) return { status: 409, erro: "Categoria da pré-fila indisponível." } as const;
      const dadosMembros = z.array(membroInscricaoSchema).parse(JSON.parse(fila.payload_membros_json));
      const membros = membrosParaRodeioSchema({
        dataInicio: rodeio.data_inicio, exigeIdade: true, exigeResponsavel: categoria?.exige_responsavel_menor === 1,
        tamanhoEquipe: modalidade.tamanho_equipe, permiteTurboSimplificado: false,
      }).safeParse(dadosMembros);
      if (!membros.success) return { status: 422, erro: "Confira os integrantes e o consentimento na pré-fila." } as const;

      for (const membro of membros.data) {
        if (categoria?.genero && membro.genero !== categoria.genero) return { status: 422, erro: "Integrante fora da categoria selecionada." } as const;
        if (categoria && membro.data_nascimento) {
          const idade = calculateAgeOnDate(membro.data_nascimento, rodeio.data_inicio);
          if ((categoria.idade_min !== null && idade < categoria.idade_min) || (categoria.idade_max !== null && idade > categoria.idade_max)) {
            return { status: 422, erro: "Integrante fora da faixa etária da categoria." } as const;
          }
        }
      }

      const novosCompetidores: Array<typeof competidores.$inferInsert> = [];
      const competidoresParaInscricao: { competidor_id: string; chave_cavalo_compartilhado: string | null; nome_cavalo_opcional: string | null; nome: string }[] = [];
      for (const membro of membros.data) {
        const [existente] = await tx.select().from(competidores).where(eq(competidores.cpf, membro.cpf));
        if (existente) {
          if (existente.data_nascimento !== membro.data_nascimento
            || (membro.consentimento && (existente.responsavel_legal_cpf !== membro.consentimento.responsavel_legal_cpf
              || existente.consentimento_lgpd_versao !== membro.consentimento.consentimento_lgpd_versao
              || !existente.consentimento_lgpd_em))) {
            return { status: 409, erro: "Cadastro do integrante exige conferência antes do resgate." } as const;
          }
          competidoresParaInscricao.push({ competidor_id: existente.id, nome: existente.nome, chave_cavalo_compartilhado: membro.chave_cavalo_compartilhado ?? null, nome_cavalo_opcional: membro.nome_cavalo_opcional ?? null });
        } else {
          const id = v7();
          novosCompetidores.push({
            id, cpf: membro.cpf, nome: membro.nome, data_nascimento: membro.data_nascimento, genero: membro.genero,
            entidade_padrao_id: membro.entidade_padrao_id, ...membro.consentimento, created_at: agora, updated_at: agora,
          });
          competidoresParaInscricao.push({ competidor_id: id, nome: membro.nome, chave_cavalo_compartilhado: membro.chave_cavalo_compartilhado ?? null, nome_cavalo_opcional: membro.nome_cavalo_opcional ?? null });
        }
      }
      const [volta] = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, modalidade.id),
        eq(voltas_baterias.tenant_id, sessao.tenantId), eq(voltas_baterias.status, "EM_ANDAMENTO")));
      if (volta && (volta.numero_volta !== 1 || modalidade.permite_inscricao_porteira_aberta !== 1)) {
        return { status: 409, erro: "A modalidade não permite inscrição nesta volta." } as const;
      }
      const existentes = await tx.select({ codigo: inscricoes.codigo_formacao }).from(inscricoes)
        .where(and(eq(inscricoes.tenant_id, sessao.tenantId), eq(inscricoes.rodeio_id, rodeioId)));
      const proximo = existentes.reduce((maior, item) => {
        const numero = /^SEC-(\d+)$/.exec(item.codigo);
        return numero ? Math.max(maior, Number(numero[1])) : maior;
      }, 0) + 1;
      if (!Number.isSafeInteger(proximo)) throw new Error("Sequência de inscrições esgotada.");
      const inscricaoId = v7();
      const codigo = `SEC-${String(proximo).padStart(4, "0")}`;
      const valor = categoria?.valor_override_centavos ?? modalidade.valor_balcao_centavos;
      if (!Number.isSafeInteger(valor) || valor < 0) throw new Error("Valor de inscrição inválido.");
      if (novosCompetidores.length) await tx.insert(competidores).values(novosCompetidores);
      await tx.insert(inscricoes).values({
        id: inscricaoId, client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, rodeio_id: rodeioId,
        modalidade_id: modalidade.id, categoria_id: fila.categoria_id, codigo_formacao: codigo, modo_turbo: 1,
        status_pagamento: "PAGO", valor_devido_centavos: valor, valor_pago_centavos: valor, created_at: agora, updated_at: agora,
      });
      for (const [indice, membro] of competidoresParaInscricao.entries()) {
        await tx.insert(inscricao_membros).values({ id: v7(), inscricao_id: inscricaoId, competidor_id: membro.competidor_id,
          ordem_na_equipe: indice + 1, chave_cavalo_compartilhado: membro.chave_cavalo_compartilhado, nome_cavalo_opcional: membro.nome_cavalo_opcional });
      }
      let posicao: number | null = null;
      if (volta) {
        const ordem = await tx.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, volta.id)).orderBy(asc(ordem_chamada.posicao));
        const listaIds = ordem.map((item) => item.inscricao_id);
        const integrantes = listaIds.length ? await tx.select().from(inscricao_membros).where(inArray(inscricao_membros.inscricao_id, listaIds)) : [];
        const filaAtual = ordem.map((item) => ({
          entrada: { id: item.inscricao_id, membros: integrantes.filter((m) => m.inscricao_id === item.inscricao_id).map(({ competidor_id, chave_cavalo_compartilhado }) => ({ competidor_id, chave_cavalo_compartilhado })) },
          status: z.enum(["AGUARDANDO", "NA_BRETE", "CONCLUIDO", "PULADO"]).parse(item.status),
        }));
        const encaixe = insertIntoLiveQueue(filaAtual, { id: inscricaoId, membros: competidoresParaInscricao.map(({ competidor_id, chave_cavalo_compartilhado }) => ({ competidor_id, chave_cavalo_compartilhado })) }, modalidade.intervalo_minimo_descanso);
        if (!encaixe) throw new SemPosicao("Não há posição que respeite o descanso configurado.");
        const indice = encaixe.posicao - 1;
        posicao = ordem[indice]?.posicao ?? ((ordem.at(-1)?.posicao ?? 0) + 1);
        for (const item of ordem.slice(indice).reverse()) {
          await tx.update(ordem_chamada).set({ posicao: item.posicao + 1 }).where(eq(ordem_chamada.id, item.id));
        }
        await tx.insert(ordem_chamada).values({ id: v7(), volta_id: volta.id, inscricao_id: inscricaoId,
          posicao, status: "AGUARDANDO", competidor_atual_id: competidoresParaInscricao[0]?.competidor_id ?? null, inserido_porteira_aberta: 1 });
      }
      const transacaoId = v7();
      await tx.insert(transacoes_financeiras).values({
        id: transacaoId, client_mutation_id: v7(), tenant_id: sessao.tenantId, rodeio_id: rodeioId,
        inscricao_id: inscricaoId, sessao_caixa_id: caixa.id, tipo: "INSCRICAO", origem: "SECRETARIA",
        metodo: entrada.metodo, valor_bruto_centavos: valor, valor_liquido_ctg_centavos: valor,
        status: "PAGO", operador_id: sessao.actorId, created_at: agora,
      });
      await tx.update(pre_inscricoes_fila).set({ status: "RESGATADA", inscricao_gerada_id: inscricaoId })
        .where(and(eq(pre_inscricoes_fila.id, fila.id), eq(pre_inscricoes_fila.status, "AGUARDANDO_BALCAO")));
      const [entidade] = await tx.select({ nome: tenants.nome_entidade }).from(tenants).where(eq(tenants.id, sessao.tenantId));
      if (!entidade) throw new Error("Entidade indisponível para o comprovante.");
      const comprovante = imprimirInscricao(perfil, {
        entidade: entidade.nome, evento: rodeio.nome, codigo, modalidade: modalidade.nome,
        integrantes: competidoresParaInscricao.map((membro) => membro.nome), posicao, valorCentavos: valor,
        pagamento: entrada.metodo === "DINHEIRO" ? "DINHEIRO" : entrada.metodo === "PIX" ? "PIX" : "CARTÃO",
        origemPortal: portalUrl, slug: rodeio.slug, turbo: true,
      });
      const dados = { inscricao_id: inscricaoId, codigo_formacao: codigo, posicao, comprovante_base64: Buffer.from(comprovante).toString("base64") };
      const [inscricaoPersistida] = await tx.select().from(inscricoes).where(eq(inscricoes.id, inscricaoId));
      const integrantesPersistidos = await tx.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricaoId));
      const cadastros = await tx.select().from(competidores).where(inArray(competidores.id, competidoresParaInscricao.map((membro) => membro.competidor_id)));
      const [pagamento] = await tx.select().from(transacoes_financeiras).where(eq(transacoes_financeiras.id, transacaoId));
      const ordemPersistida = volta ? await tx.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, volta.id)).orderBy(asc(ordem_chamada.posicao)) : [];
      await tx.insert(local_event_store).values({
        tenant_id: sessao.tenantId, rodeio_id: rodeioId, actor_user_id: sessao.actorId, device_id: entrada.device_id,
        client_mutation_id: entrada.client_mutation_id, event_type: "PRE_FILA_RESGATADA",
        payload_json: JSON.stringify({ prefila_id: fila.id, inscricao: inscricaoPersistida, integrantes: integrantesPersistidos, competidores: cadastros, transacao: pagamento, ordem: ordemPersistida }),
        occurred_at: agora,
      });
      await tx.insert(mutation_receipts).values({
        client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash,
        result_json: JSON.stringify(dados), created_at: agora,
      });
      return { status: 201, dados } as const;
    }).catch((erro: unknown) => {
      if (erro instanceof SemPosicao) return { status: 409, erro: erro.message } as const;
      throw erro;
    });
    if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
    return reply.header("cache-control", "no-store").code(resultado.status).send(resultado.dados);
  });
}
