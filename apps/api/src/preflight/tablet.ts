import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Socket } from "socket.io";
import { z } from "zod";
import { utcTimestampSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { conferirToken } from "../sync/snapshot.js";
import { validarSessaoJurado } from "./sessao-jurado.js";

const pedidoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, rodeio_id: uuidV7Schema, cancha_id: uuidV7Schema });
const verificacaoSchema = pedidoSchema.extend({ codigo_hash: z.string().regex(/^[0-9a-f]{64}$/).optional() });
const medidaSchema = z.strictObject({ contexto_seguro: z.boolean(), service_worker: z.boolean(), armazenamento_local: z.boolean() });
const conteudoSchema = pedidoSchema.extend({ versao: z.literal(2), ambiente: medidaSchema.extend({ https: z.boolean() }), tenant_id: uuidV7Schema, usuario_id: uuidV7Schema, device_id: uuidV7Schema,
  sessao_id: uuidV7Schema, codigo_hash: z.string().regex(/^[0-9a-f]{64}$/), ping_em: utcTimestampSchema, verificado_em: utcTimestampSchema });
export const provaTabletSchema = z.strictObject({ conteudo: conteudoSchema, assinatura: z.string().regex(/^[0-9a-f]{64}$/) });
type Conteudo = z.infer<typeof conteudoSchema>;
const serializar = (c: Conteudo) => JSON.stringify(["gestao-campeira-preflight-tablet-v2", c.versao, c.client_mutation_id, c.tenant_id, c.rodeio_id, c.cancha_id, c.usuario_id, c.device_id, c.sessao_id, c.codigo_hash, c.ambiente.https, c.ambiente.contexto_seguro, c.ambiente.service_worker, c.ambiente.armazenamento_local, c.ping_em, c.verificado_em]);
const assinar = (c: Conteudo, token: string) => createHmac("sha256", token).update(serializar(c)).digest("hex");
export function verificarProvaTablet(prova: z.infer<typeof provaTabletSchema>, token: string): boolean {
  return timingSafeEqual(Buffer.from(assinar(prova.conteudo, token), "hex"), Buffer.from(prova.assinatura, "hex"));
}

type Sessao = NonNullable<ReturnType<typeof validarSessaoJurado>>;
type Presenca = { sessao: Sessao; pingEm: string | null; codigoHash: string | null; ambiente: Conteudo["ambiente"] };

export function registrarTabletHub(api: FastifyInstance, webOrigin: string, token?: string, deviceId?: string): void {
  const namespace = api.salas.of("/preflight");
  const autorizados = new WeakMap<Socket, Sessao>();
  const presencas = new Map<string, Presenca>();
  namespace.use((socket, next) => {
    if (!token || !deviceId) return next(new Error("Pré-voo não configurado."));
    const sessao = validarSessaoJurado(socket.handshake.auth.sessao, token, deviceId);
    if (!sessao) return next(new Error("Sessão de pré-voo inválida."));
    autorizados.set(socket, sessao);
    return next();
  });
  namespace.on("connection", (socket) => {
    const sessao = autorizados.get(socket);
    if (!sessao) { socket.disconnect(true); return; }
    if ([...presencas.values()].filter((item) => item.sessao.usuario_id === sessao.usuario_id && item.sessao.tenant_id === sessao.tenant_id).length >= 3) { socket.disconnect(true); return; }
    // O endereço da página vem do navegador na abertura da conexão. HTTP em localhost também é contexto seguro, mas não prova o acesso pela rede do rodeio.
    const https = webOrigin.startsWith("https://") && socket.handshake.headers.origin === webOrigin;
    const item: Presenca = { sessao, pingEm: null, codigoHash: null, ambiente: { https, contexto_seguro: false, service_worker: false, armazenamento_local: false } };
    presencas.set(socket.id, item);
    const timer = setTimeout(() => socket.disconnect(true), Math.max(0, Date.parse(sessao.expira_em) - Date.now()));
    timer.unref();
    socket.once("disconnect", () => { clearTimeout(timer); presencas.delete(socket.id); });
    socket.on("preflight:ping", (...dados: unknown[]) => {
      const confirmar = dados.at(-1), medida = medidaSchema.safeParse(dados[0]);
      if (Date.now() >= Date.parse(sessao.expira_em)) { socket.disconnect(true); return; }
      if (item.pingEm && Date.now() - Date.parse(item.pingEm) < 1000) { if (typeof confirmar === "function") confirmar({ ok: false }); return; }
      item.pingEm = new Date().toISOString();
      item.ambiente = { https, ...(medida.success ? medida.data : { contexto_seguro: false, service_worker: false, armazenamento_local: false }) };
      const codigo = `TC-${randomBytes(8).toString("hex").toUpperCase()}`;
      item.codigoHash = createHash("sha256").update(codigo).digest("hex");
      if (typeof confirmar === "function") confirmar({ ok: true, codigo });
    });
  });
  api.addHook("onClose", () => { namespace.disconnectSockets(true); presencas.clear(); });
  api.post("/api/v1/preflight/tablet/verificar", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!token || !deviceId) return reply.code(503).send({ erro: "Identidade e credencial do Hub não configuradas." });
    if (!conferirToken(request.headers.authorization, token)) return reply.code(401).send({ erro: "Credencial de serviço inválida." });
    const pedido = verificacaoSchema.safeParse(request.body);
    if (!pedido.success) return reply.code(422).send({ erro: "Confira os dados da cancha." });
    const agora = Date.now();
    const candidatos = [...presencas.entries()].filter(([id, item]) => namespace.sockets.has(id) && item.pingEm && agora - Date.parse(item.pingEm) <= 60_000
      && Date.parse(item.sessao.expira_em) > agora && item.sessao.rodeio_id === pedido.data.rodeio_id && item.sessao.cancha_id === pedido.data.cancha_id
      && (!pedido.data.codigo_hash || item.codigoHash === pedido.data.codigo_hash));
    candidatos.sort((a, b) => Date.parse(b[1].pingEm ?? "") - Date.parse(a[1].pingEm ?? ""));
    const selecionada = candidatos[0]?.[1];
    if (!selecionada?.pingEm || !selecionada.codigoHash) return reply.code(409).send({ erro: "Nenhum jurado conectado recentemente nesta cancha." });
    const conteudo = conteudoSchema.parse({ ...pedido.data, versao: 2, ambiente: selecionada.ambiente, tenant_id: selecionada.sessao.tenant_id, usuario_id: selecionada.sessao.usuario_id,
      device_id: deviceId, sessao_id: selecionada.sessao.client_mutation_id, codigo_hash: selecionada.codigoHash, ping_em: selecionada.pingEm, verificado_em: new Date(agora).toISOString() });
    return reply.header("cache-control", "no-store").send({ prova: { conteudo, assinatura: assinar(conteudo, token) }, aprova_preflight: false });
  });
}
