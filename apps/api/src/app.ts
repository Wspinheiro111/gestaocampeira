import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import { and, eq } from "drizzle-orm";
import Fastify, { LogController } from "fastify";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { bancoOcupado, canchas, databaseUrl, openDatabase, preflight_checklists, rodeios } from "@gestao-campeira/db";
import { registrarAcesso } from "./acesso/rotas.js";
import { criarEmail, emailConfigSchema } from "./adapters/email.js";
import { ErroDeSessao, exigirSessao, registrarAutenticacao } from "./auth/sessao.js";
import { ErroDePin } from "./auth/tentativas.js";
import { registrarMinhaEntidade } from "./gestaoctg/rotas.js";
import { acompanharMercadoPago } from "./financeiro/mercado-pago.js";
import { registrarRecebimento } from "./financeiro/rotas-recebimento.js";
import { registrarPlataforma } from "./plataforma/rotas.js";
import { criarSalas } from "./realtime/salas.js";
import { criarSincronizacao } from "./realtime/sincronizacao.js";
import { criarPlacar } from "./realtime/placar.js";
import { registrarSnapshotPlacar } from "./realtime/snapshot-placar.js";
import { criarCredenciais, ErroDeComputador } from "./sync/credenciais.js";
import { registrarEventos } from "./sync/eventos.js";
import { registrarReenvio } from "./sync/reenvio.js";
import { registrarBootstrap } from "./sync/bootstrap.js";
import { conferirHubVazio, registrarGuardaDoHubVazio } from "./sync/hub-vazio.js";
import { registrarInicioDoParque } from "./sync/inicio.js";
import { registrarSituacaoDoHub } from "./sync/situacao.js";
import { registrarSnapshot } from "./sync/snapshot.js";
import { registrarEntradas } from "./sync/entradas.js";
import { registrarRecuperacaoNuvem } from "./sync/recuperacao.js";
import { registrarRecuperacaoHub } from "./sync/recuperar.js";
import { registrarGuardaDaTroca } from "./sync/troca-registro.js";
import { registrarTrocaDeHub } from "./sync/troca.js";
import { registrarCaixa } from "./caixa/rotas.js";
import { registrarOrdem } from "./voltas/ordem.js";
import { registrarChamada } from "./cancha/chamar.js";
import { registrarJulgamentos } from "./cancha/julgamentos.js";
import { registrarDesfazer } from "./cancha/desfazer.js";
import { registrarDesfazerOffline } from "./cancha/desfazer-offline.js";
import { registrarRevisao } from "./cancha/revisar.js";
import { registrarRecusadas } from "./cancha/recusadas.js";
import { registrarWo } from "./cancha/wo.js";
import { registrarPrevia } from "./cancha/previa.js";
import { registrarArmadas } from "./cancha/armadas.js";
import { registrarHomologacao } from "./cancha/homologar.js";
import { registrarAcordoRacha } from "./cancha/racha.js";
import { registrarPremiacao } from "./cancha/premiacao.js";
import { registrarContingencia } from "./contingencia/rotas.js";
import { registrarDiagnosticoBanco } from "./preflight/banco.js";
import { registrarEnsaio } from "./preflight/ensaio.js";
import { registrarGeracaoEvidencias, registrarRecepcaoEvidencias } from "./preflight/evidencias.js";
import { registrarTesteImpressora } from "./preflight/impressora.js";
import { registrarConfirmacaoImpressora } from "./preflight/confirmar-impressora.js";
import { registrarSessaoJurado } from "./preflight/sessao-jurado.js";
import { registrarTabletHub } from "./preflight/tablet.js";
import { registrarConfirmacaoTablet } from "./preflight/confirmar-tablet.js";
import { diretorioRealDoBanco } from "./preflight/persistencia.js";
import { registrarConfirmacaoContingencia, registrarTesteContingencia } from "./preflight/contingencia.js";
import { registrarLiberacao } from "./preflight/liberar.js";
import { registrarAutorizacaoColeta, registrarColetaOperador } from "./preflight/autorizacao-coleta.js";
import { registrarAutorizacaoImpressora, registrarImpressaoOperador } from "./preflight/autorizacao-impressora.js";
import { registrarAutorizacaoTablet, registrarVerificacaoTabletOperador } from "./preflight/autorizacao-tablet.js";
import { registrarEstadoJurado, registrarEstadoNarrador } from "./cancha/estado-jurado.js";
import { registrarEncerramento } from "./rodeios/encerrar.js";
import { registrarInicioRodeio } from "./rodeios/iniciar.js";
import { registrarCadastro, registrarConsultaModalidades } from "./rodeios/cadastro.js";
import { PAPEIS_CADASTRO } from "./rodeios/mutacao.js";
import { registrarEquipe } from "./rodeios/equipe.js";
import { registrarOrganizacao } from "./rodeios/organizacao.js";
import { registrarAcessosDoParque } from "./rodeios/acessos.js";
import { registrarAuditoria } from "./rodeios/auditoria.js";
import { registrarPainel } from "./rodeios/painel.js";
import { registrarPatrocinadores } from "./rodeios/patrocinadores.js";
import { registrarPorteira } from "./rodeios/porteira.js";
import { registrarConsultaPreFila, registrarPreFilaPublica } from "./prefila/rotas.js";
import { registrarRecompraPublica } from "./prefila/recompra.js";
import { criarErp, erpSchema } from "./adapters/erp.js";
import { criarGestaoCtg, gestaoctgConfigSchema } from "./adapters/gestaoctg.js";
import { criarPagamentos, pagamentosSchema } from "./adapters/index.js";
import { registrarCheckout } from "./inscricoes/checkout.js";
import { registrarBuscaEntidades, registrarCadastroEntidades } from "./inscricoes/entidades.js";
import { registrarBalcao } from "./inscricoes/rotas-balcao.js";
import { registrarConsultaBalcao } from "./inscricoes/consulta-balcao.js";
import { registrarDecisoesOnline } from "./inscricoes/rotas-online.js";
import { registrarCreditos } from "./financeiro/creditos.js";
import { registrarPagamentoPremio, registrarPremios } from "./financeiro/premios.js";
import { registrarFechamento, registrarFechamentoNuvem } from "./financeiro/rotas-fechamento.js";
import { registrarWebhooks } from "./financeiro/webhooks.js";
import { criarCanalMidia } from "./midia/canal.js";
import { registrarMidia } from "./midia/rotas.js";
import { ErroDocumento } from "./impressoes/documentos.js";
import { instalacaoSchema, prepararInstalacao } from "./parque/instalacao.js";
import { registrarMaquinaDoParque } from "./parque/maquina.js";
import { origemDoParque } from "./parque/origem.js";
import { registrarComputadores } from "./parque/rotas.js";
import { registrarSaude } from "./nuvem/saude.js";
import { registrarImpressoes } from "./impressoes/rotas.js";
import type { EnviarImpressora } from "./impressoes/rotas.js";

const configSchema = z.object({
  databaseUrl: z.string().min(1),
  databaseAuthToken: z.string().optional(),
  cloudApiUrl: z.url().refine((valor) => {
    const url = new URL(valor);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    return (url.protocol === "https:" || (url.protocol === "http:" && local)) && !url.username && !url.password && valor === url.origin;
  }).optional(),
  hubSyncToken: z.string().min(32).optional(),
  hubDeviceId: uuidV7Schema.optional(),
  hubSyncCredentials: z.array(z.object({ tenantId: uuidV7Schema, token: z.string().min(32) })).default([]).superRefine((credenciais, ctx) => {
    if (new Set(credenciais.map((item) => item.token)).size !== credenciais.length) {
      ctx.addIssue({ code: "custom", message: "Credenciais de sincronização não podem ser compartilhadas entre entidades." });
    }
    if (new Set(credenciais.map((item) => item.tenantId)).size !== credenciais.length) {
      ctx.addIssue({ code: "custom", message: "Configure uma credencial de sincronização por entidade." });
    }
  }),
  jwtSecret: z.string().min(32),
  webOrigin: z.url().refine((value) => {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && value === url.origin;
  }),
  log: z.boolean().optional(),
  servico: z.enum(["NUVEM", "HUB"]).default("NUVEM"),
  portalUrl: z.url().refine((valor) => {
    const url = new URL(valor);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password && valor === url.origin;
  }).optional(),
  pagamentos: pagamentosSchema.optional(),
  /** Só a nuvem envia: é ela que recebe tudo o que entra online depois do encerramento. */
  erp: erpSchema.optional(),
  /** Só a nuvem consulta: CTG, patrão e laçadores do GestãoCTG. Sem isso, o cadastro é digitado. */
  gestaoctg: gestaoctgConfigSchema.optional(),
  /** Só a nuvem usa: instala o computador do parque com um código e dá a ele uma senha própria. */
  instalacao: instalacaoSchema.optional(),
  /** Só a nuvem envia: link para quem esqueceu a senha. Sem isso, o link sai pela patronagem ou pela administração. */
  email: emailConfigSchema.optional(),
  // Endereços do proxy HTTPS. Sem isso, todos os aparelhos chegam com o IP do proxy e dividem o mesmo limite de tentativas.
  proxiesConfiaveis: z.array(z.string().trim().min(1)).default([]),
  perfilTermico: z.object({ larguraMm: z.union([z.literal(58), z.literal(80)]), codificacao: z.enum(["cp850", "cp860"]) }).default({ larguraMm: 80, codificacao: "cp860" }),
});
export type { ContatoNuvem } from "./realtime/sincronizacao.js";
export type ConfiguracaoApi = z.input<typeof configSchema> & { enviarImpressora?: EnviarImpressora };

export async function criarApi(entrada: ConfiguracaoApi) {
  const configuracao = configSchema.parse(entrada);
  if (configuracao.servico === "HUB" && !configuracao.databaseUrl.startsWith("file:")) {
    throw new Error("O Hub exige um banco LibSQL em arquivo local.");
  }
  const instalacao = configuracao.servico === "NUVEM" && configuracao.instalacao ? await prepararInstalacao(configuracao.instalacao) : null;
  const audiencia = configuracao.servico === "NUVEM" ? "campeira-cloud" : "campeira-hub";
  const api = Fastify({
    logger: configuracao.log ?? false,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 128 * 1024,
    trustProxy: configuracao.proxiesConfiaveis.length ? configuracao.proxiesConfiaveis : false,
  });
  const { client, db } = await openDatabase({
    url: configuracao.databaseUrl, authToken: configuracao.databaseAuthToken,
  });
  api.addHook("onClose", () => client.close());
  try {
    await api.register(cors, { origin: instalacao ? origemDoParque(db, configuracao.webOrigin) : configuracao.webOrigin });
    await api.register(jwt, {
      secret: configuracao.jwtSecret,
      sign: { algorithm: "HS256", iss: "gestaocampeira", aud: audiencia, expiresIn: "8h" },
      verify: { algorithms: ["HS256"], allowedIss: "gestaocampeira", allowedAud: audiencia },
    });
    await api.register(rateLimit, { global: false, errorResponseBuilder: () => ({
      statusCode: 429, erro: "Muitas tentativas. Aguarde um minuto.",
    }) });
    api.setErrorHandler((erro, request, reply) => {
      if (erro instanceof ErroDePin) return reply.header("retry-after", String(erro.esperaSegundos)).code(erro.statusCode).send({ erro: erro.message });
      if (erro instanceof ErroDeSessao || erro instanceof ErroDeComputador || erro instanceof ErroDocumento) return reply.code(erro.statusCode).send({ erro: erro.message });
      if (typeof erro === "object" && erro !== null && "statusCode" in erro && typeof erro.statusCode === "number"
          && erro.statusCode >= 400 && erro.statusCode < 500) {
        return reply.code(erro.statusCode).send({ erro: erro.statusCode === 429 ? "Muitas tentativas. Aguarde um minuto." : "Requisição inválida." });
      }
      // Outro processo segura o banco (um editor de SQLite, por exemplo). Nada foi gravado e o aparelho pode repetir a mesma solicitação.
      if (bancoOcupado(erro)) return reply.header("retry-after", "1").code(503).send({ erro: "Banco ocupado; tente novamente." });
      request.log.error({ id: request.id }, "Falha ao processar requisição");
      return reply.code(500).send({ erro: "Falha ao processar a requisição." });
    });
    const nuvemConfigurada = Boolean(configuracao.cloudApiUrl && configuracao.hubSyncToken && configuracao.hubDeviceId);
    const sincronizacao = configuracao.servico === "HUB" ? criarSincronizacao(api, db, nuvemConfigurada) : null;
    api.decorate("sincronizacao", sincronizacao);
    const hubVazio = configuracao.servico === "HUB" ? conferirHubVazio(db) : null;
    const io = criarSalas(api, db, configuracao.webOrigin, sincronizacao ? async (socket, rodeioId) => { socket.emit("sistema:sync_status", await sincronizacao.ler(rodeioId)); } : undefined, hubVazio);
    criarCanalMidia(api, db);
    const placar = criarPlacar(api, db);
    api.addHook("preClose", () => { io.disconnectSockets(true); io.engine.close(); });
    if (configuracao.servico === "HUB") registrarGuardaDaTroca(api, db, configuracao.hubDeviceId);
    if (hubVazio) registrarGuardaDoHubVazio(api, hubVazio);
    registrarAutenticacao(api, db, configuracao.servico);
    registrarConsultaPreFila(api, db);
    registrarConsultaModalidades(api, db);
    registrarPorteira(api, db, configuracao.servico);
    registrarPremios(api, db, configuracao.perfilTermico);
    registrarCreditos(api, db, configuracao.jwtSecret, configuracao.servico);
    const erp = configuracao.servico === "NUVEM" && configuracao.erp ? criarErp(configuracao.erp) : undefined;
    registrarFechamento(api, db, configuracao.servico, erp);
    registrarMidia(api, db, configuracao.servico);
    registrarPainel(api, db, configuracao.servico);
    registrarAuditoria(api, db);
    if (configuracao.servico === "HUB") {
      await placar.restaurar();
      registrarSnapshotPlacar(api, db);
      registrarSituacaoDoHub(api, db, configuracao.hubSyncToken, configuracao.hubDeviceId);
      registrarInicioDoParque(api, db);
      registrarBootstrap(api, db, configuracao.cloudApiUrl, configuracao.hubSyncToken, configuracao.hubDeviceId);
      registrarRecuperacaoHub(api, db, placar, configuracao.cloudApiUrl, configuracao.hubSyncToken, configuracao.hubDeviceId);
      registrarCaixa(api, db, configuracao.perfilTermico);
      registrarOrdem(api, db);
      registrarChamada(api, db);
      registrarJulgamentos(api, db, placar);
      registrarEstadoJurado(api, db);
      registrarEstadoNarrador(api, db);
      registrarDesfazer(api, db, placar);
      registrarDesfazerOffline(api, db);
      registrarRevisao(api, db, configuracao.jwtSecret, placar);
      registrarRecusadas(api, db, configuracao.jwtSecret);
      registrarWo(api, db, configuracao.jwtSecret, placar);
      registrarPrevia(api, db);
      registrarArmadas(api, db);
      registrarHomologacao(api, db, configuracao.jwtSecret);
      registrarAcordoRacha(api, db, configuracao.jwtSecret);
      registrarPremiacao(api, db, configuracao.jwtSecret);
      registrarPagamentoPremio(api, db);
      registrarContingencia(api, db);
      const diretorioBanco = await diretorioRealDoBanco(databaseUrl(configuracao.databaseUrl));
      registrarDiagnosticoBanco(api, db, diretorioBanco, configuracao.hubSyncToken, configuracao.hubDeviceId);
      registrarEnsaio(api, diretorioBanco, configuracao.hubSyncToken, configuracao.hubDeviceId);
      registrarGeracaoEvidencias(api, db, diretorioBanco, configuracao.hubSyncToken, configuracao.hubDeviceId, configuracao.cloudApiUrl);
      registrarTesteImpressora(api, db, configuracao.perfilTermico, configuracao.portalUrl, entrada.enviarImpressora, configuracao.hubSyncToken, configuracao.hubDeviceId);
      registrarTabletHub(api, configuracao.webOrigin, configuracao.hubSyncToken, configuracao.hubDeviceId);
      registrarColetaOperador(api, configuracao.hubSyncToken, configuracao.hubDeviceId);
      registrarTesteContingencia(api, diretorioBanco, configuracao.hubSyncToken, configuracao.hubDeviceId);
      registrarImpressaoOperador(api, configuracao.hubSyncToken, configuracao.hubDeviceId);
      registrarVerificacaoTabletOperador(api, configuracao.hubSyncToken, configuracao.hubDeviceId);
      registrarBalcao(api, db, configuracao.portalUrl, configuracao.perfilTermico);
      registrarConsultaBalcao(api, db, entrada.enviarImpressora !== undefined);
      await registrarImpressoes(api, db, configuracao.portalUrl, configuracao.perfilTermico, entrada.enviarImpressora);
      registrarDecisoesOnline(api, db);
      registrarEncerramento(api, db);
      registrarAcessosDoParque(api, db, configuracao.jwtSecret);
    }
    if (configuracao.servico === "NUVEM") {
      api.get("/api/v1/rodeios", async (request, reply) => {
        const sessao = await exigirSessao(db, request, ["PATRAO", "DIRETOR_CAMPEIRO", "TESOUREIRO", "SECRETARIA"]);
        const itens = await db.select({ id: rodeios.id, nome: rodeios.nome, status: rodeios.status, data_inicio: rodeios.data_inicio })
          .from(rodeios).where(eq(rodeios.tenant_id, sessao.tenantId)).orderBy(rodeios.data_inicio, rodeios.nome);
        return reply.header("cache-control", "no-store").send({ rodeios: itens });
      });
      api.get("/api/v1/rodeios/:id/canchas", async (request, reply) => {
        const params = z.strictObject({ id: uuidV7Schema }).safeParse(request.params);
        const consulta = z.strictObject({ todas: z.literal("1").optional() }).safeParse(request.query);
        if (!params.success || !consulta.success) return reply.code(422).send({ erro: "Rodeio inválido." });
        if (consulta.data.todas) {
          const sessao = await exigirSessao(db, request, PAPEIS_CADASTRO, params.data.id);
          const todas = await db.select({ id: canchas.id, nome: canchas.nome, codigo: canchas.codigo, ativa: canchas.ativa }).from(canchas)
            .where(and(eq(canchas.tenant_id, sessao.tenantId), eq(canchas.rodeio_id, params.data.id))).orderBy(canchas.nome);
          return reply.header("cache-control", "no-store").send({ canchas: todas });
        }
        const sessao = await exigirSessao(db, request, ["PATRAO", "DIRETOR_CAMPEIRO", "SECRETARIA", "JUIZ", "JUIZ_CHEFE"], params.data.id);
        const itens = await db.select({ id: canchas.id, nome: canchas.nome, codigo: canchas.codigo }).from(canchas)
          .where(and(eq(canchas.tenant_id, sessao.tenantId), eq(canchas.rodeio_id, params.data.id), eq(canchas.ativa, 1))).orderBy(canchas.nome);
        return reply.header("cache-control", "no-store").send({ canchas: itens });
      });
      const credenciais = criarCredenciais(db, configuracao.hubSyncCredentials, instalacao?.segredos ?? null);
      const pagamentos = configuracao.pagamentos ? criarPagamentos(configuracao.pagamentos) : undefined;
      registrarSaude(api, client);
      registrarCadastro(api, db);
      registrarOrganizacao(api, db);
      registrarPatrocinadores(api, db);
      registrarEquipe(api, db, configuracao.jwtSecret);
      const gestaoctg = configuracao.gestaoctg ? criarGestaoCtg(configuracao.gestaoctg) : undefined;
      registrarPlataforma(api, db, configuracao.jwtSecret, gestaoctg, pagamentos);
      registrarMinhaEntidade(api, db, gestaoctg, pagamentos);
      registrarRecebimento(api, db, pagamentos);
      registrarAcesso(api, db, { segredo: configuracao.jwtSecret, webOrigin: configuracao.webOrigin, email: configuracao.email ? criarEmail(configuracao.email) : undefined });
      registrarCheckout(api, db, pagamentos);
      registrarBuscaEntidades(api, db);
      registrarCadastroEntidades(api, db);
      registrarWebhooks(api, db, pagamentos);
      acompanharMercadoPago(api, db, pagamentos);
      registrarFechamentoNuvem(api, db, erp);
      registrarPreFilaPublica(api, db);
      registrarRecompraPublica(api, db);
      registrarSnapshot(api, db, credenciais);
      registrarEventos(api, db, credenciais);
      registrarReenvio(api, db, credenciais);
      registrarEntradas(api, db, credenciais);
      registrarTrocaDeHub(api, db, instalacao !== null);
      registrarComputadores(api, db, instalacao);
      if (instalacao) registrarMaquinaDoParque(api, db, instalacao, credenciais, configuracao.webOrigin);
      registrarRecuperacaoNuvem(api, db, credenciais);
      registrarRecepcaoEvidencias(api, db, credenciais);
      registrarConfirmacaoImpressora(api, db, credenciais);
      registrarSessaoJurado(api, db, credenciais);
      registrarConfirmacaoTablet(api, db, credenciais);
      registrarConfirmacaoContingencia(api, db, credenciais);
      registrarLiberacao(api, db, credenciais);
      registrarInicioRodeio(api, db, configuracao.jwtSecret);
      registrarAutorizacaoColeta(api, db, credenciais);
      registrarAutorizacaoImpressora(api, db, credenciais);
      registrarAutorizacaoTablet(api, db, credenciais);
    }

    api.get("/api/v1/rodeios/:id/preflight", async (request, reply) => {
      const params = z.object({ id: uuidV7Schema }).safeParse(request.params);
      if (!params.success) return reply.code(422).send({ erro: "Rodeio inválido." });
      const sessao = await exigirSessao(db, request, ["PATRAO", "DIRETOR_CAMPEIRO", "SECRETARIA"], params.data.id);
      reply.header("cache-control", "no-store");
      const [checklist] = await db.select().from(preflight_checklists)
        .where(and(eq(preflight_checklists.rodeio_id, params.data.id), eq(preflight_checklists.tenant_id, sessao.tenantId)));
      return { aprovado: checklist?.aprovado === 1, checklist: checklist ?? null };
    });

    await api.ready();
    return api;
  } catch (erro) {
    await api.close();
    throw erro;
  }
}
