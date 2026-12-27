import { createHash } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { placarPortalSchema, retratoOverlaySchema, retratoTelaoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { canchas, hub_sync_receipts, modalidades, openDatabase, patrocinadores_midia, premiacoes_homologadas, rodeios, tenants, voltas_baterias } from "@gestao-campeira/db";
import { ErroApuracao } from "../cancha/apurar.js";
import { obterHomologacao } from "../voltas/evidencia.js";
import { configuracaoMidia } from "./configuracao.js";
import { lerImagemEmbutida, versaoDaImagem } from "./imagens.js";
import { lerCanchaPublica, lerCanchas, lerEquipes, lerPatrocinadores, lerRodeioPublico } from "./retrato.js";
import type { RetratoCancha, Servico, Transacao } from "./retrato.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
/** Sem aviso, a tela ainda se corrige sozinha neste prazo: cobre mudanças que não avisam, como uma inscrição nova na fila. */
const VALIDADE_MS = 1500;
const VALIDADE_PORTAL_MS = 3000;
const LINHAS_TELAO = 50, LINHAS_PORTAL = 30;
/** Todo o público do parque costuma sair pelo mesmo IP. As respostas vêm de memória; o limite só barra laço de repetição. */
const LIMITE_LAN = { config: { rateLimit: { max: 1200, timeWindow: "1 minute" } } };
const LIMITE_PORTAL = { config: { rateLimit: { max: 6000, timeWindow: "1 minute" } } };

type Guardado<T> = { valor: T; vence: number; versao: number };
/** Guarda a última leitura e junta pedidos simultâneos: dez telas abertas custam uma consulta. */
function criarMemoria<T>(limite: number) {
  const prontos = new Map<string, Guardado<T>>(), emCurso = new Map<string, Promise<T>>();
  return async (chave: string, versao: () => number, ler: () => Promise<{ valor: T; vence: number }>): Promise<T> => {
    const pronto = prontos.get(chave);
    if (pronto && pronto.vence > Date.now() && pronto.versao === versao()) return pronto.valor;
    const inicio = versao(), pedido = `${chave}:${inicio}`;
    const corrente = emCurso.get(pedido);
    if (corrente) return corrente;
    const leitura = ler().then(({ valor, vence }) => {
      if (prontos.size >= limite) prontos.clear();
      if (versao() === inicio) prontos.set(chave, { valor, vence, versao: inicio });
      return valor;
    }).finally(() => emCurso.delete(pedido));
    emCurso.set(pedido, leitura);
    return leitura;
  };
}
const vencimento = (validade: number, publicacoes: readonly (string | null)[]) => Math.min(Date.now() + validade, ...publicacoes.flatMap((quando) => quando ? [Date.parse(quando)] : []));

/** `gerado_em` muda a cada leitura e fica fora da etiqueta: sem novidade, o celular recebe 304 e não gasta franquia. */
function responder(request: FastifyRequest, reply: FastifyReply, { gerado_em, ...conteudo }: { gerado_em: string } & Record<string, unknown>) {
  const etag = `W/"${createHash("sha256").update(JSON.stringify(conteudo)).digest("base64url").slice(0, 27)}"`;
  reply.header("cache-control", "no-cache").header("etag", etag);
  return request.headers["if-none-match"] === etag ? reply.code(304).send() : reply.send({ gerado_em, ...conteudo });
}

export function registrarMidia(api: FastifyInstance, banco: Banco, servico: Servico): void {
  type LeituraCancha = Awaited<ReturnType<typeof consultarCancha>>;
  const lembrarCancha = criarMemoria<LeituraCancha>(200);
  const paramsSchema = z.strictObject({ rodeioId: uuidV7Schema, canchaId: uuidV7Schema });

  async function consultarCancha(rodeioId: string, canchaId: string) {
    return banco.transaction(async (tx) => {
      const agora = new Date().toISOString();
      const publico = await lerRodeioPublico(tx, { id: rodeioId });
      const [cancha] = publico ? await tx.select().from(canchas).where(and(eq(canchas.id, canchaId), eq(canchas.rodeio_id, rodeioId), eq(canchas.tenant_id, publico.rodeio.tenant_id), eq(canchas.ativa, 1))) : [];
      if (!publico || !cancha) return null;
      const config = configuracaoMidia(publico.rodeio.config_midia_json);
      return { gerado_em: agora, rodeio: publico.publico, cancha: { id: cancha.id, nome: cancha.nome, codigo: cancha.codigo }, intervalo_rotacao_segundos: config.intervaloRotacaoSegundos,
        retrato: await lerCanchaPublica(tx, servico, publico.rodeio, cancha, agora), telao: await lerPatrocinadores(tx, publico.rodeio, "exibir_telao"),
        overlay: config.mostrarPatrocinadoresOverlay ? await lerPatrocinadores(tx, publico.rodeio, "exibir_overlay") : [] };
    });
  }
  async function lerCancha(request: FastifyRequest) {
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) return null;
    const { rodeioId, canchaId } = params.data;
    return lembrarCancha(`${rodeioId}:${canchaId}`, () => api.midia.versao(canchaId), async () => {
      const valor = await consultarCancha(rodeioId, canchaId);
      return { valor, vence: valor ? vencimento(VALIDADE_MS, [valor.retrato.proxima_publicacao]) : 0 };
    });
  }
  const naoEncontrada = { erro: "Cancha não encontrada neste rodeio." };
  const emConferencia = (reply: FastifyReply, erro: unknown) => {
    if (erro instanceof ErroApuracao) return reply.header("cache-control", "no-store").code(409).send({ erro: "Placar em conferência. Os resultados voltam assim que a mesa conferir a volta." });
    throw erro;
  };

  api.get("/api/v1/overlay/:rodeioId/:canchaId", LIMITE_LAN, async (request, reply) => {
    try {
      const lido = await lerCancha(request);
      if (!lido) return reply.code(404).send(naoEncontrada);
      const { retrato: { volta, brete, ultimas, campeas }, overlay, gerado_em, rodeio, cancha, intervalo_rotacao_segundos } = lido;
      return responder(request, reply, retratoOverlaySchema.parse({ gerado_em, rodeio, cancha, intervalo_rotacao_segundos, volta, brete, ultimas, campeas, patrocinadores: overlay }));
    } catch (erro) { return emConferencia(reply, erro); }
  });

  api.get("/api/v1/telao/:rodeioId/:canchaId", LIMITE_LAN, async (request, reply) => {
    try {
      const lido = await lerCancha(request);
      if (!lido) return reply.code(404).send(naoEncontrada);
      const { retrato: { volta, brete, ultimas, campeas, proximas, classificacao }, telao, gerado_em, rodeio, cancha, intervalo_rotacao_segundos } = lido;
      return responder(request, reply, retratoTelaoSchema.parse({ gerado_em, rodeio, cancha, intervalo_rotacao_segundos, volta, brete, ultimas, campeas, proximas,
        classificacao: classificacao.slice(0, LINHAS_TELAO), total_na_classificacao: classificacao.length, patrocinadores: telao }));
    } catch (erro) { return emConferencia(reply, erro); }
  });

  // Vale também para rodeio em rascunho: é a imagem que o próprio painel mostra depois de enviar.
  api.get("/api/v1/midia/patrocinadores/:id/:tipo", LIMITE_LAN, async (request, reply) => {
    const params = z.strictObject({ id: uuidV7Schema, tipo: z.enum(["logo", "banner"]) }).safeParse(request.params);
    const [linha] = params.success ? await banco.select({ item: patrocinadores_midia }).from(patrocinadores_midia).innerJoin(tenants, eq(tenants.id, patrocinadores_midia.tenant_id))
      .where(and(eq(patrocinadores_midia.id, params.data.id), eq(patrocinadores_midia.ativo, 1), eq(tenants.ativo, 1))) : [];
    const valor = !linha || !params.success ? null : params.data.tipo === "logo" ? linha.item.logo_url : linha.item.banner_telao_url;
    const imagem = valor ? lerImagemEmbutida(valor) : null;
    if (!valor || !imagem) return reply.code(404).send({ erro: "Imagem não encontrada." });
    // O endereço muda junto com a imagem, então quem pediu a versão certa pode guardá-la.
    const consulta = z.object({ v: z.string() }).safeParse(request.query);
    return reply.header("cache-control", consulta.success && consulta.data.v === versaoDaImagem(valor) ? "public, max-age=31536000, immutable" : "no-cache").header("x-content-type-options", "nosniff")
      .header("cross-origin-resource-policy", "cross-origin").type(imagem.tipo).send(imagem.bytes);
  });

  if (servico === "HUB") return;
  type Portal = Awaited<ReturnType<typeof consultarPortal>>;
  const lembrarPortal = criarMemoria<Portal>(200);

  async function consultarPortal(slug: string) {
    return banco.transaction(async (tx) => {
      const agora = new Date().toISOString();
      const publico = await lerRodeioPublico(tx, { slug });
      if (!publico) return null;
      const [ultimo] = await tx.select({ quando: hub_sync_receipts.received_at }).from(hub_sync_receipts).where(eq(hub_sync_receipts.rodeio_id, publico.rodeio.id)).orderBy(desc(hub_sync_receipts.received_at)).limit(1);
      const telas: Array<{ cancha: { id: string; nome: string; codigo: string }; retrato: RetratoCancha | null }> = [];
      for (const cancha of await lerCanchas(tx, publico.rodeio)) {
        const dados = { id: cancha.id, nome: cancha.nome, codigo: cancha.codigo };
        // Uma cancha em conferência não tira as outras do ar.
        try { telas.push({ cancha: dados, retrato: await lerCanchaPublica(tx, servico, publico.rodeio, cancha, agora) }); }
        catch (erro) { if (!(erro instanceof ErroApuracao)) throw erro; telas.push({ cancha: dados, retrato: null }); }
      }
      return { gerado_em: agora, dados_ate: ultimo?.quando ?? null, rodeio: publico.publico, telas, resultados: await lerResultados(tx, publico.rodeio), patrocinadores: await lerPatrocinadores(tx, publico.rodeio, "exibir_mobile") };
    });
  }

  api.get("/api/v1/publico/rodeios/:slug/placar", LIMITE_PORTAL, async (request, reply) => {
    const params = z.strictObject({ slug: z.string().min(1).max(120) }).safeParse(request.params);
    const consulta = z.strictObject({ cancha: uuidV7Schema.optional() }).safeParse(request.query);
    if (!params.success || !consulta.success) return reply.code(422).send({ erro: "Confira o endereço do rodeio." });
    const { slug } = params.data;
    const lido = await lembrarPortal(slug, () => 0, async () => {
      const valor = await consultarPortal(slug);
      return { valor, vence: valor ? vencimento(VALIDADE_PORTAL_MS, valor.telas.map(({ retrato }) => retrato?.proxima_publicacao ?? null)) : 0 };
    });
    if (!lido) return reply.code(404).send({ erro: "Rodeio não encontrado." });
    const { telas, ...base } = lido;
    // A lista inteira só vai para quem pede uma cancha, uma vez: repeti-la a cada atualização gastaria a franquia de todos os celulares.
    const canchasDoPortal = telas.filter(({ cancha }) => !consulta.data.cancha || cancha.id === consulta.data.cancha).map(({ cancha, retrato }) => ({ cancha, volta: retrato?.volta ?? null, brete: retrato?.brete ?? null, proximas: retrato?.proximas ?? [],
      classificacao: consulta.data.cancha ? retrato?.classificacao ?? [] : retrato?.classificacao.slice(0, LINHAS_PORTAL) ?? [], total_na_classificacao: retrato?.classificacao.length ?? 0, em_conferencia: retrato === null }));
    return responder(request, reply, placarPortalSchema.parse({ ...base, canchas: canchasDoPortal }));
  });
}

/** Resultado final por disputa: os prêmios assinados e, onde ainda não há prêmio, a campeã homologada. Valores não são públicos. */
async function lerResultados(tx: Transacao, rodeio: typeof rodeios.$inferSelect) {
  const premios = await tx.select({ premio: premiacoes_homologadas, modalidade: modalidades.nome, exibicao: modalidades.ordem_exibicao }).from(premiacoes_homologadas).innerJoin(modalidades, eq(modalidades.id, premiacoes_homologadas.modalidade_id))
    .where(and(eq(premiacoes_homologadas.rodeio_id, rodeio.id), eq(premiacoes_homologadas.tenant_id, rodeio.tenant_id), eq(modalidades.rodeio_id, rodeio.id)));
  const itens = premios.map(({ premio, modalidade, exibicao }) => ({ modalidade_id: premio.modalidade_id, modalidade, forca: premio.forca, colocacao: premio.colocacao, acordo_racha: premio.por_acordo_racha === 1, inscricao_id: premio.inscricao_id, exibicao }));
  const encerradas = await tx.select({ volta: voltas_baterias, modalidade: modalidades.nome, exibicao: modalidades.ordem_exibicao }).from(voltas_baterias).innerJoin(modalidades, eq(modalidades.id, voltas_baterias.modalidade_id))
    .where(and(eq(modalidades.rodeio_id, rodeio.id), eq(voltas_baterias.tenant_id, rodeio.tenant_id), eq(voltas_baterias.status, "HOMOLOGADA"), eq(voltas_baterias.encerrado_por_acordo_racha, 0)));
  for (const { volta, modalidade, exibicao } of encerradas) {
    if (itens.some((item) => item.modalidade_id === volta.modalidade_id && item.forca === volta.forca && item.colocacao === 1)) continue;
    const evidencia = await obterHomologacao(tx, volta, rodeio.id);
    let bruto: unknown = null;
    try { bruto = JSON.parse(evidencia?.valor_novo_json ?? "null"); } catch { continue; }
    const assinado = z.object({ campeao_inscricao_id: uuidV7Schema }).safeParse(bruto);
    if (assinado.success) itens.push({ modalidade_id: volta.modalidade_id, modalidade, forca: volta.forca, colocacao: 1, acordo_racha: false, inscricao_id: assinado.data.campeao_inscricao_id, exibicao });
  }
  const equipes = await lerEquipes(tx, rodeio, [...new Set(itens.map(({ inscricao_id }) => inscricao_id))]);
  return itens.sort((a, b) => a.exibicao - b.exibicao || a.modalidade.localeCompare(b.modalidade) || (a.forca ?? "").localeCompare(b.forca ?? "") || a.colocacao - b.colocacao || (a.inscricao_id < b.inscricao_id ? -1 : 1))
    .flatMap(({ inscricao_id, exibicao: _exibicao, ...item }) => { const equipe = equipes.get(inscricao_id); return equipe ? [{ ...item, equipe }] : []; });
}
