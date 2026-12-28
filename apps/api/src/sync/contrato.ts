import { getTableColumns } from "drizzle-orm";
import { createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import {
  audit_logs, canchas, categorias, competidores, creditos_competidores, entidades_tradicionalistas, homologacao_pin, inscricao_membros, inscricoes, lacadores_entidade,
  modalidades, patrocinadores_midia, preflight_checklists, pre_inscricoes_fila,
  rodeios, tenants, transacoes_financeiras, usuarios,
} from "@gestao-campeira/db";

/** De que tabela sai cada parte da carga. */
export const TABELAS_DA_CARGA = {
  tenant: tenants, rodeio: rodeios, usuarios, entidades: entidades_tradicionalistas, competidores, preflight: preflight_checklists, auditorias: audit_logs, autorizacoes: homologacao_pin,
  canchas, modalidades, categorias, prefila: pre_inscricoes_fila, inscricoes, membros: inscricao_membros, pagamentos: transacoes_financeiras, creditos: creditos_competidores,
  origens_creditos: rodeios, patrocinadores: patrocinadores_midia, lacadores: lacadores_entidade,
};

export const snapshotSchema = z.strictObject({
  versao: z.literal(1),
  gerado_em: z.iso.datetime(),
  tenant: createSelectSchema(tenants).strict(),
  rodeio: createSelectSchema(rodeios).strict(),
  usuarios: z.array(createSelectSchema(usuarios).strict()),
  entidades: z.array(createSelectSchema(entidades_tradicionalistas).strict()),
  competidores: z.array(createSelectSchema(competidores).strict()),
  preflight: createSelectSchema(preflight_checklists).strict().nullable(),
  auditorias: z.array(createSelectSchema(audit_logs).strict()),
  autorizacoes: z.array(createSelectSchema(homologacao_pin).strict()),
  canchas: z.array(createSelectSchema(canchas).strict()),
  modalidades: z.array(createSelectSchema(modalidades).strict()),
  categorias: z.array(createSelectSchema(categorias).strict()),
  prefila: z.array(createSelectSchema(pre_inscricoes_fila).strict()),
  inscricoes: z.array(createSelectSchema(inscricoes).strict()),
  membros: z.array(createSelectSchema(inscricao_membros).strict()),
  pagamentos: z.array(createSelectSchema(transacoes_financeiras).strict()),
  creditos: z.array(createSelectSchema(creditos_competidores).strict()),
  origens_creditos: z.array(createSelectSchema(rodeios).strict()),
  patrocinadores: z.array(createSelectSchema(patrocinadores_midia).strict()),
  // Quadro social para o balcão completar. As cargas guardadas antes da ligação com o GestãoCTG não têm esta lista.
  lacadores: z.array(createSelectSchema(lacadores_entidade).strict()).default([]),
}).superRefine((snapshot, ctx) => {
  const tenantId = snapshot.tenant.id;
  const rodeioId = snapshot.rodeio.id;
  const erro = () => ctx.addIssue({ code: "custom", message: "Snapshot contém dados fora do rodeio ou da entidade." });
  if (snapshot.rodeio.tenant_id !== tenantId || snapshot.tenant.ativo !== 1 || snapshot.rodeio.status !== "EM_ANDAMENTO") erro();
  const pre = snapshot.preflight;
  const preVooAprovado = pre?.tenant_id === tenantId && pre.rodeio_id === rodeioId && pre.aprovado === 1
    && snapshot.rodeio.preflight_aprovado_em !== null && pre.check_banco_wal_ok === 1 && pre.check_https_lan_ok === 1
    && pre.check_impressora_ok === 1 && pre.check_tablet_jurado_ok === 1 && pre.check_ensaio_5_armadas_ok === 1
    && pre.check_contingencia_pdf_ok === 1;
  const excecaoAuditada = snapshot.autorizacoes.some((autor) => autor.acao === "OVERRIDE_PREFLIGHT" && autor.volta_id === null
    && snapshot.auditorias.some((audit) => audit.id === autor.audit_log_id && audit.acao === "OVERRIDE_PREFLIGHT"
      && audit.pin_verificado === 1 && audit.usuario_id === autor.usuario_id && audit.registro_id === rodeioId));
  if (!preVooAprovado && !excecaoAuditada) erro();
  if (snapshot.usuarios.some((row) => row.tenant_id !== tenantId) || snapshot.lacadores.some((row) => row.tenant_id !== tenantId)) erro();
  for (const rows of [snapshot.canchas, snapshot.modalidades, snapshot.prefila, snapshot.inscricoes, snapshot.pagamentos, snapshot.patrocinadores, snapshot.auditorias, snapshot.autorizacoes]) {
    if (rows.some((row) => row.tenant_id !== tenantId || row.rodeio_id !== rodeioId)) erro();
  }
  const pessoas = new Set(snapshot.competidores.map(({ id }) => id)), origens = new Set(snapshot.origens_creditos.map(({ id }) => id));
  if (snapshot.origens_creditos.some((row) => row.tenant_id !== tenantId || row.id === rodeioId)
    || snapshot.creditos.some((row) => row.tenant_id !== tenantId || row.reservado_rodeio_id !== rodeioId || row.utilizado !== 0 || !pessoas.has(row.competidor_id) || !origens.has(row.rodeio_origem_id))) erro();
  const idsModalidades = new Set(snapshot.modalidades.map(({ id }) => id));
  const idsInscricoes = new Set(snapshot.inscricoes.map(({ id }) => id));
  if (snapshot.categorias.some((row) => !idsModalidades.has(row.modalidade_id))
    || snapshot.membros.some((row) => !idsInscricoes.has(row.inscricao_id))
    || snapshot.inscricoes.some((row) => !idsModalidades.has(row.modalidade_id) || row.codigo_formacao.startsWith("SEC-"))
    || snapshot.pagamentos.some((row) => row.origem === "SECRETARIA" || row.sessao_caixa_id !== null)) erro();
});
export type SnapshotRodeio = z.infer<typeof snapshotSchema>;
/** O caso comum é o reserva instalado dias antes, com a nuvem atualizada desde então. Sem rodeio nele, atualizar é seguro e resolve. */
export const ERRO_DE_LEITURA = "Este computador não conseguiu ler o rodeio que a nuvem mandou, e nada foi gravado. Atualize o programa dele (sudo campeira atualizar) e tente de novo. Se continuar, procure o suporte.";

const linhasSchema = z.array(z.record(z.string(), z.unknown()));

/**
 * A nuvem pode ser atualizada com o rodeio em andamento, e a carga dele continua como a versão anterior a escreveu. Coluna criada depois ganha aqui o mesmo valor
 * que a migração deu às linhas que já existiam: o padrão da tabela, ou nulo. Só conta como coluna nova a que falta em todas as linhas; faltando em algumas, a cópia está estragada.
 * Migração que preencha linhas antigas com outro valor, ou que mude o sentido de uma coluna, precisa de `versao` nova e de leitura própria.
 */
function comColunasNovas(carga: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const completa = { ...carga };
  for (const [parte, tabela] of Object.entries(TABELAS_DA_CARGA)) {
    const conteudo = carga[parte], lista = linhasSchema.safeParse(Array.isArray(conteudo) ? conteudo : [conteudo]);
    if (!lista.success || !lista.data.length) continue;
    const novas = Object.fromEntries(Object.entries(getTableColumns(tabela)).filter(([coluna]) => lista.data.every((linha) => !(coluna in linha)))
      .filter(([, { notNull, hasDefault }]) => hasDefault || !notNull).map(([coluna, { default: padrao }]) => [coluna, padrao ?? null]));
    const linhas = lista.data.map((linha) => ({ ...linha, ...novas }));
    completa[parte] = Array.isArray(conteudo) ? linhas : linhas[0];
  }
  return completa;
}

/** Lê a carga guardada, desta versão ou de uma anterior, sem alterar o que está no banco. Nulo quando não dá para ler: quem chama precisa dizer isso à pessoa. */
export function lerCargaGuardada(snapshot_json: string): SnapshotRodeio | null {
  const texto = z.string().transform((valor, ctx): unknown => {
    try { return JSON.parse(valor); }
    catch { ctx.addIssue({ code: "custom", message: "Carga cortada." }); return z.NEVER; }
  });
  const carga = texto.pipe(z.record(z.string(), z.unknown())).transform(comColunasNovas).pipe(snapshotSchema).safeParse(snapshot_json);
  return carga.success ? carga.data : null;
}
