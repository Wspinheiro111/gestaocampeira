import { createHash } from "node:crypto";
import { and, eq, inArray, notExists, sql } from "drizzle-orm";
import type { AnyColumn } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { buscaCompetidorSchema, consultaBalcaoSchema, consultaCadastroSchema, generoSchema, inscricaoBalcaoSchema, inscricaoRecebidaSchema, membroInscricaoSchema, recompraBalcaoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { CampoCadastro, DecisaoCadastro, PreviaBalcao } from "@gestao-campeira/contracts";
import { competidores, inscricoes, lacadores_entidade, local_event_store, mutation_receipts, openDatabase, pre_inscricoes_fila } from "@gestao-campeira/db";
import { renderizarDocumento } from "@gestao-campeira/thermal";
import type { PerfilBobina } from "@gestao-campeira/thermal";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { documentoDaInscricao, SEM_PORTAL } from "../impressoes/documentos.js";
import { jsonCanonico } from "../prefila/rotas.js";
import { avisarBrete } from "../realtime/brete.js";
import { aplicarInscricaoBalcao, conferirElegibilidade, creditosDaEquipe, integrantesDe, planejarInscricao, tipoEventoBalcao } from "./balcao.js";
import type { ComandoBalcao } from "./balcao.js";
import { consentimentoDe, membroDoCadastro, resolverEquipe, simplificarTexto } from "./cadastro-balcao.js";
import type { CadastroBalcao, CadastroPendente } from "./cadastro-balcao.js";
import { vincularCavalos } from "./cavalo.js";
import { ErroInscricao, gravarCadastro } from "./equipe.js";
import type { Transacao } from "./equipe.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Escopo = { tenant_id: string; rodeio_id: string };
type Pedido = z.infer<typeof consultaBalcaoSchema>;
type Montagem = Pick<ComandoBalcao, "modalidade_id" | "categoria_id" | "prefila_id" | "inscricao_origem_id" | "cavalos_vinculados"> & { integrantes: Omit<ComandoBalcao["integrantes"][number], "id">[]; cadastros: (CadastroBalcao | CadastroPendente)[] };
const rodeioSchema = z.strictObject({ id: uuidV7Schema });
const recompraSchema = rodeioSchema.extend({ inscId: uuidV7Schema });
/** Os seis números do meio: separam homônimos na lista sem mostrar o documento inteiro. */
const trechoDoCpf = (cpf: AnyColumn) => sql<string>`substr(${cpf}, 4, 6)`;
const pendente = (cadastro: CadastroBalcao | CadastroPendente): cadastro is CadastroPendente => cadastro.situacao === "CONFERIR";

/** O cadastro do CPF contradiz o que foi informado. A tela mostra os campos e a secretaria decide pessoa por pessoa. */
class ErroConferencia extends ErroInscricao {
  constructor(readonly conferir: { cpf: string; nome: string; campos: CampoCadastro[] }[]) { super(409, "Confira o cadastro dos integrantes antes de receber o pagamento."); }
}

/** A recompra repete a equipe da primeira inscrição: ninguém digita integrante de novo nem troca alguém no meio da prova. */
async function montarRecompra(tx: Transacao, escopo: Escopo, inscricaoId: string, prefilaId: string | null): Promise<Montagem> {
  const doRodeio = and(eq(inscricoes.tenant_id, escopo.tenant_id), eq(inscricoes.rodeio_id, escopo.rodeio_id));
  const [escolhida] = await tx.select().from(inscricoes).where(and(eq(inscricoes.id, inscricaoId), doRodeio));
  if (!escolhida) throw new ErroInscricao(404, "Inscrição não encontrada.");
  const origem = escolhida.inscricao_origem_id ?? escolhida.id;
  const membros = await integrantesDe(tx, origem);
  const pessoas = new Map((await tx.select().from(competidores).where(inArray(competidores.id, membros.map(({ competidor_id }) => competidor_id)))).map((pessoa) => [pessoa.id, pessoa]));
  return {
    modalidade_id: escolhida.modalidade_id, categoria_id: escolhida.categoria_id, prefila_id: prefilaId, inscricao_origem_id: origem, cavalos_vinculados: [],
    integrantes: membros.map(({ competidor_id, nome_cavalo_opcional, chave_cavalo_compartilhado }) => ({ competidor_id, nome_cavalo_opcional, chave_cavalo_compartilhado })),
    cadastros: membros.map(({ competidor_id }) => {
      const competidor = pessoas.get(competidor_id);
      if (!competidor) throw new Error("Integrante sem cadastro.");
      return { competidor, membro: membroDoCadastro(competidor), situacao: "IGUAL", conferencia: null };
    }),
  };
}

async function montar(tx: Transacao, escopo: Escopo, pedido: Pedido, conferencias: readonly { cpf: string; decisao: DecisaoCadastro }[], agora: string): Promise<Montagem> {
  if ("inscricao_id" in pedido) return montarRecompra(tx, escopo, pedido.inscricao_id, null);
  let equipe: Pick<Montagem, "modalidade_id" | "categoria_id" | "prefila_id">;
  let membros: z.infer<typeof membroInscricaoSchema>[];
  if ("codigo_curto" in pedido) {
    const [prefila] = await tx.select().from(pre_inscricoes_fila).where(and(eq(pre_inscricoes_fila.tenant_id, escopo.tenant_id), eq(pre_inscricoes_fila.rodeio_id, escopo.rodeio_id),
      eq(pre_inscricoes_fila.codigo_curto, pedido.codigo_curto), eq(pre_inscricoes_fila.status, "AGUARDANDO_BALCAO")));
    if (!prefila || prefila.expira_em <= agora) throw new ErroInscricao(404, "Código de pré-fila indisponível.");
    if (prefila.inscricao_origem_id) {
      if (pedido.cavalos_compartilhados) throw new ErroInscricao(409, "A recompra repete a equipe e os cavalos da primeira inscrição.");
      return montarRecompra(tx, escopo, prefila.inscricao_origem_id, prefila.id);
    }
    equipe = { modalidade_id: prefila.modalidade_id, categoria_id: prefila.categoria_id, prefila_id: prefila.id };
    membros = z.array(membroInscricaoSchema).parse(JSON.parse(prefila.payload_membros_json));
  } else {
    equipe = { modalidade_id: pedido.modalidade_id, categoria_id: pedido.categoria_id ?? null, prefila_id: null };
    membros = pedido.membros;
  }
  const cadastros = await resolverEquipe(tx, membros, conferencias, agora);
  const { chaves, vinculados } = await vincularCavalos(tx, { ...escopo, modalidade_id: equipe.modalidade_id }, cadastros.map(({ competidor, membro }) => ({ cpf: competidor.cpf, nome: competidor.nome, chave: membro.chave_cavalo_compartilhado ?? null })), pedido.cavalos_compartilhados ?? []);
  return { ...equipe, inscricao_origem_id: null, cadastros, cavalos_vinculados: vinculados,
    integrantes: cadastros.map(({ competidor, membro }, i) => ({ competidor_id: competidor.id, nome_cavalo_opcional: membro.nome_cavalo_opcional ?? null, chave_cavalo_compartilhado: chaves[i] ?? null })) };
}

export function responderErro(reply: FastifyReply, erro: unknown): FastifyReply {
  if (erro instanceof ErroConferencia) return reply.code(erro.status).send({ erro: erro.message, conferir: erro.conferir });
  if (erro instanceof ErroInscricao) return reply.code(erro.status).send({ erro: erro.message });
  if (erro instanceof BancoOcupado) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
  throw erro;
}

/** Balcão da secretaria: só o Hub recebe, porque só ele conhece a fila que está correndo na cancha. */
export function registrarBalcao(api: FastifyInstance, banco: Banco, portalUrl: string | undefined, perfil: PerfilBobina): void {
  async function receber(request: FastifyRequest, reply: FastifyReply, rodeioId: string, acao: string, pedido: Pedido, entrada: z.infer<typeof recompraBalcaoSchema> & { conferencias?: { cpf: string; decisao: DecisaoCadastro }[] }): Promise<FastifyReply> {
    const sessao = await exigirSessao(banco, request, ["SECRETARIA"], rodeioId);
    const escopo = { tenant_id: sessao.tenantId, rodeio_id: rodeioId };
    const { client_mutation_id, device_id } = entrada;
    const hash = createHash("sha256").update(jsonCanonico([acao, rodeioId, sessao.actorId, pedido, entrada])).digest("hex");
    try {
      const resultado = await repetirTransacao(() => banco.transaction(async (tx) => {
        const [recibo] = await tx.select().from(mutation_receipts).where(eq(mutation_receipts.client_mutation_id, client_mutation_id));
        if (recibo) {
          if (recibo.tenant_id !== sessao.tenantId || recibo.request_hash !== hash) throw new ErroInscricao(409, "Identificador da solicitação já utilizado.");
          return { dados: inscricaoRecebidaSchema.parse(JSON.parse(recibo.result_json)), canchaId: null };
        }
        if (!portalUrl) throw new ErroInscricao(409, SEM_PORTAL);
        const agora = new Date().toISOString();
        const { cadastros: conferidos, integrantes, ...equipe } = await montar(tx, escopo, pedido, entrada.conferencias ?? [], agora);
        const divergentes = conferidos.filter(pendente);
        if (divergentes.length) throw new ErroConferencia(divergentes.map(({ competidor, conferir }) => ({ cpf: competidor.cpf, nome: competidor.nome, campos: conferir })));
        const resolvidos = conferidos.flatMap((cadastro) => pendente(cadastro) ? [] : [cadastro]);
        const cadastros = resolvidos.map(({ competidor, conferencia }) => ({ competidor, conferencia: conferencia ? { audit_id: v7(), ...conferencia } : null }));
        const comando: ComandoBalcao = { ...equipe, inscricao_id: v7(), integrantes: integrantes.map((integrante) => ({ id: v7(), ...integrante })), sessao_caixa_id: entrada.sessao_caixa_id, metodo: entrada.metodo ?? null,
          credito: entrada.creditos ? { ids: entrada.creditos, saldo_id: v7(), transacao_id: v7(), transacao_mutation_id: v7() } : null,
          transacao_id: v7(), transacao_mutation_id: v7(), ordem_id: v7(), descanso_reduzido_audit_id: entrada.aceitar_descanso_reduzido ? v7() : null, registrado_em: agora };
        for (const cadastro of resolvidos) await gravarCadastro(tx, cadastro);
        const { derivados } = await aplicarInscricaoBalcao(tx, { ...escopo, actor_id: sessao.actorId, device_id, client_mutation_id }, comando, cadastros);
        if (entrada.valor_previsto_centavos !== undefined && entrada.valor_previsto_centavos !== derivados.valor_centavos) throw new ErroInscricao(409, "O valor da inscrição mudou no Hub. Confira o novo valor antes de receber.");

        const comprovante = renderizarDocumento(perfil, await documentoDaInscricao(tx, escopo, comando.inscricao_id, portalUrl));
        const dados = { inscricao_id: comando.inscricao_id, codigo_formacao: derivados.codigo_formacao, posicao: derivados.encaixe?.posicao ?? null, comprovante_base64: Buffer.from(comprovante).toString("base64") };
        const canchaId = derivados.encaixe?.cancha_id ?? null;
        await tx.insert(local_event_store).values({ ...escopo, cancha_id: canchaId, actor_user_id: sessao.actorId, device_id, client_mutation_id, event_type: tipoEventoBalcao(comando),
          payload_json: JSON.stringify({ comando, derivados, cadastros }), occurred_at: agora });
        await tx.insert(mutation_receipts).values({ client_mutation_id, tenant_id: sessao.tenantId, request_hash: hash, result_json: JSON.stringify(dados), created_at: agora });
        return { dados, canchaId };
      }));
      if (resultado.canchaId) await avisarBrete(api, banco, resultado.canchaId);
      return reply.header("cache-control", "no-store").code(201).send(resultado.dados);
    } catch (erro) { return responderErro(reply, erro); }
  }

  api.post("/api/v1/rodeios/:id/inscricoes/turbo", async (request, reply) => {
    const params = rodeioSchema.safeParse(request.params);
    const corpo = inscricaoBalcaoSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira os dados da inscrição." });
    const { conferencias, ...dados } = corpo.data;
    if ("codigo_curto" in dados) {
      const { codigo_curto, cavalos_compartilhados, ...pagamento } = dados;
      return receber(request, reply, params.data.id, "inscricao-turbo", { codigo_curto, cavalos_compartilhados }, { ...pagamento, conferencias });
    }
    const { modalidade_id, categoria_id, membros, cavalos_compartilhados, ...pagamento } = dados;
    return receber(request, reply, params.data.id, "inscricao-turbo", { modalidade_id, categoria_id, membros, cavalos_compartilhados }, { ...pagamento, conferencias });
  });

  api.post("/api/v1/rodeios/:id/inscricoes/:inscId/recompra", async (request, reply) => {
    const params = recompraSchema.safeParse(request.params);
    const corpo = recompraBalcaoSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira os dados da recompra." });
    return receber(request, reply, params.data.id, "recompra", { inscricao_id: params.data.inscId }, corpo.data);
  });

  // Mostra valor, posição e pendências antes de receber. Usa a mesma regra da gravação e não reserva lugar.
  api.post("/api/v1/rodeios/:id/inscricoes/previa-balcao", async (request, reply) => {
    const params = rodeioSchema.safeParse(request.params);
    const corpo = consultaBalcaoSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Confira os dados da inscrição." });
    const sessao = await exigirSessao(banco, request, ["SECRETARIA"], params.data.id);
    const escopo = { tenant_id: sessao.tenantId, rodeio_id: params.data.id };
    try {
      const previa = await repetirTransacao(() => banco.transaction(async (tx): Promise<PreviaBalcao> => {
        const quando = new Date().toISOString();
        const equipe = await montar(tx, escopo, corpo.data, "inscricao_id" in corpo.data ? [] : corpo.data.conferencias ?? [], quando);
        const plano = await planejarInscricao(tx, escopo, { ...equipe, quando });
        // Com divergência ainda não se sabe qual dado vale para idade e categoria: a conferência vem primeiro.
        if (!equipe.cadastros.some(pendente)) await conferirElegibilidade(tx, equipe.cadastros, plano);
        const { lugar } = plano;
        return {
          tipo: equipe.inscricao_origem_id ? "RECOMPRA" : equipe.prefila_id ? "PRE_FILA" : "INSCRICAO", modalidade: plano.modalidade.nome, categoria: plano.categoria?.nome ?? null, valor_centavos: plano.valor_centavos,
          encaixe: lugar ? { numero_volta: lugar.volta.numero_volta, posicao: lugar.posicao, equipes_na_frente: lugar.equipes_na_frente, descanso_reduzido: lugar.descanso_reduzido } : null,
          integrantes: equipe.cadastros.map((cadastro) => ({ cpf: cadastro.competidor.cpf, nome: cadastro.competidor.nome, situacao: cadastro.situacao, conferir: pendente(cadastro) ? cadastro.conferir : [] })),
          creditos: (await creditosDaEquipe(tx, escopo, equipe.integrantes.map(({ competidor_id }) => competidor_id))).map(({ id, competidor_id, valor_centavos }) => ({ id, valor_centavos,
            titular: equipe.cadastros.find(({ competidor }) => competidor.id === competidor_id)?.competidor.nome ?? "" })),
        };
      }));
      return reply.header("cache-control", "no-store").send(previa);
    } catch (erro) { return responderErro(reply, erro); }
  });

  // Quem já laçou aqui tem cadastro próprio, conferido no balcão: ele vale mais que o do quadro social.
  const semCadastro = notExists(banco.select({ cpf: competidores.cpf }).from(competidores).where(eq(competidores.cpf, lacadores_entidade.cpf)));

  // Lista para escolher pelo nome. O banco devolve só o que ela mostra; o cadastro vem depois, na rota abaixo, só da pessoa escolhida.
  api.post("/api/v1/rodeios/:id/competidores/busca", async (request, reply) => {
    const params = rodeioSchema.safeParse(request.params), corpo = buscaCompetidorSchema.safeParse(request.body);
    if (!params.success || !corpo.success || !/\p{L}.*\p{L}.*\p{L}/u.test(corpo.data.busca)) return reply.code(422).send({ erro: "Digite pelo menos três letras do nome." });
    const { tenantId } = await exigirSessao(banco, request, ["SECRETARIA"], params.data.id);
    const termo = simplificarTexto(corpo.data.busca), procurar = <T extends { nome: string }>(pessoas: T[]) => pessoas.filter(({ nome }) => simplificarTexto(nome).includes(termo));
    const cadastrados = await banco.select({ nome: competidores.nome, cpf_parcial: trechoDoCpf(competidores.cpf) }).from(competidores).orderBy(competidores.nome);
    const doQuadro = await banco.select({ nome: lacadores_entidade.nome, cpf_parcial: trechoDoCpf(lacadores_entidade.cpf) }).from(lacadores_entidade)
      .where(and(eq(lacadores_entidade.tenant_id, tenantId), semCadastro)).orderBy(lacadores_entidade.nome);
    const encontrados = [...procurar(cadastrados).map((pessoa) => ({ ...pessoa, do_quadro_social: false })), ...procurar(doQuadro).map((pessoa) => ({ ...pessoa, do_quadro_social: true }))];
    return reply.header("cache-control", "no-store").send({ encontrados: encontrados.slice(0, 10) });
  });

  // POST porque CPF em endereço acaba em histórico e registro de acesso.
  api.post("/api/v1/rodeios/:id/competidores/cadastro", async (request, reply) => {
    const params = rodeioSchema.safeParse(request.params), corpo = consultaCadastroSchema.safeParse(request.body);
    if (!params.success || !corpo.success) return reply.code(422).send({ erro: "Digite o CPF completo ou escolha a pessoa na lista." });
    const { tenantId } = await exigirSessao(banco, request, ["SECRETARIA"], params.data.id), pedido = corpo.data;
    const cadastrados = await banco.select().from(competidores)
      .where("cpf" in pedido ? eq(competidores.cpf, pedido.cpf) : and(eq(competidores.nome, pedido.nome), eq(trechoDoCpf(competidores.cpf), pedido.cpf_parcial))).limit(2);
    const doQuadro = await banco.select().from(lacadores_entidade).where(and(eq(lacadores_entidade.tenant_id, tenantId), semCadastro,
      "cpf" in pedido ? eq(lacadores_entidade.cpf, pedido.cpf) : and(eq(lacadores_entidade.nome, pedido.nome), eq(trechoDoCpf(lacadores_entidade.cpf), pedido.cpf_parcial)))).limit(2);
    const genero = (valor: string | null) => generoSchema.safeParse(valor).data ?? null;
    const [pessoa, outra] = [
      ...cadastrados.map((cadastro) => ({ cpf: cadastro.cpf, nome: cadastro.nome, data_nascimento: cadastro.data_nascimento, genero: genero(cadastro.genero), entidade_padrao_id: cadastro.entidade_padrao_id, responsavel_registrado: consentimentoDe(cadastro) !== undefined, do_quadro_social: false })),
      ...doQuadro.map((lacador) => ({ cpf: lacador.cpf, nome: lacador.nome, data_nascimento: lacador.data_nascimento, genero: genero(lacador.genero), entidade_padrao_id: null, responsavel_registrado: false, do_quadro_social: true })),
    ];
    if (outra) return reply.code(409).send({ erro: "Há mais de uma pessoa com este nome e este trecho de CPF. Digite o CPF completo." });
    return reply.header("cache-control", "no-store").send({ competidor: pessoa ?? null });
  });
}
