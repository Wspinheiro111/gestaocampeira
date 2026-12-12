import { createHash, createHmac } from "node:crypto";
import { compare } from "bcryptjs";
import { and, eq, inArray, ne } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { pinSchema, tiroDeLacoConfigSchema, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, canchas, homologacao_pin, inscricoes, local_event_store, modalidades, mutation_receipts, openDatabase, ordem_chamada, rodeios, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { calcularPrevia } from "./previa.js";
import { ErroApuracao } from "./apurar.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { possuiHomologacao } from "../voltas/evidencia.js";
import { inscricoesAssinadas } from "../voltas/decisao.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
const versaoSchema = z.string().regex(/^[0-9a-f]{64}$/);
const corpoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, device_id: z.string().trim().min(1).max(200), pin: pinSchema, motivo: z.string().trim().min(1).max(1000), versao_previa: versaoSchema, confirmar_sem_forca: z.boolean().optional() });
const finalSchema = z.strictObject({ volta_id: uuidV7Schema, forca: z.string().trim().min(1).max(200) });
const resultadoValido = (valor: { proxima_volta_id?: string; campeao_inscricao_id?: string; finais?: unknown[] }) => Boolean(valor.proxima_volta_id) !== Boolean(valor.campeao_inscricao_id) && (!valor.finais || !!valor.proxima_volta_id);
export const homologacaoEventoSchema = z.strictObject({ volta_id: uuidV7Schema, proxima_volta_id: uuidV7Schema.optional(), campeao_inscricao_id: uuidV7Schema.optional(), finais: z.array(finalSchema).min(1).optional(), confirmar_sem_forca: z.literal(true).optional(), audit_id: uuidV7Schema, pin_evidencia_id: uuidV7Schema, versao_previa: versaoSchema, motivo: z.string().trim().min(1).max(1000), homologada_em: utcTimestampSchema }).refine(resultadoValido);
const respostaSchema = z.strictObject({ volta_id: uuidV7Schema, proxima_volta_id: uuidV7Schema.optional(), campeao_inscricao_id: uuidV7Schema.optional(), finais: z.array(finalSchema).min(1).optional(), homologada_em: utcTimestampSchema }).refine(resultadoValido);
type Homologacao = z.infer<typeof homologacaoEventoSchema> & { tenant_id: string; rodeio_id: string; cancha_id: string; actor_id: string; device_id: string; client_mutation_id: string };

// Reaplica no espelho a mesma decisão que foi assinada no Hub, sem transportar PIN.
export async function aplicarHomologacao(tx: Transacao, entrada: Homologacao) {
  const [cancha] = await tx.select().from(canchas).where(and(eq(canchas.id, entrada.cancha_id), eq(canchas.tenant_id, entrada.tenant_id), eq(canchas.rodeio_id, entrada.rodeio_id), eq(canchas.ativa, 1)));
  const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, entrada.rodeio_id), eq(rodeios.tenant_id, entrada.tenant_id), eq(rodeios.status, "EM_ANDAMENTO")));
  const [volta] = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.id, entrada.volta_id), eq(voltas_baterias.tenant_id, entrada.tenant_id), eq(voltas_baterias.cancha_id, entrada.cancha_id), inArray(voltas_baterias.status, ["EM_ANDAMENTO", "ENCERRADA"])));
  if (!cancha || !rodeio || !volta || (volta.status === "EM_ANDAMENTO" && cancha.volta_ativa_id !== volta.id)) throw new ErroApuracao("A volta não está disponível para homologação nesta cancha.");
  const [modalidade] = await tx.select().from(modalidades).where(and(eq(modalidades.id, volta.modalidade_id), eq(modalidades.tenant_id, entrada.tenant_id), eq(modalidades.rodeio_id, entrada.rodeio_id)));
  if (!modalidade || !["TIRO_DE_LACO", "VACA_PARADA"].includes(modalidade.tipo_motor)) throw new ErroApuracao("Motor esportivo indisponível para homologação.");
  let regras: z.infer<typeof tiroDeLacoConfigSchema>;
  try { regras = tiroDeLacoConfigSchema.parse(JSON.parse(modalidade.config_regras_json)); }
  catch { throw new ErroApuracao("Configuração esportiva inválida."); }
  const classificatoria = volta.fase === "CLASSIFICATORIA" && volta.numero_volta >= 1 && volta.numero_volta <= regras.voltas_classificatorias
    && (volta.numero_volta < regras.voltas_classificatorias || regras.modo_avaliacao === "ACUMULATIVO_FORCAS");
  const rodadaFinal = regras.modo_avaliacao === "ACUMULATIVO_FORCAS" && regras.desempate === "MATA_MATA_MORTE_SUBITA"
    && !!volta.forca && regras.forcas.some((item) => item.nome === volta.forca)
    && ((volta.fase === "FORCA_FINAL" && volta.numero_volta === regras.voltas_classificatorias + 1)
      || (volta.fase === "MATA_MATA" && volta.numero_volta > regras.voltas_classificatorias + 1));
  if (!classificatoria && !rodadaFinal) throw new ErroApuracao("A geração das fases finais desta modalidade ainda não está disponível.");
  const previa = await calcularPrevia(tx, { voltaId: volta.id, canchaId: cancha.id, rodeioId: entrada.rodeio_id, tenantId: entrada.tenant_id });
  if ("erro" in previa) throw new ErroApuracao(previa.erro);
  if (previa.dados.versao !== entrada.versao_previa) throw new ErroApuracao("A prévia mudou; confira novamente antes de assinar.");
  if (!previa.dados.pronta_para_conferencia) throw new ErroApuracao("Conclua as armadas e resolva os conflitos antes de homologar.");
  const eFinalForcas = classificatoria && volta.numero_volta === regras.voltas_classificatorias && regras.modo_avaliacao === "ACUMULATIVO_FORCAS";
  const apuracaoFinal = rodadaFinal ? previa.dados.apuracao_final_sugerida : null;
  if (rodadaFinal) {
    if (!volta.forca) throw new ErroApuracao("A força da rodada não está definida.");
    if (!apuracaoFinal) throw new ErroApuracao("A apuração desta final ainda não está disponível.");
    const faseAnterior = volta.fase === "FORCA_FINAL" ? "CLASSIFICATORIA" : volta.numero_volta === regras.voltas_classificatorias + 2 ? "FORCA_FINAL" : "MATA_MATA";
    const anteriores = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, modalidade.id), eq(voltas_baterias.tenant_id, entrada.tenant_id), eq(voltas_baterias.numero_volta, volta.numero_volta - 1), eq(voltas_baterias.status, "HOMOLOGADA"), eq(voltas_baterias.fase, faseAnterior)));
    const elegiveis = volta.fase === "FORCA_FINAL" ? anteriores : anteriores.filter((item) => item.forca === volta.forca);
    if (elegiveis.length !== 1 || !elegiveis[0] || !await possuiHomologacao(tx, elegiveis[0], entrada.rodeio_id)) throw new ErroApuracao("A rodada anterior não possui homologação por PIN válida.");
    const assinadas = await inscricoesAssinadas(tx, elegiveis[0], volta, entrada.rodeio_id);
    if (!assinadas) throw new ErroApuracao("A rodada não corresponde à decisão homologada por PIN.");
    const filaAnterior = await tx.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, elegiveis[0].id));
    const idsAnteriores = new Set(filaAnterior.map((item) => item.inscricao_id));
    const participantes = await tx.select().from(inscricoes).where(and(eq(inscricoes.modalidade_id, modalidade.id), eq(inscricoes.tenant_id, entrada.tenant_id), eq(inscricoes.rodeio_id, entrada.rodeio_id), eq(inscricoes.forca_atribuida, volta.forca), eq(inscricoes.status_pagamento, "PAGO"), eq(inscricoes.eliminado, 0)));
    const esperados = participantes.filter((item) => idsAnteriores.has(item.id));
    if (!filaAnterior.length || filaAnterior.some((item) => item.status !== "CONCLUIDO") || participantes.length !== esperados.length || esperados.length !== assinadas.length || assinadas.some((id) => !idsAnteriores.has(id)) || esperados.some((item) => !assinadas.includes(item.id)) || esperados.length !== previa.dados.resultados.length
      || esperados.some((item) => !previa.dados.resultados.some((resultado) => resultado.inscricao_id === item.id))) throw new ErroApuracao("A composição da força diverge da rodada homologada anterior.");
  }
  const campeao = apuracaoFinal?.status === "CAMPEAO_DEFINIDO" ? apuracaoFinal.finalistas[0] : undefined;
  if (campeao ? entrada.campeao_inscricao_id !== campeao || !!entrada.proxima_volta_id : !!entrada.campeao_inscricao_id || !entrada.proxima_volta_id)
    throw new ErroApuracao("O resultado homologado não corresponde à prévia da rodada.");
  if (eFinalForcas && previa.dados.resultados.some((item) => item.situacao_forca_sugerida === "SEM_FORCA") && entrada.confirmar_sem_forca !== true) throw new ErroApuracao("Há inscrições sem força; confirme sua exclusão das finais antes de homologar.");
  if (!eFinalForcas && entrada.confirmar_sem_forca) throw new ErroApuracao("A confirmação de inscrições sem força não corresponde à etapa da volta.");
  const nomesForcas = eFinalForcas ? regras.forcas.filter((forca) => previa.dados.resultados.some((item) => item.forca_sugerida === forca.nome)).map((forca) => forca.nome) : [];
  if (eFinalForcas && (!entrada.finais || nomesForcas.length === 0 || entrada.finais.length !== nomesForcas.length
    || entrada.finais.some((item, i) => item.forca !== nomesForcas[i]) || entrada.finais[0]?.volta_id !== entrada.proxima_volta_id
    || new Set(entrada.finais.map((item) => item.volta_id)).size !== entrada.finais.length)) throw new ErroApuracao("Confira as forças classificadas e a programação das finais.");
  if (!eFinalForcas && entrada.finais) throw new ErroApuracao("A programação das finais não corresponde à etapa da volta.");
  const [existente] = await tx.select({ id: voltas_baterias.id }).from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, modalidade.id), eq(voltas_baterias.tenant_id, entrada.tenant_id), eq(voltas_baterias.numero_volta, volta.numero_volta + 1), eq(voltas_baterias.fase, eFinalForcas ? "FORCA_FINAL" : rodadaFinal ? "MATA_MATA" : "CLASSIFICATORIA"), rodadaFinal && volta.forca ? eq(voltas_baterias.forca, volta.forca) : undefined)).limit(1);
  const [outraAtiva] = await tx.select({ id: voltas_baterias.id }).from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, modalidade.id), eq(voltas_baterias.tenant_id, entrada.tenant_id), ne(voltas_baterias.id, volta.id), inArray(voltas_baterias.status, ["EM_ANDAMENTO", "PAUSADA"]))).limit(1);
  const idsProximos = entrada.finais?.map((item) => item.volta_id) ?? (entrada.proxima_volta_id ? [entrada.proxima_volta_id] : []);
  const idsUtilizados = idsProximos.length ? await tx.select({ id: voltas_baterias.id }).from(voltas_baterias).where(inArray(voltas_baterias.id, idsProximos)) : [];
  if (existente || idsUtilizados.length || outraAtiva) throw new ErroApuracao("Já existe uma próxima volta ou outra volta ativa nesta modalidade.");
  if (regras.modo_avaliacao === "ELIMINACAO_DIRETA") {
    if (previa.dados.resultados.some((item) => !["CLASSIFICA", "NAO_CLASSIFICA"].includes(item.classificacao_sugerida))) throw new ErroApuracao("Há classificação pendente de conferência.");
    if (!previa.dados.resultados.some((item) => item.classificacao_sugerida === "CLASSIFICA")) throw new ErroApuracao("Nenhuma inscrição atingiu o corte; confira o regulamento antes de avançar.");
    for (const item of previa.dados.resultados) {
      if (item.classificacao_sugerida === "NAO_CLASSIFICA") await tx.update(inscricoes).set({ eliminado: 1, updated_at: entrada.homologada_em }).where(and(eq(inscricoes.id, item.inscricao_id), eq(inscricoes.tenant_id, entrada.tenant_id), eq(inscricoes.rodeio_id, entrada.rodeio_id), eq(inscricoes.modalidade_id, modalidade.id)));
    }
  }
  if (eFinalForcas) {
    for (const item of previa.dados.resultados) {
      if (!["CLASSIFICADA_EM_FORCA", "SEM_FORCA"].includes(item.situacao_forca_sugerida ?? "")) throw new ErroApuracao("Há força pendente de conferência.");
      await tx.update(inscricoes).set({ forca_atribuida: item.forca_sugerida, eliminado: item.forca_sugerida ? 0 : 1, updated_at: entrada.homologada_em })
        .where(and(eq(inscricoes.id, item.inscricao_id), eq(inscricoes.tenant_id, entrada.tenant_id), eq(inscricoes.rodeio_id, entrada.rodeio_id), eq(inscricoes.modalidade_id, modalidade.id)));
    }
  }
  if (apuracaoFinal && ["MATA_MATA_CONTINUA", "CAMPEAO_DEFINIDO"].includes(apuracaoFinal.status)) {
    for (const item of previa.dados.resultados) if (!apuracaoFinal.finalistas.includes(item.inscricao_id)) await tx.update(inscricoes).set({ eliminado: 1, updated_at: entrada.homologada_em })
      .where(and(eq(inscricoes.id, item.inscricao_id), eq(inscricoes.tenant_id, entrada.tenant_id), eq(inscricoes.rodeio_id, entrada.rodeio_id), eq(inscricoes.modalidade_id, modalidade.id)));
  }
  await tx.insert(audit_logs).values({ id: entrada.audit_id, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, entidade_alvo: "voltas_baterias", registro_id: volta.id, acao: "HOMOLOGAR_VOLTA", usuario_id: entrada.actor_id, pin_verificado: 1,
    valor_anterior_json: JSON.stringify({ status: volta.status, versao_previa: entrada.versao_previa }), valor_novo_json: JSON.stringify({ status: "HOMOLOGADA", proxima_volta_id: entrada.proxima_volta_id, ...(campeao ? { campeao_inscricao_id: campeao } : {}), ...(apuracaoFinal ? { apuracao_final: apuracaoFinal, forca: volta.forca } : {}), ...(entrada.finais ? { finais: entrada.finais, confirmar_sem_forca: entrada.confirmar_sem_forca === true, classificacoes: previa.dados.resultados.map((item) => ({ inscricao_id: item.inscricao_id, forca: item.forca_sugerida, situacao: item.situacao_forca_sugerida })) } : {}) }), motivo: entrada.motivo, device_id: entrada.device_id, created_at: entrada.homologada_em });
  await tx.insert(homologacao_pin).values({ id: entrada.pin_evidencia_id, client_mutation_id: entrada.client_mutation_id, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, volta_id: volta.id, usuario_id: entrada.actor_id, audit_log_id: entrada.audit_id, acao: "HOMOLOGAR_VOLTA", verificado_em: entrada.homologada_em });
  await tx.update(voltas_baterias).set({ status: "HOMOLOGADA", encerrada_em: volta.encerrada_em ?? entrada.homologada_em, homologada_por: entrada.actor_id, homologada_por_pin_em: entrada.homologada_em }).where(and(eq(voltas_baterias.id, volta.id), inArray(voltas_baterias.status, ["EM_ANDAMENTO", "ENCERRADA"])));
  await tx.update(canchas).set({ volta_ativa_id: null }).where(and(eq(canchas.id, cancha.id), eq(canchas.volta_ativa_id, volta.id)));
  if (entrada.finais) {
    for (const final of entrada.finais) await tx.insert(voltas_baterias).values({ id: final.volta_id, tenant_id: entrada.tenant_id, modalidade_id: modalidade.id, cancha_id: cancha.id, numero_volta: volta.numero_volta + 1, fase: "FORCA_FINAL", forca: final.forca, status: "PENDENTE", created_at: entrada.homologada_em });
  } else if (entrada.proxima_volta_id) await tx.insert(voltas_baterias).values({ id: entrada.proxima_volta_id, tenant_id: entrada.tenant_id, modalidade_id: modalidade.id, cancha_id: cancha.id, numero_volta: volta.numero_volta + 1, fase: rodadaFinal ? "MATA_MATA" : "CLASSIFICATORIA", forca: rodadaFinal ? volta.forca : null, status: "PENDENTE", created_at: entrada.homologada_em });
}

export function registrarHomologacao(api: FastifyInstance, banco: Banco, segredo: string): void {
  api.post("/api/v1/canchas/:canchaId/voltas/:voltaId/homologar", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.strictObject({ canchaId: uuidV7Schema, voltaId: uuidV7Schema }).safeParse(request.params);
    const corpo = corpoSchema.safeParse(request.body);
    if (!params.success) return reply.code(422).send({ erro: "Confira os dados da homologação." });
    if (!corpo.success) {
      if (!z.object({ pin: pinSchema }).safeParse(request.body).success) return reply.code(403).send({ erro: "Informe um PIN válido para homologar." });
      return reply.code(422).send({ erro: "Confira os dados da homologação." });
    }
    try { await request.jwtVerify(); } catch { return reply.code(401).send({ erro: "Sessão inválida ou expirada." }); }
    const [cancha] = await banco.select().from(canchas).where(eq(canchas.id, params.data.canchaId));
    if (!cancha) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const sessao = await exigirSessao(banco, request, ["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"], cancha.rodeio_id);
    if (sessao.tenantId !== cancha.tenant_id) return reply.code(404).send({ erro: "Cancha não encontrada." });
    const entrada = corpo.data;
    const pinHash = createHmac("sha256", segredo).update(entrada.pin).digest("hex");
    const hash = createHash("sha256").update(JSON.stringify(["homologar-volta", cancha.id, params.data.voltaId, sessao.actorId, entrada.client_mutation_id, entrada.device_id, entrada.motivo, entrada.versao_previa, pinHash, ...(entrada.confirmar_sem_forca ? [true] : [])])).digest("hex");
    try {
      // Bcrypt é custoso: não mantenha a trava de escrita enquanto o PIN é conferido.
      // O hash e o perfil são relidos na transação para impedir uma decisão com credencial alterada.
      const [atorAntes] = await banco.select({ pin: usuarios.pin_cancha_hash, papel: usuarios.role }).from(usuarios).where(and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1)));
      const pinConfere = !!atorAntes?.pin && ["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"].includes(atorAntes.papel) && await compare(entrada.pin, atorAntes.pin);
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, entrada.client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) return { status: 409, erro: "Identificador da solicitação já utilizado." } as const;
          return { status: 200, dados: respostaSchema.parse(JSON.parse(recibo.result_json)), replay: true } as const;
        }
        const [ator] = await tx.select({ pin: usuarios.pin_cancha_hash, papel: usuarios.role }).from(usuarios).where(and(eq(usuarios.id, sessao.actorId), eq(usuarios.tenant_id, sessao.tenantId), eq(usuarios.ativo, 1)));
        if (!pinConfere || !ator?.pin || ator.pin !== atorAntes?.pin || ator.papel !== atorAntes?.papel || !["JUIZ_CHEFE", "DIRETOR_CAMPEIRO"].includes(ator.papel)) return { status: 403, erro: "PIN inválido ou perfil sem autorização." } as const;
        const [volta] = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.id, params.data.voltaId), eq(voltas_baterias.tenant_id, sessao.tenantId), eq(voltas_baterias.cancha_id, cancha.id)));
        const [modalidade] = volta ? await tx.select().from(modalidades).where(and(eq(modalidades.id, volta.modalidade_id), eq(modalidades.tenant_id, sessao.tenantId), eq(modalidades.rodeio_id, cancha.rodeio_id))) : [];
        let finais: z.infer<typeof finalSchema>[] | undefined;
        let campeao: string | undefined;
        if (volta && modalidade && volta.fase === "CLASSIFICATORIA") {
          let regras: z.infer<typeof tiroDeLacoConfigSchema>;
          try { regras = tiroDeLacoConfigSchema.parse(JSON.parse(modalidade.config_regras_json)); }
          catch { throw new ErroApuracao("Configuração esportiva inválida."); }
          if (regras.modo_avaliacao === "ACUMULATIVO_FORCAS" && volta.numero_volta === regras.voltas_classificatorias) {
            const previa = await calcularPrevia(tx, { voltaId: volta.id, canchaId: cancha.id, rodeioId: cancha.rodeio_id, tenantId: sessao.tenantId });
            if ("erro" in previa) throw new ErroApuracao(previa.erro);
            if (previa.dados.versao !== entrada.versao_previa) throw new ErroApuracao("A prévia mudou; confira novamente antes de assinar.");
            if (!previa.dados.pronta_para_conferencia) throw new ErroApuracao("Conclua as armadas e resolva os conflitos antes de homologar.");
            finais = regras.forcas.filter((forca) => previa.dados.resultados.some((item) => item.forca_sugerida === forca.nome)).map((forca) => ({ volta_id: v7(), forca: forca.nome }));
            if (!finais.length) throw new ErroApuracao("Nenhuma inscrição foi distribuída em força; confira o regulamento.");
          }
        }
        if (volta && ["FORCA_FINAL", "MATA_MATA"].includes(volta.fase)) {
          const previa = await calcularPrevia(tx, { voltaId: volta.id, canchaId: cancha.id, rodeioId: cancha.rodeio_id, tenantId: sessao.tenantId });
          if ("erro" in previa) throw new ErroApuracao(previa.erro);
          if (previa.dados.versao !== entrada.versao_previa) throw new ErroApuracao("A prévia mudou; confira novamente antes de assinar.");
          if (!previa.dados.pronta_para_conferencia) throw new ErroApuracao("Conclua as armadas e resolva os conflitos antes de homologar.");
          if (previa.dados.apuracao_final_sugerida?.status === "CAMPEAO_DEFINIDO") campeao = previa.dados.apuracao_final_sugerida.finalistas[0];
        }
        const evento = homologacaoEventoSchema.parse({ volta_id: params.data.voltaId, ...(campeao ? { campeao_inscricao_id: campeao } : { proxima_volta_id: finais?.[0]?.volta_id ?? v7() }), ...(finais ? { finais } : {}), ...(entrada.confirmar_sem_forca ? { confirmar_sem_forca: true as const } : {}), audit_id: v7(), pin_evidencia_id: v7(), versao_previa: entrada.versao_previa, motivo: entrada.motivo, homologada_em: new Date().toISOString() });
        if (Buffer.byteLength(JSON.stringify(evento)) > 90_000) throw new ErroApuracao("A programação excede o tamanho suportado para sincronização.");
        await aplicarHomologacao(tx, { ...evento, tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id });
        const dados = { volta_id: evento.volta_id, ...(evento.proxima_volta_id ? { proxima_volta_id: evento.proxima_volta_id } : {}), ...(evento.campeao_inscricao_id ? { campeao_inscricao_id: evento.campeao_inscricao_id } : {}), ...(evento.finais ? { finais: evento.finais } : {}), homologada_em: evento.homologada_em };
        await tx.insert(local_event_store).values({ tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_user_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id, event_type: "VOLTA_HOMOLOGADA_PIN", payload_json: JSON.stringify(evento), occurred_at: evento.homologada_em });
        await tx.insert(mutation_receipts).values({ client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: evento.homologada_em });
        return { status: 200, dados, replay: false } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
      if (!resultado.replay) api.salas.to(`cancha:${cancha.id}`).emit("cancha:volta_homologada", resultado.dados);
      return reply.header("cache-control", "no-store").code(resultado.status).send(resultado.dados);
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: erro.message });
      throw erro;
    }
  });
}
