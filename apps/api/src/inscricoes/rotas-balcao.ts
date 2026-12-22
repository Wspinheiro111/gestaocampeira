import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { buscaCompetidorSchema, consultaBalcaoSchema, generoSchema, inscricaoBalcaoSchema, membroInscricaoSchema, recompraBalcaoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { CampoCadastro, DecisaoCadastro, PreviaBalcao } from "@gestao-campeira/contracts";
import { competidores, inscricoes, local_event_store, mutation_receipts, openDatabase, pre_inscricoes_fila, tenants } from "@gestao-campeira/db";
import { imprimirInscricao } from "@gestao-campeira/thermal";
import type { PerfilBobina } from "@gestao-campeira/thermal";
import { exigirSessao } from "../auth/sessao.js";
import { BancoOcupado, repetirTransacao } from "../db/transacao.js";
import { jsonCanonico } from "../prefila/rotas.js";
import { avisarBrete } from "../realtime/brete.js";
import { aplicarInscricaoBalcao, conferirElegibilidade, creditosDaEquipe, integrantesDe, planejarInscricao, tipoEventoBalcao } from "./balcao.js";
import type { ComandoBalcao } from "./balcao.js";
import { consentimentoDe, membroDoCadastro, resolverEquipe, simplificarTexto } from "./cadastro-balcao.js";
import type { CadastroBalcao, CadastroPendente } from "./cadastro-balcao.js";
import { ErroInscricao, gravarCadastro } from "./equipe.js";
import type { Transacao } from "./equipe.js";

type Banco = Awaited<ReturnType<typeof openDatabase>>["db"];
type Escopo = { tenant_id: string; rodeio_id: string };
type Pedido = z.infer<typeof consultaBalcaoSchema>;
type Montagem = Pick<ComandoBalcao, "modalidade_id" | "categoria_id" | "prefila_id" | "inscricao_origem_id"> & { integrantes: Omit<ComandoBalcao["integrantes"][number], "id">[]; cadastros: (CadastroBalcao | CadastroPendente)[] };
const rodeioSchema = z.strictObject({ id: uuidV7Schema });
const recompraSchema = rodeioSchema.extend({ inscId: uuidV7Schema });
const resultadoSchema = z.strictObject({ inscricao_id: uuidV7Schema, codigo_formacao: z.string(), posicao: z.number().int().positive().nullable(), comprovante_base64: z.string().optional() });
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
    modalidade_id: escolhida.modalidade_id, categoria_id: escolhida.categoria_id, prefila_id: prefilaId, inscricao_origem_id: origem,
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
    if (prefila.inscricao_origem_id) return montarRecompra(tx, escopo, prefila.inscricao_origem_id, prefila.id);
    equipe = { modalidade_id: prefila.modalidade_id, categoria_id: prefila.categoria_id, prefila_id: prefila.id };
    membros = z.array(membroInscricaoSchema).parse(JSON.parse(prefila.payload_membros_json));
  } else {
    equipe = { modalidade_id: pedido.modalidade_id, categoria_id: pedido.categoria_id ?? null, prefila_id: null };
    membros = pedido.membros;
  }
  const cadastros = await resolverEquipe(tx, membros, conferencias, agora);
  return { ...equipe, inscricao_origem_id: null, cadastros, integrantes: cadastros.map(({ competidor, membro }) => ({
    competidor_id: competidor.id, nome_cavalo_opcional: membro.nome_cavalo_opcional ?? null, chave_cavalo_compartilhado: membro.chave_cavalo_compartilhado ?? null })) };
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
          return { dados: resultadoSchema.parse(JSON.parse(recibo.result_json)), canchaId: null };
        }
        if (!portalUrl) throw new ErroInscricao(503, "Configure o endereço público do portal para gerar o comprovante.");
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
        const { derivados, plano } = await aplicarInscricaoBalcao(tx, { ...escopo, actor_id: sessao.actorId, device_id, client_mutation_id }, comando, cadastros);

        const [entidade] = await tx.select({ nome: tenants.nome_entidade }).from(tenants).where(eq(tenants.id, sessao.tenantId));
        if (!entidade) throw new Error("Entidade indisponível para o comprovante.");
        const comprovante = imprimirInscricao(perfil, {
          entidade: entidade.nome, evento: plano.rodeio.nome, codigo: derivados.codigo_formacao, modalidade: plano.modalidade.nome, integrantes: cadastros.map(({ competidor }) => competidor.nome),
          posicao: derivados.encaixe?.posicao ?? null, valorCentavos: derivados.valor_centavos, pagamento: comando.metodo === null ? "CRÉDITO" : comando.metodo === "DINHEIRO" ? "DINHEIRO" : comando.metodo === "PIX" ? "PIX" : "CARTÃO",
          creditoCentavos: derivados.credito?.usado_centavos ?? 0, saldoCreditoCentavos: derivados.credito?.saldo_centavos ?? 0,
          origemPortal: portalUrl, slug: plano.rodeio.slug, turbo: true, recompra: plano.raiz !== null,
        });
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
      const { codigo_curto, ...pagamento } = dados;
      return receber(request, reply, params.data.id, "inscricao-turbo", { codigo_curto }, { ...pagamento, conferencias });
    }
    const { modalidade_id, categoria_id, membros, ...pagamento } = dados;
    return receber(request, reply, params.data.id, "inscricao-turbo", { modalidade_id, categoria_id, membros }, { ...pagamento, conferencias });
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
        const equipe = await montar(tx, escopo, corpo.data, [], quando);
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

  // Autocompletar da secretaria. POST porque CPF em endereço acaba em histórico e registro de acesso.
  api.post("/api/v1/rodeios/:id/competidores/busca", async (request, reply) => {
    const params = rodeioSchema.safeParse(request.params);
    const corpo = buscaCompetidorSchema.safeParse(request.body);
    const digitado = corpo.success ? corpo.data.busca : "";
    const cpf = digitado.replace(/[.\-\s]/g, "");
    const porCpf = /^\d{11}$/.test(cpf);
    if (!params.success || !corpo.success || (!porCpf && !/\p{L}.*\p{L}.*\p{L}/u.test(digitado))) return reply.code(422).send({ erro: "Digite o CPF ou pelo menos três letras do nome." });
    await exigirSessao(banco, request, ["SECRETARIA"], params.data.id);
    const pessoas = await banco.select().from(competidores).where(porCpf ? eq(competidores.cpf, cpf) : undefined).orderBy(competidores.nome);
    const termo = simplificarTexto(digitado);
    const encontradas = (porCpf ? pessoas : pessoas.filter(({ nome }) => simplificarTexto(nome).includes(termo))).slice(0, 10);
    return reply.header("cache-control", "no-store").send({ competidores: encontradas.map((pessoa) => ({
      cpf: pessoa.cpf, nome: pessoa.nome, data_nascimento: pessoa.data_nascimento, genero: generoSchema.safeParse(pessoa.genero).data ?? null, entidade_padrao_id: pessoa.entidade_padrao_id,
      responsavel_registrado: consentimentoDe(pessoa) !== undefined })) });
  });
}
