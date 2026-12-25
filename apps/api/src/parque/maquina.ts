import { X509Certificate } from "node:crypto";
import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import send from "@fastify/send";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { computadorConfiguradoSchema, instalarComputadorSchema, rodeiosDoComputadorSchema, situacaoParqueSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import type { RodeiosDoComputador } from "@gestao-campeira/contracts";
import { codigos_instalacao, computadores_parque, hub_authorities, hub_substituicoes, rodeios, tenants } from "@gestao-campeira/db";
import { auditarEntidade } from "../plataforma/auditoria.js";
import { comRecibo, ErroCadastro, responderErro } from "../rodeios/mutacao.js";
import type { Banco } from "../rodeios/mutacao.js";
import type { CredenciaisHub } from "../sync/credenciais.js";
import { enderecoAnterior, restaNoParque } from "./computadores.js";
import type { Instalacao } from "./instalacao.js";

const reciboSchema = z.strictObject({ device_id: uuidV7Schema });
const limite = (max: number) => ({ config: { rateLimit: { max, timeWindow: "1 minute" } } });
const GERE_OUTRO = "Gere outro no painel, em Computadores do parque.";

/** Só a parte pública, de uma autoridade própria e dentro da validade: é o que os tablets vão instalar. */
function conferirCertificado(pem: string): void {
  let certificado: X509Certificate;
  try { certificado = new X509Certificate(pem); } catch { throw new ErroCadastro(422, "O certificado enviado não pôde ser lido."); }
  if (certificado.toString().replace(/\s/g, "") !== pem.replace(/\s/g, "")) throw new ErroCadastro(422, "Envie só o certificado, sem mais nada junto.");
  if (!certificado.ca || Date.parse(certificado.validTo) <= Date.now()) throw new ErroCadastro(422, "O certificado enviado não serve para os aparelhos do parque.");
}

/** Rotas que o próprio computador do parque chama: para se instalar, contar como está e saber qual rodeio é dele. */
export function registrarMaquinaDoParque(api: FastifyInstance, banco: Banco, instalacao: Instalacao, credenciais: CredenciaisHub, portalUrl: string): void {
  const { segredos, pacote, pasta, roteiro } = instalacao;
  async function computadorDaSenha(request: FastifyRequest) {
    const credencial = await credenciais.porToken(request);
    if (!credencial) throw new ErroCadastro(403, "Senha do computador inválida. Instale de novo com um código novo.");
    if (credencial.deviceId === null) throw new ErroCadastro(409, "Este computador foi configurado à mão, sem código de instalação.");
    return { tenantId: credencial.tenantId, deviceId: credencial.deviceId };
  }
  const semCache = (reply: FastifyReply) => reply.header("cache-control", "no-store");

  api.post("/api/v1/instalacao", limite(10), async (request, reply) => {
    const corpo = instalarComputadorSchema.safeParse(request.body);
    if (!corpo.success) return reply.code(422).send({ erro: corpo.error.issues.find(({ path }) => path[0] === "codigo")?.message ?? "Confira os dados da instalação." });
    const { client_mutation_id, codigo, maquina, versao } = corpo.data, achar = () => and(eq(codigos_instalacao.codigo_hash, segredos.impressao(codigo)), eq(tenants.ativo, 1));
    try {
      const [pedido] = await banco.select({ id: codigos_instalacao.id, tenant_id: codigos_instalacao.tenant_id, entidade: tenants.nome_entidade, nome: codigos_instalacao.nome, expira_em: codigos_instalacao.expira_em }).from(codigos_instalacao).innerJoin(tenants, eq(tenants.id, codigos_instalacao.tenant_id)).where(achar());
      if (!pedido) throw new ErroCadastro(404, `Código não encontrado. Confira letra por letra. ${GERE_OUTRO}`);
      if (Date.parse(pedido.expira_em) <= Date.now()) throw new ErroCadastro(410, `Este código venceu. ${GERE_OUTRO}`);
      const { device_id } = await comRecibo(banco, { client_mutation_id, tenantId: pedido.tenant_id, resumo: ["instalar-computador", pedido.id, maquina], resultado: reciboSchema }, async (tx, agora) => {
        const [atual] = await tx.select().from(codigos_instalacao).where(eq(codigos_instalacao.id, pedido.id));
        if (!atual || atual.cancelado_em) throw new ErroCadastro(410, `Este código foi cancelado. ${GERE_OUTRO}`);
        if (atual.usado_em) throw new ErroCadastro(409, `Este código já instalou um computador. ${GERE_OUTRO}`);
        await tx.update(codigos_instalacao).set({ usado_em: agora }).where(eq(codigos_instalacao.id, atual.id));
        await tx.insert(computadores_parque).values({ device_id: atual.device_id, tenant_id: atual.tenant_id, codigo_id: atual.id, nome: atual.nome, maquina, versao, instalado_em: agora });
        await auditarEntidade(tx, { tenantId: atual.tenant_id, autor: { origem: "ENTIDADE", actorId: atual.criado_por }, agora, entidade: "computadores_parque", id: atual.device_id, acao: "INSTALAR_COMPUTADOR",
          motivo: "Instalado com o código que esta pessoa gerou.", anterior: null, novo: { nome: atual.nome, maquina, versao } });
        return { device_id: atual.device_id };
      });
      // A resposta pode ter se perdido no caminho: repetir a mesma solicitação devolve a mesma senha, enquanto o código valer e o computador não tiver sido retirado.
      const [ativo] = await banco.select({ device_id: computadores_parque.device_id }).from(computadores_parque).where(and(eq(computadores_parque.device_id, device_id), isNull(computadores_parque.retirado_em)));
      if (!ativo) throw new ErroCadastro(410, `Este computador já foi retirado. ${GERE_OUTRO}`);
      const retirados = await banco.$count(computadores_parque, and(eq(computadores_parque.tenant_id, pedido.tenant_id), isNotNull(computadores_parque.retirado_em)));
      return semCache(reply).send(computadorConfiguradoSchema.parse({ device_id, nome: pedido.nome, entidade: pedido.entidade, token: segredos.token(pedido.tenant_id, device_id), jwt_secret: segredos.sessao(pedido.tenant_id, retirados), portal_url: portalUrl, autoridade_pem: segredos.autoridade(pedido.tenant_id, retirados) }));
    } catch (erro) { return responderErro(reply, erro); }
  });

  api.post("/api/v1/instalacao/situacao", limite(30), async (request, reply) => {
    try {
      const { tenantId, deviceId } = await computadorDaSenha(request), corpo = situacaoParqueSchema.safeParse(request.body);
      if (!corpo.success) return reply.code(422).send({ erro: "A situação do computador veio incompleta." });
      const { client_mutation_id, conferencia, ...dados } = corpo.data;
      if (dados.certificado_pem) conferirCertificado(dados.certificado_pem);
      await comRecibo(banco, { client_mutation_id, tenantId, resumo: ["situacao-computador", deviceId, corpo.data], resultado: reciboSchema }, async (tx, agora) => {
        await tx.update(computadores_parque).set({ ...dados, conferencia_json: JSON.stringify(conferencia), conferido_em: agora }).where(eq(computadores_parque.device_id, deviceId));
        return { device_id: deviceId };
      });
      return semCache(reply).code(204).send();
    } catch (erro) { return responderErro(reply, erro); }
  });

  /** Quem está no parque escolhe pelo nome do rodeio, e o computador já sabe se é para carregar ou refazer. */
  api.get("/api/v1/sync/rodeios", limite(30), async (request, reply) => {
    try {
      const { tenantId, deviceId } = await computadorDaSenha(request);
      const dados = await banco.transaction(async (tx) => {
        const [computador] = await tx.select({ nome: computadores_parque.nome, entidade: tenants.nome_entidade }).from(computadores_parque).innerJoin(tenants, eq(tenants.id, computadores_parque.tenant_id)).where(eq(computadores_parque.device_id, deviceId));
        const lista = await tx.select({ id: rodeios.id, nome: rodeios.nome, data_inicio: rodeios.data_inicio, status: rodeios.status, comandante: hub_authorities.device_id }).from(rodeios).leftJoin(hub_authorities, eq(hub_authorities.rodeio_id, rodeios.id)).where(eq(rodeios.tenant_id, tenantId)).orderBy(asc(rodeios.data_inicio), asc(rodeios.nome));
        const recebidos = new Set((await tx.select({ rodeio_id: hub_substituicoes.rodeio_id }).from(hub_substituicoes).where(and(eq(hub_substituicoes.device_novo, deviceId), eq(hub_substituicoes.tenant_id, tenantId)))).map(({ rodeio_id }) => rodeio_id));
        const itens: RodeiosDoComputador["rodeios"] = [];
        for (const { status, comandante, ...rodeio } of lista) {
          const emPreparo = status === "RASCUNHO" || status === "INSCRICOES_ABERTAS";
          if (!emPreparo && status !== "EM_ANDAMENTO" && !(comandante === deviceId && await restaNoParque(tx, rodeio.id))) continue;
          const acao = emPreparo ? "AGUARDAR" : comandante && comandante !== deviceId ? "OUTRO" : recebidos.has(rodeio.id) ? "RECUPERAR" : "CARREGAR";
          itens.push({ ...rodeio, acao, endereco_anterior: acao === "RECUPERAR" ? await enderecoAnterior(tx, tenantId, rodeio.id) : null });
        }
        return { computador: computador?.nome, entidade: computador?.entidade, rodeios: itens };
      });
      return semCache(reply).send(rodeiosDoComputadorSchema.parse(dados));
    } catch (erro) { return responderErro(reply, erro); }
  });

  // Daqui para baixo nada é segredo: o certificado é a parte que os aparelhos precisam ter, e o programa é o mesmo para todos os CTGs.
  api.get("/api/v1/parque/:deviceId/certificado", limite(60), async (request, reply) => {
    const params = z.strictObject({ deviceId: uuidV7Schema }).safeParse(request.params);
    const [computador] = params.success ? await banco.select({ pem: computadores_parque.certificado_pem }).from(computadores_parque).where(and(eq(computadores_parque.device_id, params.data.deviceId), isNull(computadores_parque.retirado_em))) : [];
    if (!computador?.pem) return reply.code(404).send({ erro: "Certificado não encontrado. Confira o endereço no painel." });
    return semCache(reply).type("application/x-x509-ca-cert").header("content-disposition", 'attachment; filename="gestao-campeira.crt"').send(new X509Certificate(computador.pem).raw);
  });
  api.get("/instalar", limite(60), async (_request, reply) => semCache(reply).type("text/x-shellscript; charset=utf-8").send(roteiro));
  api.get("/api/v1/parque/pacote", limite(60), async (_request, reply) => semCache(reply).send(pacote));
  api.get("/api/v1/parque/pacote/:arquivo", limite(60), async (request, reply) => {
    const params = z.strictObject({ arquivo: z.literal(pacote.arquivo) }).safeParse(request.params);
    if (!params.success) return reply.code(404).send({ erro: "Este pacote não está mais aqui. Rode o comando de instalação de novo." });
    // Aceita retomada: internet de parque cai no meio, e o pacote é grande.
    const { statusCode, headers, stream } = await send(request.raw, encodeURIComponent(pacote.arquivo), { root: pasta, index: false, dotfiles: "deny", maxAge: "30d", immutable: true });
    return reply.code(statusCode).headers(headers).type("application/gzip").send(stream);
  });
}
