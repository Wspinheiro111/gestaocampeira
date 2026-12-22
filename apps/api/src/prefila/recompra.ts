import { createHash } from "node:crypto";
import { and, desc, eq, gt, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { recompraPublicaRespostaSchema, recompraPublicaSchema, TERMO_INSCRICAO } from "@gestao-campeira/contracts";
import { competidores, inscricao_membros, inscricoes, mutation_receipts, openDatabase, pre_inscricoes_fila, rodeios, tenants } from "@gestao-campeira/db";
import { repetirTransacao } from "../db/transacao.js";
import { integrantesDe, planejarInscricao } from "../inscricoes/balcao.js";
import { membroDoCadastro } from "../inscricoes/cadastro-balcao.js";
import { ErroInscricao } from "../inscricoes/equipe.js";
import { responderErro } from "../inscricoes/rotas-balcao.js";
import { reservarCodigo } from "./codigo.js";
import { jsonCanonico } from "./rotas.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
// A mesma resposta para código inexistente e CPF de fora da equipe: o portal não confirma quem está inscrito.
const naoEncontrada = () => new ErroInscricao(404, "Não encontramos essa inscrição com o CPF informado. Confira os dados ou procure a secretaria.");

/** Recompra pelo celular. Só reserva o código: a vaga existe depois que a secretaria recebe, com a regra conferida de novo no Hub. */
export function registrarRecompraPublica(api: FastifyInstance, banco: Banco): void {
  api.post("/api/v1/publico/rodeios/:slug/recompra", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.object({ slug: z.string().trim().min(1).max(120) }).safeParse(request.params);
    const corpo = recompraPublicaSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira o código da inscrição, o CPF e o aceite do termo." });
    const { client_mutation_id, codigo_formacao, cpf, termo_aceite_versao } = corpo.data;
    try {
      const dados = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [rodeio] = await tx.select({ id: rodeios.id, tenant_id: rodeios.tenant_id, status: rodeios.status }).from(rodeios).innerJoin(tenants, eq(tenants.id, rodeios.tenant_id)).where(and(eq(rodeios.slug, params.data.slug), eq(tenants.ativo, 1)));
        if (!rodeio || rodeio.status === "RASCUNHO") throw new ErroInscricao(404, "Rodeio não encontrado.");
        const escopo = { tenant_id: rodeio.tenant_id, rodeio_id: rodeio.id };
        const hash = createHash("sha256").update(jsonCanonico(["recompra-publica", rodeio.id, corpo.data])).digest("hex");
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== rodeio.tenant_id || recibo.request_hash !== hash) throw new ErroInscricao(409, "Identificador da solicitação já utilizado.");
          return recompraPublicaRespostaSchema.parse(JSON.parse(recibo.result_json));
        }
        const achadas = await tx.select({ inscricao: inscricoes }).from(inscricoes).innerJoin(inscricao_membros, eq(inscricao_membros.inscricao_id, inscricoes.id)).innerJoin(competidores, eq(competidores.id, inscricao_membros.competidor_id))
          .where(and(eq(inscricoes.tenant_id, rodeio.tenant_id), eq(inscricoes.rodeio_id, rodeio.id), eq(inscricoes.codigo_formacao, codigo_formacao), eq(competidores.cpf, cpf)));
        const inscricao = achadas.length === 1 ? achadas[0]?.inscricao : undefined;
        if (!inscricao) throw naoEncontrada();
        if (termo_aceite_versao !== TERMO_INSCRICAO.versao) throw new ErroInscricao(409, "O termo de inscrição foi atualizado. Leia e aceite a versão atual.");
        const agora = new Date(), quando = agora.toISOString(), origem = inscricao.inscricao_origem_id ?? inscricao.id;
        const integrantes = await integrantesDe(tx, origem);
        const { valor_centavos } = await planejarInscricao(tx, escopo, { modalidade_id: inscricao.modalidade_id, categoria_id: inscricao.categoria_id, prefila_id: null, inscricao_origem_id: origem, integrantes, quando });
        // Quem pede de novo recebe o mesmo código, para a equipe não chegar ao balcão com dois.
        const [aberta] = await tx.select({ codigo_curto: pre_inscricoes_fila.codigo_curto, expira_em: pre_inscricoes_fila.expira_em }).from(pre_inscricoes_fila)
          .where(and(eq(pre_inscricoes_fila.rodeio_id, rodeio.id), eq(pre_inscricoes_fila.inscricao_origem_id, origem), eq(pre_inscricoes_fila.status, "AGUARDANDO_BALCAO"), gt(pre_inscricoes_fila.expira_em, quando))).orderBy(desc(pre_inscricoes_fila.created_at)).limit(1);
        const pessoas = aberta ? [] : await tx.select().from(competidores).where(inArray(competidores.id, integrantes.map(({ competidor_id }) => competidor_id)));
        const membros = integrantes.flatMap(({ competidor_id, nome_cavalo_opcional, chave_cavalo_compartilhado }) => pessoas.filter(({ id }) => id === competidor_id)
          .map((pessoa) => ({ ...membroDoCadastro(pessoa), nome_cavalo_opcional: nome_cavalo_opcional ?? undefined, chave_cavalo_compartilhado: chave_cavalo_compartilhado ?? undefined })));
        const codigo = aberta ?? await reservarCodigo(tx, { ...escopo, modalidade_id: inscricao.modalidade_id, categoria_id: inscricao.categoria_id, inscricao_origem_id: origem, membros, termo_aceite_versao, termo_aceite_ip: request.ip }, agora);
        const resposta = { ...codigo, valor_centavos };
        await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id: rodeio.tenant_id, request_hash: hash, result_json: JSON.stringify(resposta), created_at: quando });
        return resposta;
      }));
      return reply.header("cache-control", "no-store").code(201).send(dados);
    } catch (erro) { return responderErro(reply, erro); }
  });
}
