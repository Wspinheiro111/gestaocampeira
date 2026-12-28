import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, gt, inArray, isNotNull, isNull } from "drizzle-orm";
import { createSelectSchema } from "drizzle-zod";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { entradas_hub, entradas_hub_cursores, hub_authorities, inscricoes, lacadores_entidade, ligacoes_gestaoctg, openDatabase, pre_inscricoes_fila, rodeios, transacoes_financeiras } from "@gestao-campeira/db";
import { repetirTransacao } from "../db/transacao.js";
import type { Transacao } from "../inscricoes/equipe.js";
import { aplicarEquipe, equipeDaNuvemSchema, marcaConhecida, montarEquipe } from "./equipe-parque.js";
import type { MemoriaDeEquipe } from "./equipe-parque.js";
import { avisoDeTroca, trocaDe, trocaNaRecusa } from "./troca-registro.js";
import type { AvisoDeTroca, Troca } from "./troca-registro.js";
import type { CredenciaisHub } from "./credenciais.js";

/*
 * Depois que o Hub assume o rodeio, só duas coisas ainda nascem na nuvem: o código de pré-fila e o dinheiro recebido online.
 * A nuvem anota cada uma em um diário numerado e o Hub lê a partir do último número que já aplicou. Cada leitura traz o estado atual do registro,
 * então repetir uma leitura não muda nada e perder a conexão no meio não perde nada.
 */
type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Anotacao = { tenant_id: string; rodeio_id: string; tipo: "PRE_FILA" | "PAGAMENTO"; registro_id: string; criado_em: string };
export const LOTE_ENTRADAS = 50;
const seq = z.number().int().positive().safe();
/*
 * O computador do parque não muda de versão com rodeio em andamento, e a nuvem pode mudar. Por isso o que ele ainda não conhece é deixado de lado, em vez de parar
 * a leitura: ele não teria onde guardar. O que falta, ou um tipo de entrada novo, continua sendo erro.
 */
const entradaSchema = z.discriminatedUnion("tipo", [
  // Nula quando o código já foi usado ou venceu: o Hub só precisa avançar.
  z.object({ seq, tipo: z.literal("PRE_FILA"), prefila: createSelectSchema(pre_inscricoes_fila).nullable() }),
  z.object({ seq, tipo: z.literal("PAGAMENTO"), inscricao_id: uuidV7Schema, transacoes: z.array(createSelectSchema(transacoes_financeiras)).min(1) }),
]);
const loteSchema = z.object({ entradas: z.array(entradaSchema).max(LOTE_ENTRADAS), /** O patrão continua autorizando a cópia do quadro social, aqui e no GestãoCTG. Sem isso, o Hub apaga a dele. */ quadro_social: z.boolean(),
  /** Só vem quando mudou, e só para o computador que perguntou por ela. */ equipe: equipeDaNuvemSchema.optional() });
type Lote = z.infer<typeof loteSchema>;
/** Definitivo quando repetir a leitura não resolve e alguém precisa olhar. */
export class ErroEntradas extends Error {
  constructor(mensagem: string, readonly definitivo = true) { super(mensagem); }
}
/** A nuvem respondeu que a direção pôs outro computador no lugar deste. */
export class ErroHubTrocado extends ErroEntradas {
  constructor(readonly troca: Troca) { super("A direção trocou este computador por outro. Ele não recebe nem envia mais nada."); }
}
/** Recusa da nuvem que não passa sozinha. Excesso de pedidos, demora e falha interna passam. */
export const recusaDefinitiva = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 429;

/** Deve rodar na mesma transação que grava o registro, senão o Hub poderia nunca saber dele. */
export async function anotarEntrada(tx: Transacao, anotacao: Anotacao): Promise<void> {
  await tx.insert(entradas_hub).values(anotacao);
}

export function registrarEntradas(api: FastifyInstance, banco: Banco, credenciais: CredenciaisHub): void {
  api.get("/api/v1/sync/entradas/:rodeioId", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!credenciais.configurada) return reply.code(503).send({ erro: "Sincronização do Hub não configurada." });
    const credencial = await credenciais.porToken(request);
    if (!credencial) return reply.code(401).send({ erro: "Credencial de sincronização inválida." });
    const params = z.strictObject({ rodeioId: uuidV7Schema }).safeParse(request.params);
    const consulta = z.strictObject({ desde: z.coerce.number().int().nonnegative().safe() }).safeParse(request.query);
    const hub = uuidV7Schema.safeParse(request.headers["x-hub-device-id"]), marca = z.string().min(1).max(64).optional().safeParse(request.headers["x-equipe-marca"]);
    if (!params.success || !consulta.success || !hub.success || !marca.success) return reply.code(422).send({ erro: "Confira o rodeio, o Hub e a posição de leitura." });
    const { rodeioId } = params.data;
    const lote = await banco.transaction(async (tx): Promise<Lote | AvisoDeTroca | null> => {
      const troca = await trocaDe(tx, credencial.tenantId, hub.data);
      if (troca) return avisoDeTroca(troca);
      const [autoridade] = await tx.select().from(hub_authorities).where(and(eq(hub_authorities.rodeio_id, rodeioId), eq(hub_authorities.tenant_id, credencial.tenantId), eq(hub_authorities.device_id, hub.data)));
      if (!autoridade) return null;
      const anotadas = await tx.select().from(entradas_hub).where(and(eq(entradas_hub.rodeio_id, rodeioId), eq(entradas_hub.tenant_id, credencial.tenantId), gt(entradas_hub.seq, consulta.data.desde))).orderBy(asc(entradas_hub.seq)).limit(LOTE_ENTRADAS);
      const idsDe = (tipo: Anotacao["tipo"]) => [...new Set(anotadas.flatMap((item) => item.tipo === tipo ? [item.registro_id] : []))];
      const codigos = idsDe("PRE_FILA"), pagas = idsDe("PAGAMENTO"), agora = new Date().toISOString();
      const prefilas = codigos.length ? await tx.select().from(pre_inscricoes_fila).where(and(inArray(pre_inscricoes_fila.id, codigos), eq(pre_inscricoes_fila.status, "AGUARDANDO_BALCAO"), gt(pre_inscricoes_fila.expira_em, agora))) : [];
      const transacoes = pagas.length ? await tx.select().from(transacoes_financeiras).where(and(inArray(transacoes_financeiras.inscricao_id, pagas), eq(transacoes_financeiras.origem, "ONLINE"))).orderBy(asc(transacoes_financeiras.created_at), asc(transacoes_financeiras.id)) : [];
      const [quadro] = await tx.select({ tenant_id: ligacoes_gestaoctg.tenant_id }).from(ligacoes_gestaoctg).where(and(eq(ligacoes_gestaoctg.tenant_id, credencial.tenantId), isNotNull(ligacoes_gestaoctg.lacadores_autorizado_em), isNull(ligacoes_gestaoctg.lacadores_recusado_em)));
      const equipe = marca.data ? await montarEquipe(tx, credencial.tenantId, hub.data, marca.data) : null;
      return { ...(equipe ? { equipe } : {}), quadro_social: quadro !== undefined, entradas: anotadas.map((item) => item.tipo === "PRE_FILA" ? { seq: item.seq, tipo: "PRE_FILA", prefila: prefilas.find(({ id }) => id === item.registro_id) ?? null }
        : { seq: item.seq, tipo: "PAGAMENTO", inscricao_id: item.registro_id, transacoes: transacoes.filter(({ inscricao_id }) => inscricao_id === item.registro_id) }) };
    });
    if (!lote) return reply.code(403).send({ erro: "Hub sem autoridade para este rodeio." });
    if ("codigo" in lote) return reply.code(403).send(lote);
    return reply.header("cache-control", "no-store").send(lote);
  });
}

export async function aplicarPagamento(tx: Transacao, escopo: { tenant_id: string; rodeio_id: string }, inscricaoId: string, recebida: typeof transacoes_financeiras.$inferSelect): Promise<void> {
  if (recebida.tenant_id !== escopo.tenant_id || recebida.rodeio_id !== escopo.rodeio_id || recebida.inscricao_id !== inscricaoId || recebida.origem !== "ONLINE" || recebida.sessao_caixa_id !== null) throw new ErroEntradas("Pagamento fora do rodeio ou da inscrição.");
  const [atual] = await tx.select().from(transacoes_financeiras).where(eq(transacoes_financeiras.id, recebida.id));
  if (!atual) { await tx.insert(transacoes_financeiras).values(recebida); return; }
  const { status, taxa_plataforma_centavos, taxa_gateway_centavos, valor_liquido_ctg_centavos, gateway_payment_id, disponivel_em, estornado_centavos, estornado_entidade_centavos } = recebida;
  const mudancas = { status, taxa_plataforma_centavos, taxa_gateway_centavos, valor_liquido_ctg_centavos, gateway_payment_id, disponivel_em, estornado_centavos, estornado_entidade_centavos };
  if (!isDeepStrictEqual({ ...atual, ...mudancas }, recebida)) throw new ErroEntradas("O pagamento recebido diverge do lançamento que o Hub já tinha.");
  if (!isDeepStrictEqual(atual, recebida)) await tx.update(transacoes_financeiras).set(mudancas).where(eq(transacoes_financeiras.id, atual.id));
}

/** Grava o que chegou sem decidir nada: um pagamento novo não põe equipe na prova, só aparece para a secretaria resolver. */
async function aplicarEntradas(tx: Transacao, escopo: { tenant_id: string; rodeio_id: string }, { entradas }: Lote, desde: number): Promise<void> {
  let ultima = desde;
  for (const entrada of entradas) {
    if (entrada.seq <= ultima) throw new ErroEntradas("A nuvem devolveu entradas fora de ordem.");
    ultima = entrada.seq;
    if (entrada.tipo === "PAGAMENTO") {
      const [inscricao] = await tx.select({ id: inscricoes.id }).from(inscricoes).where(and(eq(inscricoes.id, entrada.inscricao_id), eq(inscricoes.tenant_id, escopo.tenant_id), eq(inscricoes.rodeio_id, escopo.rodeio_id)));
      if (!inscricao) throw new ErroEntradas("Chegou pagamento de uma inscrição que o Hub não conhece.");
      for (const transacao of entrada.transacoes) await aplicarPagamento(tx, escopo, inscricao.id, transacao);
    } else if (entrada.prefila) {
      const { prefila } = entrada;
      if (prefila.tenant_id !== escopo.tenant_id || prefila.rodeio_id !== escopo.rodeio_id || prefila.status !== "AGUARDANDO_BALCAO" || prefila.inscricao_gerada_id !== null) throw new ErroEntradas("Pré-fila fora do rodeio ou já usada.");
      // Presente no Hub, vale o Hub: ele pode ter resgatado o código e a nuvem ainda não saber.
      const [atual] = await tx.select({ id: pre_inscricoes_fila.id }).from(pre_inscricoes_fila).where(eq(pre_inscricoes_fila.id, prefila.id));
      if (!atual) await tx.insert(pre_inscricoes_fila).values(prefila);
    }
  }
  const posicao = { seq: ultima, atualizado_em: new Date().toISOString() };
  if (!desde) { await tx.insert(entradas_hub_cursores).values({ rodeio_id: escopo.rodeio_id, ...posicao }); return; }
  const avancou = await tx.update(entradas_hub_cursores).set(posicao).where(and(eq(entradas_hub_cursores.rodeio_id, escopo.rodeio_id), eq(entradas_hub_cursores.seq, desde))).returning({ seq: entradas_hub_cursores.seq });
  if (!avancou.length) throw new ErroEntradas("Outra leitura já avançou o cursor deste rodeio.");
}

/** A autorização acabou depois que o rodeio veio para cá. Quem já foi inscrito continua: aquele cadastro é do rodeio. */
async function apagarQuadroSocial(banco: Banco, tenantId: string): Promise<void> {
  const [ainda] = await banco.select({ cpf: lacadores_entidade.cpf }).from(lacadores_entidade).where(eq(lacadores_entidade.tenant_id, tenantId)).limit(1);
  if (ainda) await repetirTransacao(() => banco.delete(lacadores_entidade).where(eq(lacadores_entidade.tenant_id, tenantId)));
}

/** Lado do Hub: busca e aplica tudo o que falta de cada rodeio em andamento. `leituras` diz quantas vezes a nuvem respondeu. Quem lembra de `equipes` entre as chamadas só recebe a equipe quando ela muda. */
export async function receberEntradas(banco: Banco, { equipes = new Map(), ...nuvem }: { cloudApiUrl: string; token: string; hubDeviceId: string; sinal: AbortSignal; equipes?: MemoriaDeEquipe }): Promise<{ entradas: number; leituras: number }> {
  let entradas = 0, leituras = 0;
  for (const { id: rodeio_id, tenant_id } of await banco.select({ id: rodeios.id, tenant_id: rodeios.tenant_id }).from(rodeios).where(eq(rodeios.status, "EM_ANDAMENTO"))) {
    for (let cheio = true; cheio && !nuvem.sinal.aborted;) {
      const [cursor] = await banco.select({ seq: entradas_hub_cursores.seq }).from(entradas_hub_cursores).where(eq(entradas_hub_cursores.rodeio_id, rodeio_id));
      const desde = cursor?.seq ?? 0;
      const resposta = await fetch(new URL(`/api/v1/sync/entradas/${rodeio_id}?desde=${desde}`, nuvem.cloudApiUrl), {
        headers: { authorization: `Bearer ${nuvem.token}`, "x-hub-device-id": nuvem.hubDeviceId, "x-equipe-marca": await marcaConhecida(banco, tenant_id, equipes) }, redirect: "error", signal: AbortSignal.any([nuvem.sinal, AbortSignal.timeout(10_000)]) });
      if (!resposta.ok) {
        const troca = await trocaNaRecusa(resposta, nuvem.hubDeviceId);
        if (troca) throw new ErroHubTrocado(troca);
        throw new ErroEntradas(`A nuvem recusou a leitura de entradas (HTTP ${resposta.status}).`, recusaDefinitiva(resposta.status));
      }
      const lote = loteSchema.parse(await resposta.json());
      const { equipe } = lote;
      if (equipe) {
        // Em transação própria e antes do resto: um pagamento que não entra não pode segurar o corte de um acesso.
        const local = await repetirTransacao(() => banco.transaction((tx) => aplicarEquipe(tx, { tenant_id, rodeio_id }, equipe)));
        if (local) equipes.set(tenant_id, { marca: equipe.marca, local }); else equipes.delete(tenant_id);
      }
      if (!lote.quadro_social) await apagarQuadroSocial(banco, tenant_id);
      if (lote.entradas.length) await repetirTransacao(() => banco.transaction((tx) => aplicarEntradas(tx, { tenant_id, rodeio_id }, lote, desde)));
      entradas += lote.entradas.length;
      leituras++;
      cheio = lote.entradas.length === LOTE_ENTRADAS;
    }
  }
  return { entradas, leituras };
}
