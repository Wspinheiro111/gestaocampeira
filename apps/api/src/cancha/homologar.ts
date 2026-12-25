import { createHash, createHmac } from "node:crypto";
import { compare } from "bcryptjs";
import { and, eq, inArray, ne } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { decisaoComissaoSchema, pinSchema, tiroDeLacoConfigSchema, utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { TiroDeLacoConfig } from "@gestao-campeira/contracts";
import { audit_logs, canchas, homologacao_pin, inscricoes, local_event_store, modalidades, mutation_receipts, openDatabase, ordem_chamada, rodeios, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { calcularPrevia } from "./previa.js";
import { ErroApuracao } from "./apurar.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { faseDeOrigem, origemDaRodada } from "../voltas/decisao.js";
import { calcularDesfecho } from "./desfecho.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Transacao = Parameters<Parameters<Banco["transaction"]>[0]>[0];
const versaoSchema = z.string().regex(/^[0-9a-f]{64}$/);
const corpoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, device_id: z.string().trim().min(1).max(200), pin: pinSchema, motivo: z.string().trim().min(1).max(1000), versao_previa: versaoSchema, confirmar_sem_forca: z.boolean().optional(), decisao_comissao: decisaoComissaoSchema.optional() });
const finalSchema = z.strictObject({ volta_id: uuidV7Schema, forca: z.string().trim().min(1).max(200) });
const resultadoValido = (valor: { proxima_volta_id?: string; campeao_inscricao_id?: string; finais?: unknown[] }) => Boolean(valor.proxima_volta_id) !== Boolean(valor.campeao_inscricao_id) && (!valor.finais || !!valor.proxima_volta_id);
export const homologacaoEventoSchema = z.strictObject({ volta_id: uuidV7Schema, proxima_volta_id: uuidV7Schema.optional(), campeao_inscricao_id: uuidV7Schema.optional(), finais: z.array(finalSchema).min(1).optional(), confirmar_sem_forca: z.literal(true).optional(), decisao_comissao: decisaoComissaoSchema.optional(), audit_id: uuidV7Schema, pin_evidencia_id: uuidV7Schema, versao_previa: versaoSchema, motivo: z.string().trim().min(1).max(1000), homologada_em: utcTimestampSchema }).refine(resultadoValido);
const respostaSchema = z.strictObject({ volta_id: uuidV7Schema, proxima_volta_id: uuidV7Schema.optional(), campeao_inscricao_id: uuidV7Schema.optional(), finais: z.array(finalSchema).min(1).optional(), homologada_em: utcTimestampSchema }).refine(resultadoValido);
type Escopo = { tenant_id: string; rodeio_id: string; cancha_id: string };
type Homologacao = z.infer<typeof homologacaoEventoSchema> & Escopo & { actor_id: string; device_id: string; client_mutation_id: string };
type Pedido = Pick<z.infer<typeof homologacaoEventoSchema>, "volta_id" | "versao_previa" | "decisao_comissao">;

/** Confere a volta e a prévia assinada e diz o que a homologação produz: um campeão, as finais por força ou uma única próxima volta. */
async function planejarHomologacao(tx: Transacao, escopo: Escopo, pedido: Pedido) {
  const [cancha] = await tx.select().from(canchas).where(and(eq(canchas.id, escopo.cancha_id), eq(canchas.tenant_id, escopo.tenant_id), eq(canchas.rodeio_id, escopo.rodeio_id), eq(canchas.ativa, 1)));
  const [rodeio] = await tx.select().from(rodeios).where(and(eq(rodeios.id, escopo.rodeio_id), eq(rodeios.tenant_id, escopo.tenant_id), eq(rodeios.status, "EM_ANDAMENTO")));
  const [volta] = await tx.select().from(voltas_baterias).where(and(eq(voltas_baterias.id, pedido.volta_id), eq(voltas_baterias.tenant_id, escopo.tenant_id), eq(voltas_baterias.cancha_id, escopo.cancha_id), inArray(voltas_baterias.status, ["PENDENTE", "EM_ANDAMENTO", "ENCERRADA"])));
  const indisponivel = () => new ErroApuracao("A volta não está disponível para homologação nesta cancha.");
  if (!cancha || !rodeio || !volta || (volta.status === "EM_ANDAMENTO" && cancha.volta_ativa_id !== volta.id)) throw indisponivel();
  const [modalidade] = await tx.select().from(modalidades).where(and(eq(modalidades.id, volta.modalidade_id), eq(modalidades.tenant_id, escopo.tenant_id), eq(modalidades.rodeio_id, escopo.rodeio_id)));
  if (!modalidade || !["TIRO_DE_LACO", "VACA_PARADA"].includes(modalidade.tipo_motor)) throw new ErroApuracao("Motor esportivo indisponível para homologação.");
  let regras: TiroDeLacoConfig;
  try { regras = tiroDeLacoConfigSchema.parse(JSON.parse(modalidade.config_regras_json)); }
  catch { throw new ErroApuracao("Configuração esportiva inválida."); }
  const classificatoria = volta.fase === "CLASSIFICATORIA" && volta.numero_volta >= 1 && volta.numero_volta <= regras.voltas_classificatorias;
  const rodadaFinal = !classificatoria && faseDeOrigem(regras, volta) !== null;
  if (!classificatoria && !rodadaFinal) throw new ErroApuracao("A geração das fases finais desta modalidade ainda não está disponível.");
  const ultimaClassificatoria = classificatoria && volta.numero_volta === regras.voltas_classificatorias;
  const eliminacao = classificatoria && regras.modo_avaliacao === "ELIMINACAO_DIRETA";
  const distribuiForcas = ultimaClassificatoria && regras.modo_avaliacao === "ACUMULATIVO_FORCAS";

  const calculada = await calcularPrevia(tx, { voltaId: volta.id, canchaId: cancha.id, rodeioId: escopo.rodeio_id, tenantId: escopo.tenant_id });
  if ("erro" in calculada) throw new ErroApuracao(calculada.erro);
  const previa = calculada.dados;
  const desfecho = await calcularDesfecho(tx, volta, regras, previa, escopo.rodeio_id);
  // Só a final com uma equipe pode ser resolvida sem laçar; as demais precisam ter passado pela cancha.
  const equipeUnicaNaFinal = rodadaFinal && desfecho?.situacao === "EQUIPE_UNICA";
  if (volta.status === "PENDENTE" && !equipeUnicaNaFinal) throw indisponivel();
  if (previa.versao !== pedido.versao_previa) throw new ErroApuracao("A prévia mudou; confira novamente antes de assinar.");
  if (!previa.pronta_para_conferencia && !equipeUnicaNaFinal) throw new ErroApuracao("Conclua as armadas e resolva os conflitos antes de homologar.");
  if (rodadaFinal) {
    const origem = await origemDaRodada(tx, volta, regras, escopo.rodeio_id);
    if (!origem) throw new ErroApuracao("A rodada anterior não possui homologação por PIN válida.");
    const filaAnterior = await tx.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, origem.anterior.id));
    const idsAnteriores = new Set(filaAnterior.map((item) => item.inscricao_id));
    const participantes = (await tx.select().from(inscricoes).where(and(eq(inscricoes.modalidade_id, modalidade.id), eq(inscricoes.tenant_id, escopo.tenant_id), eq(inscricoes.rodeio_id, escopo.rodeio_id), volta.forca ? eq(inscricoes.forca_atribuida, volta.forca) : undefined, eq(inscricoes.status_pagamento, "PAGO"), eq(inscricoes.eliminado, 0)))).map((item) => item.id);
    const conferem = (ids: readonly string[]) => ids.length === origem.assinadas.length && ids.every((id) => origem.assinadas.includes(id));
    if (!filaAnterior.length || filaAnterior.some((item) => item.status !== "CONCLUIDO") || !conferem(participantes) || participantes.some((id) => !idsAnteriores.has(id))
      || (previa.resultados.length ? !conferem(previa.resultados.map((item) => item.inscricao_id)) : !equipeUnicaNaFinal)) throw new ErroApuracao("A composição da força diverge da rodada homologada anterior.");
  }
  if (desfecho?.decisoes.length && !pedido.decisao_comissao) throw new ErroApuracao(desfecho.situacao === "EQUIPE_UNICA"
    ? "Restou uma única equipe na disputa. A comissão precisa decidir antes de homologar." : "Nenhuma equipe atingiu o corte. A comissão precisa decidir antes de homologar.");
  if (pedido.decisao_comissao && !desfecho?.decisoes.includes(pedido.decisao_comissao)) throw new ErroApuracao("A decisão da comissão não corresponde ao resultado da volta.");

  const forcas = distribuiForcas ? regras.forcas.map((forca) => forca.nome).filter((nome) => previa.resultados.some((item) => item.forca_sugerida === nome)) : [];
  if (distribuiForcas && !forcas.length) throw new ErroApuracao("Nenhuma inscrição foi distribuída em força; confira o regulamento.");
  let apuracao: { status: "CAMPEAO_DEFINIDO" | "MATA_MATA_CONTINUA" | "REPETIR_RODADA_TODOS_ERRARAM"; finalistas: string[] } | null = null;
  if (pedido.decisao_comissao === "DECLARAR_CAMPEA" && desfecho) apuracao = { status: "CAMPEAO_DEFINIDO", finalistas: desfecho.inscricoes };
  else if (rodadaFinal) apuracao = previa.apuracao_final_sugerida;
  else if (eliminacao && ultimaClassificatoria && desfecho) apuracao = { status: desfecho.situacao === "NINGUEM_PASSOU" ? "REPETIR_RODADA_TODOS_ERRARAM" : "MATA_MATA_CONTINUA", finalistas: desfecho.inscricoes };
  if (rodadaFinal && !apuracao) throw new ErroApuracao("A apuração desta final ainda não está disponível.");
  if (eliminacao && !desfecho) throw new ErroApuracao("Há classificação pendente de conferência.");
  if (distribuiForcas && previa.resultados.some((item) => !["CLASSIFICADA_EM_FORCA", "SEM_FORCA"].includes(item.situacao_forca_sugerida ?? ""))) throw new ErroApuracao("Há força pendente de conferência.");
  const seguem = eliminacao && desfecho ? desfecho.inscricoes : rodadaFinal && apuracao ? apuracao.finalistas : null;
  return {
    cancha, volta, modalidade, resultados: previa.resultados, forcas, apuracao, distribuiForcas,
    campeao: apuracao?.status === "CAMPEAO_DEFINIDO" ? apuracao.finalistas[0] : undefined,
    /** Fase da próxima volta única. As finais por força são programadas à parte. */
    proximaFase: rodadaFinal || (eliminacao && ultimaClassificatoria) ? "MATA_MATA" as const : distribuiForcas ? "FORCA_FINAL" as const : "CLASSIFICATORIA" as const,
    seguem, saem: seguem ? previa.resultados.map((item) => item.inscricao_id).filter((id) => !seguem.includes(id)) : [],
  };
}

// Reaplica no espelho a mesma decisão que foi assinada no Hub, sem transportar PIN.
export async function aplicarHomologacao(tx: Transacao, entrada: Homologacao) {
  const { cancha, volta, modalidade, resultados, forcas, apuracao, distribuiForcas, campeao, proximaFase, seguem, saem } = await planejarHomologacao(tx, entrada, entrada);
  if (campeao ? entrada.campeao_inscricao_id !== campeao || !!entrada.proxima_volta_id : !!entrada.campeao_inscricao_id || !entrada.proxima_volta_id)
    throw new ErroApuracao("O resultado homologado não corresponde à prévia da rodada.");
  if (distribuiForcas && resultados.some((item) => item.situacao_forca_sugerida === "SEM_FORCA") && entrada.confirmar_sem_forca !== true) throw new ErroApuracao("Há inscrições sem força; confirme sua exclusão das finais antes de homologar.");
  if (!distribuiForcas && entrada.confirmar_sem_forca) throw new ErroApuracao("A confirmação de inscrições sem força não corresponde à etapa da volta.");
  if (distribuiForcas && (!entrada.finais || entrada.finais.length !== forcas.length
    || entrada.finais.some((item, i) => item.forca !== forcas[i]) || entrada.finais[0]?.volta_id !== entrada.proxima_volta_id
    || new Set(entrada.finais.map((item) => item.volta_id)).size !== entrada.finais.length)) throw new ErroApuracao("Confira as forças classificadas e a programação das finais.");
  if (!distribuiForcas && entrada.finais) throw new ErroApuracao("A programação das finais não corresponde à etapa da volta.");
  const [existente] = await tx.select({ id: voltas_baterias.id }).from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, modalidade.id), eq(voltas_baterias.tenant_id, entrada.tenant_id), eq(voltas_baterias.numero_volta, volta.numero_volta + 1), eq(voltas_baterias.fase, proximaFase), volta.forca ? eq(voltas_baterias.forca, volta.forca) : undefined)).limit(1);
  // Declarar o campeão não abre volta, então não disputa a cancha com outra força em andamento.
  const [outraAtiva] = campeao ? [] : await tx.select({ id: voltas_baterias.id }).from(voltas_baterias).where(and(eq(voltas_baterias.modalidade_id, modalidade.id), eq(voltas_baterias.tenant_id, entrada.tenant_id), ne(voltas_baterias.id, volta.id), inArray(voltas_baterias.status, ["EM_ANDAMENTO", "PAUSADA"]))).limit(1);
  const idsProximos = entrada.finais?.map((item) => item.volta_id) ?? (entrada.proxima_volta_id ? [entrada.proxima_volta_id] : []);
  const idsUtilizados = idsProximos.length ? await tx.select({ id: voltas_baterias.id }).from(voltas_baterias).where(inArray(voltas_baterias.id, idsProximos)) : [];
  if (existente || idsUtilizados.length || outraAtiva) throw new ErroApuracao("Já existe uma próxima volta ou outra volta ativa nesta modalidade.");

  const doEscopo = and(eq(inscricoes.tenant_id, entrada.tenant_id), eq(inscricoes.rodeio_id, entrada.rodeio_id), eq(inscricoes.modalidade_id, modalidade.id));
  if (saem.length) await tx.update(inscricoes).set({ eliminado: 1, updated_at: entrada.homologada_em }).where(and(inArray(inscricoes.id, saem), doEscopo));
  // Só muda quem a comissão devolveu à disputa: nas demais voltas estas inscrições já estavam ativas.
  if (seguem?.length) await tx.update(inscricoes).set({ eliminado: 0, updated_at: entrada.homologada_em }).where(and(inArray(inscricoes.id, seguem), eq(inscricoes.eliminado, 1), doEscopo));
  if (distribuiForcas) for (const item of resultados) {
    await tx.update(inscricoes).set({ forca_atribuida: item.forca_sugerida, eliminado: item.forca_sugerida ? 0 : 1, updated_at: entrada.homologada_em }).where(and(eq(inscricoes.id, item.inscricao_id), doEscopo));
  }
  await tx.insert(audit_logs).values({ id: entrada.audit_id, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, entidade_alvo: "voltas_baterias", registro_id: volta.id, acao: "HOMOLOGAR_VOLTA", usuario_id: entrada.actor_id, pin_verificado: 1,
    valor_anterior_json: JSON.stringify({ status: volta.status, versao_previa: entrada.versao_previa }), valor_novo_json: JSON.stringify({ status: "HOMOLOGADA", proxima_volta_id: entrada.proxima_volta_id, ...(campeao ? { campeao_inscricao_id: campeao } : {}), ...(entrada.decisao_comissao ? { decisao_comissao: entrada.decisao_comissao } : {}), ...(apuracao ? { apuracao_final: apuracao, forca: volta.forca } : {}), ...(entrada.finais ? { finais: entrada.finais, confirmar_sem_forca: entrada.confirmar_sem_forca === true, classificacoes: resultados.map((item) => ({ inscricao_id: item.inscricao_id, forca: item.forca_sugerida, situacao: item.situacao_forca_sugerida })) } : {}) }), motivo: entrada.motivo, device_id: entrada.device_id, created_at: entrada.homologada_em });
  await tx.insert(homologacao_pin).values({ id: entrada.pin_evidencia_id, client_mutation_id: entrada.client_mutation_id, tenant_id: entrada.tenant_id, rodeio_id: entrada.rodeio_id, volta_id: volta.id, usuario_id: entrada.actor_id, audit_log_id: entrada.audit_id, acao: "HOMOLOGAR_VOLTA", verificado_em: entrada.homologada_em });
  await tx.update(voltas_baterias).set({ status: "HOMOLOGADA", encerrada_em: volta.encerrada_em ?? entrada.homologada_em, homologada_por: entrada.actor_id, homologada_por_pin_em: entrada.homologada_em }).where(eq(voltas_baterias.id, volta.id));
  await tx.update(canchas).set({ volta_ativa_id: null }).where(and(eq(canchas.id, cancha.id), eq(canchas.volta_ativa_id, volta.id)));
  const novas = entrada.finais ?? (entrada.proxima_volta_id ? [{ volta_id: entrada.proxima_volta_id, forca: volta.forca }] : []);
  for (const nova of novas) await tx.insert(voltas_baterias).values({ id: nova.volta_id, tenant_id: entrada.tenant_id, modalidade_id: modalidade.id, cancha_id: cancha.id, numero_volta: volta.numero_volta + 1, fase: proximaFase, forca: nova.forca, status: "PENDENTE", created_at: entrada.homologada_em });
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
    const hash = createHash("sha256").update(JSON.stringify(["homologar-volta", cancha.id, params.data.voltaId, sessao.actorId, entrada.client_mutation_id, entrada.device_id, entrada.motivo, entrada.versao_previa, pinHash, ...(entrada.confirmar_sem_forca ? [true] : []), ...(entrada.decisao_comissao ? [entrada.decisao_comissao] : [])])).digest("hex");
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
        const escopo = { tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id };
        const decisao = entrada.decisao_comissao ? { decisao_comissao: entrada.decisao_comissao } : {};
        const { campeao, forcas } = await planejarHomologacao(tx, escopo, { volta_id: params.data.voltaId, versao_previa: entrada.versao_previa, ...decisao });
        const finais = forcas.map((forca) => ({ volta_id: v7(), forca }));
        const evento = homologacaoEventoSchema.parse({ volta_id: params.data.voltaId, ...(campeao ? { campeao_inscricao_id: campeao } : { proxima_volta_id: finais[0]?.volta_id ?? v7() }), ...(finais.length ? { finais } : {}), ...(entrada.confirmar_sem_forca ? { confirmar_sem_forca: true as const } : {}), ...decisao, audit_id: v7(), pin_evidencia_id: v7(), versao_previa: entrada.versao_previa, motivo: entrada.motivo, homologada_em: new Date().toISOString() });
        if (Buffer.byteLength(JSON.stringify(evento)) > 90_000) throw new ErroApuracao("A programação excede o tamanho suportado para sincronização.");
        await aplicarHomologacao(tx, { ...evento, ...escopo, actor_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id });
        const dados = { volta_id: evento.volta_id, ...(evento.proxima_volta_id ? { proxima_volta_id: evento.proxima_volta_id } : {}), ...(evento.campeao_inscricao_id ? { campeao_inscricao_id: evento.campeao_inscricao_id } : {}), ...(evento.finais ? { finais: evento.finais } : {}), homologada_em: evento.homologada_em };
        await tx.insert(local_event_store).values({ tenant_id: sessao.tenantId, rodeio_id: cancha.rodeio_id, cancha_id: cancha.id, actor_user_id: sessao.actorId, device_id: entrada.device_id, client_mutation_id: entrada.client_mutation_id, event_type: "VOLTA_HOMOLOGADA_PIN", payload_json: JSON.stringify(evento), occurred_at: evento.homologada_em });
        await tx.insert(mutation_receipts).values({ client_mutation_id: entrada.client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: evento.homologada_em });
        return { status: 200, dados, replay: false } as const;
      }));
      if ("erro" in resultado) return reply.code(resultado.status).send({ erro: resultado.erro });
      if (!resultado.replay) { api.salas.to(`cancha:${cancha.id}`).emit("cancha:volta_homologada", resultado.dados); api.midia.avisar(cancha.id); }
      return reply.header("cache-control", "no-store").code(resultado.status).send(resultado.dados);
    } catch (erro) {
      if (erro instanceof ErroApuracao) return reply.code(409).send({ erro: erro.message });
      if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: erro.message });
      throw erro;
    }
  });
}
