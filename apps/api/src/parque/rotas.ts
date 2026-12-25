import { and, eq, inArray, isNull, lte } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { v7 } from "uuid";
import { z } from "zod";
import { cancelarCodigoSchema, gerarCodigoSchema, retirarComputadorSchema, uuidV7Schema, VALIDADE_CODIGO_HORAS } from "@gestao-campeira/contracts";
import { codigos_instalacao, computadores_parque, hub_authorities, hub_substituicoes, usuarios } from "@gestao-campeira/db";
import { exigirSessao } from "../auth/sessao.js";
import { auditarEntidade } from "../plataforma/auditoria.js";
import { campo, camposInvalidos, comRecibo, ErroCadastro, PAPEIS_CADASTRO, responderErro, semDetalhe } from "../rodeios/mutacao.js";
import type { Banco, Transacao } from "../rodeios/mutacao.js";
import { apresentarComputadores, rodeiosPresos } from "./computadores.js";
import type { Instalacao } from "./instalacao.js";

type Contexto = { tx: Transacao; tenantId: string; actorId: string; agora: string };
const reciboSchema = z.strictObject({ id: uuidV7Schema });
const listar = (nomes: string[]) => new Intl.ListFormat("pt-BR", { type: "conjunction" }).format(nomes);

/** A direção do CTG gera o código que instala um computador, vê os que já estão instalados e retira os que saíram. */
export function registrarComputadores(api: FastifyInstance, banco: Banco, instalacao: Instalacao | null): void {
  api.get("/api/v1/entidade/computadores", async (request, reply) => {
    const { tenantId } = await exigirSessao(banco, request, PAPEIS_CADASTRO);
    return reply.header("cache-control", "no-store").send(await banco.transaction((tx) => apresentarComputadores(tx, tenantId, instalacao)));
  });

  /** `aplicar` devolve o registro que mudou. A resposta traz sempre a lista inteira, como ela está agora. */
  function mutacao<E extends { client_mutation_id: string }>(acao: string, formato: z.ZodType<E>, aplicar: (contexto: Contexto, entrada: E) => Promise<string>): void {
    api.post(`/api/v1/entidade/computadores/${acao}`, { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
      const { tenantId, actorId } = await exigirSessao(banco, request, PAPEIS_CADASTRO), corpo = formato.safeParse(request.body, { error: (problema) => problema.code === "invalid_type" ? semDetalhe.error() : undefined });
      if (!corpo.success) return reply.code(422).send(camposInvalidos(corpo.error));
      try {
        await comRecibo(banco, { client_mutation_id: corpo.data.client_mutation_id, tenantId, resumo: [`${acao}-computador`, actorId, corpo.data], resultado: reciboSchema }, async (tx, agora) => {
          const [direcao] = await tx.select({ id: usuarios.id }).from(usuarios).where(and(eq(usuarios.id, actorId), eq(usuarios.tenant_id, tenantId), eq(usuarios.ativo, 1), inArray(usuarios.role, [...PAPEIS_CADASTRO])));
          if (!direcao) throw new ErroCadastro(403, "Seu perfil não tem mais acesso a esta operação.");
          return { id: await aplicar({ tx, tenantId, actorId, agora }, corpo.data) };
        });
        return reply.header("cache-control", "no-store").send(await banco.transaction((tx) => apresentarComputadores(tx, tenantId, instalacao)));
      } catch (erro) { return responderErro(reply, erro); }
    });
  }
  const cancelar = (tx: Transacao, id: string, agora: string) => tx.update(codigos_instalacao).set({ cancelado_em: agora }).where(eq(codigos_instalacao.id, id));

  mutacao("codigo", gerarCodigoSchema, async ({ tx, tenantId, actorId, agora }, { nome, device_id }) => {
    if (!instalacao) throw new ErroCadastro(409, "Esta nuvem não está preparada para instalar com código.");
    const doCtg = eq(codigos_instalacao.tenant_id, tenantId), aberto = and(doCtg, isNull(codigos_instalacao.usado_em), isNull(codigos_instalacao.cancelado_em));
    if (device_id) {
      // A identidade só vem pronta quando a direção já registrou a troca e este é o computador que vai entrar.
      const [troca] = await tx.select({ rodeio_id: hub_substituicoes.rodeio_id }).from(hub_substituicoes).innerJoin(hub_authorities, eq(hub_authorities.rodeio_id, hub_substituicoes.rodeio_id))
        .where(and(eq(hub_substituicoes.device_novo, device_id), eq(hub_substituicoes.tenant_id, tenantId), eq(hub_authorities.device_id, device_id)));
      const [instalado] = await tx.select({ nome: computadores_parque.nome }).from(computadores_parque).where(eq(computadores_parque.device_id, device_id));
      if (!troca || instalado) throw new ErroCadastro(409, instalado ? `O computador desta troca já foi instalado: ${instalado.nome}.` : "Esta identificação não é de um computador que esteja para entrar numa troca.");
    }
    // Vencido e não usado sai do caminho: a identidade da troca precisa poder ganhar outro código.
    for (const { id } of await tx.select({ id: codigos_instalacao.id }).from(codigos_instalacao).where(and(aberto, device_id ? eq(codigos_instalacao.device_id, device_id) : lte(codigos_instalacao.expira_em, agora)))) await cancelar(tx, id, agora);
    const iguais = [...await tx.select({ nome: computadores_parque.nome }).from(computadores_parque).where(and(eq(computadores_parque.tenant_id, tenantId), isNull(computadores_parque.retirado_em))), ...await tx.select({ nome: codigos_instalacao.nome }).from(codigos_instalacao).where(aberto)];
    if (iguais.some((outro) => outro.nome.toLocaleLowerCase("pt-BR") === nome.toLocaleLowerCase("pt-BR"))) throw campo("nome", "Já existe um computador com este nome. Use outro, para a equipe não confundir.");
    const id = v7(), identidade = device_id ?? v7(), expira_em = new Date(Date.parse(agora) + VALIDADE_CODIGO_HORAS * 3_600_000).toISOString();
    await tx.insert(codigos_instalacao).values({ id, tenant_id: tenantId, nome, device_id: identidade, codigo_hash: instalacao.segredos.impressao(instalacao.segredos.codigo(id)), criado_por: actorId, expira_em, created_at: agora });
    await auditarEntidade(tx, { tenantId, autor: { origem: "ENTIDADE", actorId }, agora, entidade: "codigos_instalacao", id, acao: "GERAR_CODIGO_INSTALACAO", motivo: device_id ? "Código para instalar o computador que entra numa troca." : "Código para instalar um computador do parque.", anterior: null, novo: { nome, device_id: identidade, expira_em } });
    return id;
  });

  mutacao("cancelar-codigo", cancelarCodigoSchema, async ({ tx, tenantId, actorId, agora }, { codigo_id }) => {
    const [codigo] = await tx.select().from(codigos_instalacao).where(and(eq(codigos_instalacao.id, codigo_id), eq(codigos_instalacao.tenant_id, tenantId)));
    if (!codigo) throw new ErroCadastro(404, "Código não encontrado.");
    if (codigo.usado_em) throw new ErroCadastro(409, "Este código já foi usado. Se o computador não era para entrar, retire-o na lista.");
    if (codigo.cancelado_em) throw new ErroCadastro(409, "Este código já estava cancelado.");
    await cancelar(tx, codigo.id, agora);
    await auditarEntidade(tx, { tenantId, autor: { origem: "ENTIDADE", actorId }, agora, entidade: "codigos_instalacao", id: codigo.id, acao: "CANCELAR_CODIGO_INSTALACAO", motivo: "Código cancelado antes de ser usado.", anterior: { nome: codigo.nome }, novo: { nome: codigo.nome, cancelado_em: agora } });
    return codigo.id;
  });

  mutacao("retirar", retirarComputadorSchema, async ({ tx, tenantId, actorId, agora }, { device_id, motivo }) => {
    const [computador] = await tx.select({ nome: computadores_parque.nome, maquina: computadores_parque.maquina, retirado_em: computadores_parque.retirado_em }).from(computadores_parque).where(and(eq(computadores_parque.device_id, device_id), eq(computadores_parque.tenant_id, tenantId)));
    if (!computador) throw new ErroCadastro(404, "Computador não encontrado.");
    if (computador.retirado_em) throw new ErroCadastro(409, "Este computador já tinha sido retirado.");
    const presos = await rodeiosPresos(tx, tenantId, device_id);
    if (presos.length) throw new ErroCadastro(409, `Este computador ainda comanda ${listar(presos)}. Se ele se perdeu, faça a troca no cadastro do rodeio antes de retirar.`);
    await tx.update(computadores_parque).set({ retirado_em: agora, retirado_por: actorId }).where(eq(computadores_parque.device_id, device_id));
    await auditarEntidade(tx, { tenantId, autor: { origem: "ENTIDADE", actorId }, agora, entidade: "computadores_parque", id: device_id, acao: "RETIRAR_COMPUTADOR", motivo, anterior: { nome: computador.nome, maquina: computador.maquina }, novo: { nome: computador.nome, retirado_em: agora } });
    return device_id;
  });
}
