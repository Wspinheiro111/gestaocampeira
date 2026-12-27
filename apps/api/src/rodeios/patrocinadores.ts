import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { criarPatrocinadorSchema, editarPatrocinadorSchema, LIMITE_BANNER, LIMITE_LOGO, patrocinadorRodeioSchema } from "@gestao-campeira/contracts";
import type { PatrocinadorRodeio } from "@gestao-campeira/contracts";
import { patrocinadores_midia } from "@gestao-campeira/db";
import { enderecoPublico, versaoDaImagem } from "../midia/imagens.js";
import { auditar, campo, ErroCadastro, registrarMutacao, versaoDaLinha } from "./mutacao.js";
import type { Banco, Contexto, Leitor } from "./mutacao.js";

/** O cadastro inteiro vai para o Hub numa cópia só, com as imagens dentro. */
const MAXIMO_PATROCINADORES = 40;
type Linha = typeof patrocinadores_midia.$inferSelect;
type Escopo = { tenantId: string; rodeioId: string };
const doRodeio = ({ tenantId, rodeioId }: Escopo) => and(eq(patrocinadores_midia.rodeio_id, rodeioId), eq(patrocinadores_midia.tenant_id, tenantId));

function apresentar(linha: Linha): PatrocinadorRodeio {
  const { id, nome_empresa, cota, peso_rotacao, exibir_telao, exibir_overlay, exibir_mobile, valor_cota_centavos, ativo } = linha;
  return patrocinadorRodeioSchema.parse({ id, nome_empresa, cota, peso_rotacao, exibir_telao, exibir_overlay, exibir_mobile, valor_cota_centavos, ativo,
    logo: enderecoPublico(linha.logo_url, id, "logo"), banner: enderecoPublico(linha.banner_telao_url, id, "banner"), versao: versaoDaLinha(linha) });
}
/** Na auditoria e no recibo entra só a impressão da imagem: o arquivo inteiro pesaria em toda cópia do banco. */
function paraAuditoria(linha: Linha) {
  const { logo_url, banner_telao_url, tenant_id: _tenant, rodeio_id: _rodeio, ...dados } = linha;
  const resumir = (valor: string | null) => !valor ? null : valor.startsWith("data:") ? `imagem ${versaoDaImagem(valor)}` : valor;
  return { ...dados, logo: resumir(logo_url), banner: resumir(banner_telao_url) };
}
export async function listarPatrocinadores(banco: Leitor, escopo: Escopo): Promise<PatrocinadorRodeio[]> {
  const ordem = ["MASTER", "OURO", "PRATA", "APOIO"], linhas = await banco.select().from(patrocinadores_midia).where(doRodeio(escopo));
  return linhas.map(apresentar).sort((a, b) => b.ativo - a.ativo || ordem.indexOf(a.cota) - ordem.indexOf(b.cota) || b.peso_rotacao - a.peso_rotacao || a.nome_empresa.localeCompare(b.nome_empresa, "pt-BR"));
}

/** Sem o campo, fica a imagem gravada. O que a tela pública não aceitaria mostrar é recusado aqui, e não descoberto no telão. */
function conferirImagem(tipo: "logo" | "banner", enviada: string | null | undefined, gravada: string | null, id: string): string | null {
  if (enviada === undefined) return gravada;
  if (enviada !== null && !enderecoPublico(enviada, id, tipo)) throw campo(tipo, "Envie uma imagem PNG, JPEG ou WebP, ou um endereço que comece com https://.");
  return enviada;
}

const resultado = z.strictObject({ patrocinador: patrocinadorRodeioSchema });
const limite = LIMITE_LOGO + LIMITE_BANNER + 8 * 1024;
async function relerPatrocinador({ tx, alvoId, ...escopo }: Contexto): Promise<Linha> {
  const [linha] = await tx.select().from(patrocinadores_midia).where(and(eq(patrocinadores_midia.id, alvoId), doRodeio(escopo)));
  if (!linha) throw new ErroCadastro(404, "Patrocinador não encontrado.");
  return linha;
}

export function registrarPatrocinadores(api: FastifyInstance, banco: Banco): void {
  registrarMutacao(api, banco, { caminho: "patrocinadores", acao: "criar-patrocinador", codigo: 201, corpo: criarPatrocinadorSchema, resultado, limite,
    aplicar: async (contexto, { patrocinador, logo, banner }) => {
      const { tx, tenantId, rodeioId, alvoId } = contexto;
      const [total] = await tx.select({ total: sql<number>`count(*)` }).from(patrocinadores_midia).where(doRodeio(contexto));
      if (Number(total?.total ?? 0) >= MAXIMO_PATROCINADORES) throw new ErroCadastro(409, `O rodeio pode ter até ${MAXIMO_PATROCINADORES} patrocinadores cadastrados. Edite um que não esteja mais em uso.`);
      await tx.insert(patrocinadores_midia).values({ id: alvoId, tenant_id: tenantId, rodeio_id: rodeioId, ...patrocinador, logo_url: conferirImagem("logo", logo, null, alvoId) ?? "", banner_telao_url: conferirImagem("banner", banner, null, alvoId) });
      const gravado = await relerPatrocinador(contexto);
      await auditar(contexto, { entidade: "patrocinadores_midia", id: alvoId, acao: "CRIAR_PATROCINADOR", motivo: "Cadastro de patrocinador pela organização.", anterior: null, novo: paraAuditoria(gravado) });
      return { patrocinador: apresentar(gravado) };
    } });
  registrarMutacao(api, banco, { caminho: "patrocinadores/:alvoId/editar", acao: "editar-patrocinador", codigo: 200, corpo: editarPatrocinadorSchema, resultado, limite,
    aplicar: async (contexto, { patrocinador, logo, banner, versao_esperada }) => {
      const atual = await relerPatrocinador(contexto), { tx, alvoId } = contexto;
      if (versaoDaLinha(atual) !== versao_esperada) throw new ErroCadastro(409, "O patrocinador foi alterado por outra pessoa. Recarregue antes de salvar.");
      await tx.update(patrocinadores_midia).set({ ...patrocinador, logo_url: conferirImagem("logo", logo, atual.logo_url, alvoId) ?? "", banner_telao_url: conferirImagem("banner", banner, atual.banner_telao_url, alvoId) })
        .where(and(eq(patrocinadores_midia.id, alvoId), doRodeio(contexto)));
      const gravado = await relerPatrocinador(contexto);
      await auditar(contexto, { entidade: "patrocinadores_midia", id: alvoId, acao: "EDITAR_PATROCINADOR", motivo: "Edição de patrocinador pela organização.", anterior: paraAuditoria(atual), novo: paraAuditoria(gravado) });
      return { patrocinador: apresentar(gravado) };
    } });
}
