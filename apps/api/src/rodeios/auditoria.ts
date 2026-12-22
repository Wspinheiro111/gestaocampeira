import { and, desc, eq, inArray, lt, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ACOES_AUDITORIA, auditoriaRodeioSchema, grupoAuditoriaSchema, papelEquipeSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { GrupoAuditoria, RegistroAuditoria } from "@gestao-campeira/contracts";
import { audit_logs, canchas, entidades_tradicionalistas, inscricoes, julgamentos, modalidades, ordem_chamada, patrocinadores_midia, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import type { Banco, Transacao } from "./mutacao.js";

type Registro = typeof audit_logs.$inferSelect;
const ACOES = new Map<string, readonly [GrupoAuditoria, string]>(Object.entries(ACOES_AUDITORIA));
/** A auditoria mostra que um dado pessoal mudou, nunca o conteúdo. Identificadores e resumos técnicos não ajudam quem lê. */
const PESSOAL = /cpf|telefone|whatsapp|nascimento|email|endereco|responsavel_legal|senha|password|pin_/i;
const TECNICO = /(^|\.)(id|client_mutation_id|versao|versao_previa|conferencia|tenant_id|created_at|updated_at)$|_id$|_ids$|hash|sha256|seed/i;
const LIMITE_MUDANCAS = 24, LIMITE_TEXTO = 160;

function achatar(valor: unknown, caminho: string, saida: Map<string, string>): void {
  if (valor === null || valor === undefined || (caminho && TECNICO.test(caminho))) return;
  if (typeof valor === "object" && !PESSOAL.test(caminho)) {
    for (const [chave, item] of Object.entries(valor)) achatar(item, caminho ? `${caminho}.${chave}` : chave, saida);
    return;
  }
  const texto = PESSOAL.test(caminho) ? "dado pessoal protegido" : typeof valor === "string" ? valor : JSON.stringify(valor);
  if (texto && !z.uuid().safeParse(texto).success) saida.set(caminho, texto.length > LIMITE_TEXTO ? `${texto.slice(0, LIMITE_TEXTO)}…` : texto);
}
function lerCampos(json: string | null): Map<string, string> {
  const campos = new Map<string, string>();
  if (!json) return campos;
  let valor: unknown;
  try { valor = JSON.parse(json); } catch { return campos; }
  achatar(valor, "", campos);
  return campos;
}
/** Só o que mudou. Em registro sem estado anterior, tudo o que foi gravado aparece como novo. */
export function compararRegistros(anterior: string | null, novo: string | null): Pick<RegistroAuditoria, "mudancas" | "mudancas_omitidas"> {
  const de = lerCampos(anterior), para = lerCampos(novo);
  // Dado pessoal fica igual nos dois lados depois de protegido: a mudança precisa ser vista antes da proteção.
  const pessoais = pessoaisAlterados(anterior, novo);
  const mudancas = [...new Set([...de.keys(), ...para.keys()])].filter((campo) => PESSOAL.test(campo) ? pessoais.has(campo) : de.get(campo) !== para.get(campo))
    .map((campo) => ({ campo, de: de.get(campo) ?? null, para: para.get(campo) ?? null }));
  return { mudancas: mudancas.slice(0, LIMITE_MUDANCAS), mudancas_omitidas: Math.max(0, mudancas.length - LIMITE_MUDANCAS) };
}
function pessoaisAlterados(anterior: string | null, novo: string | null): Set<string> {
  const ler = (json: string | null) => {
    const campos = new Map<string, string>();
    const percorrer = (valor: unknown, caminho: string): void => {
      if (valor === null || valor === undefined) return;
      if (PESSOAL.test(caminho)) campos.set(caminho, JSON.stringify(valor));
      else if (typeof valor === "object") for (const [chave, item] of Object.entries(valor)) percorrer(item, caminho ? `${caminho}.${chave}` : chave);
    };
    try { if (json) percorrer(JSON.parse(json), ""); } catch { /* Registro ilegível não tem o que comparar. */ }
    return campos;
  };
  const de = ler(anterior), para = ler(novo);
  return new Set([...de.keys(), ...para.keys()].filter((campo) => de.get(campo) !== para.get(campo)));
}

/** Nome do que foi alterado. Pessoa inscrita nunca aparece: só o código da equipe ou "Competidor". */
async function nomearAlvos(tx: Transacao, tenantId: string, registros: readonly Registro[]): Promise<Map<string, string>> {
  const nomes = new Map<string, string>();
  const ids = (entidade: string) => registros.filter(({ entidade_alvo }) => entidade_alvo === entidade).map(({ registro_id }) => registro_id);
  const guardar = (linhas: readonly { id: string; nome: string }[]) => { for (const { id, nome } of linhas) nomes.set(id, nome); };
  const volta = (linha: { numero: number; forca: string | null; modalidade: string }) => `${linha.modalidade}, ${linha.numero}ª volta${linha.forca ? `, Força ${linha.forca}` : ""}`;
  guardar(await tx.select({ id: modalidades.id, nome: modalidades.nome }).from(modalidades).where(and(eq(modalidades.tenant_id, tenantId), inArray(modalidades.id, ids("modalidades")))));
  guardar(await tx.select({ id: canchas.id, nome: canchas.nome }).from(canchas).where(and(eq(canchas.tenant_id, tenantId), inArray(canchas.id, ids("canchas")))));
  guardar(await tx.select({ id: usuarios.id, nome: usuarios.nome }).from(usuarios).where(and(eq(usuarios.tenant_id, tenantId), inArray(usuarios.id, ids("usuarios")))));
  guardar(await tx.select({ id: patrocinadores_midia.id, nome: patrocinadores_midia.nome_empresa }).from(patrocinadores_midia).where(and(eq(patrocinadores_midia.tenant_id, tenantId), inArray(patrocinadores_midia.id, ids("patrocinadores_midia")))));
  guardar(await tx.select({ id: entidades_tradicionalistas.id, nome: entidades_tradicionalistas.nome }).from(entidades_tradicionalistas).where(inArray(entidades_tradicionalistas.id, ids("entidades_tradicionalistas"))));
  guardar(await tx.select({ id: inscricoes.id, nome: inscricoes.codigo_formacao }).from(inscricoes).where(and(eq(inscricoes.tenant_id, tenantId), inArray(inscricoes.id, ids("inscricoes")))));
  guardar(await tx.select({ id: ordem_chamada.id, nome: inscricoes.codigo_formacao }).from(ordem_chamada).innerJoin(inscricoes, eq(inscricoes.id, ordem_chamada.inscricao_id)).where(and(eq(inscricoes.tenant_id, tenantId), inArray(ordem_chamada.id, ids("ordem_chamada")))));
  for (const linha of await tx.select({ id: voltas_baterias.id, numero: voltas_baterias.numero_volta, forca: voltas_baterias.forca, modalidade: modalidades.nome }).from(voltas_baterias)
    .innerJoin(modalidades, eq(modalidades.id, voltas_baterias.modalidade_id)).where(and(eq(voltas_baterias.tenant_id, tenantId), inArray(voltas_baterias.id, ids("voltas_baterias"))))) nomes.set(linha.id, volta(linha));
  for (const linha of await tx.select({ id: julgamentos.id, tentativa: julgamentos.numero_tentativa, codigo: inscricoes.codigo_formacao, numero: voltas_baterias.numero_volta, forca: voltas_baterias.forca, modalidade: modalidades.nome }).from(julgamentos)
    .innerJoin(inscricoes, eq(inscricoes.id, julgamentos.inscricao_id)).innerJoin(voltas_baterias, eq(voltas_baterias.id, julgamentos.volta_id)).innerJoin(modalidades, eq(modalidades.id, voltas_baterias.modalidade_id))
    .where(and(eq(julgamentos.tenant_id, tenantId), inArray(julgamentos.id, ids("julgamentos"))))) nomes.set(linha.id, `${linha.codigo}, armada ${linha.tentativa} (${volta(linha)})`);
  for (const id of ids("competidores")) nomes.set(id, "Competidor");
  return nomes;
}

export function registrarAuditoria(api: FastifyInstance, banco: Banco): void {
  const consultaSchema = z.strictObject({ antes: uuidV7Schema.optional(), grupo: grupoAuditoriaSchema.optional(), limite: z.coerce.number().int().min(1).max(100).default(40) });
  api.get("/api/v1/rodeios/:id/auditoria", async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params), consulta = consultaSchema.safeParse(request.query);
    if (!params.success || !consulta.success) return reply.code(422).send({ erro: "Confira o filtro da auditoria." });
    const sessao = await exigirSessao(banco, request, ["PATRAO", "DIRETOR_CAMPEIRO"], params.data.id);
    const { antes, grupo, limite } = consulta.data;
    const doRodeio = and(eq(audit_logs.tenant_id, sessao.tenantId), eq(audit_logs.rodeio_id, params.data.id));
    const dados = await banco.transaction(async (tx) => {
      const [corte] = antes ? await tx.select({ id: audit_logs.id, em: audit_logs.created_at }).from(audit_logs).where(and(doRodeio, eq(audit_logs.id, antes))) : [];
      if (antes && !corte) return null;
      // Um a mais que o pedido: é o que diz se existe outra página.
      const linhas = await tx.select({ registro: audit_logs, nome: usuarios.nome, papel: usuarios.role }).from(audit_logs).innerJoin(usuarios, eq(usuarios.id, audit_logs.usuario_id))
        .where(and(doRodeio, corte ? or(lt(audit_logs.created_at, corte.em), and(eq(audit_logs.created_at, corte.em), lt(audit_logs.id, corte.id))) : undefined,
          grupo ? inArray(audit_logs.acao, [...ACOES].flatMap(([acao, [doGrupo]]) => doGrupo === grupo ? [acao] : [])) : undefined))
        .orderBy(desc(audit_logs.created_at), desc(audit_logs.id)).limit(limite + 1);
      const pagina = linhas.slice(0, limite), alvos = await nomearAlvos(tx, sessao.tenantId, pagina.map(({ registro }) => registro));
      return {
        registros: pagina.map(({ registro, nome, papel }) => ({
          id: registro.id, em: registro.created_at, acao: registro.acao, titulo: ACOES.get(registro.acao)?.[1] ?? registro.acao, grupo: ACOES.get(registro.acao)?.[0] ?? null,
          alvo: alvos.get(registro.registro_id) ?? null, responsavel: nome, papel: papelEquipeSchema.safeParse(papel).data ?? null, com_pin: registro.pin_verificado === 1, motivo: registro.motivo, aparelho: registro.device_id,
          ...compararRegistros(registro.valor_anterior_json, registro.valor_novo_json),
        })),
        proximo: linhas.length > limite ? pagina.at(-1)?.registro.id ?? null : null,
      };
    });
    if (!dados) return reply.code(404).send({ erro: "Este ponto da auditoria não existe mais." });
    return reply.header("cache-control", "no-store").send(auditoriaRodeioSchema.parse(dados));
  });
}
