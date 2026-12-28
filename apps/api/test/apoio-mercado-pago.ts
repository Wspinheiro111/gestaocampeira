import { createHash, createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import { z } from "zod";

const comFuso = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}-03:00$/), documento = z.strictObject({ type: z.enum(["CPF", "CNPJ"]), number: z.string().regex(/^(\d{11}|\d{14})$/) });
const centavos = z.number().positive().refine((valor) => Number(valor.toFixed(2)) === valor);
// Só os campos e os limites que a documentação descreve: um nome errado ou um campo a mais do nosso lado reprova aqui.
const pixSchema = z.strictObject({
  transaction_amount: centavos, description: z.string().min(1), payment_method_id: z.literal("pix"), external_reference: z.string().max(64), date_of_expiration: comFuso, application_fee: centavos.optional(),
  payer: z.strictObject({ email: z.email(), first_name: z.string().min(1), last_name: z.string().min(1), identification: documento }),
});
const paginaSchema = z.strictObject({
  items: z.array(z.strictObject({ id: z.string(), title: z.string().min(1), quantity: z.literal(1), currency_id: z.literal("BRL"), unit_price: centavos })).length(1), external_reference: z.string().max(64), marketplace_fee: centavos.optional(),
  payer: z.strictObject({ name: z.string().min(1), surname: z.string().min(1), email: z.email(), identification: documento }),
  payment_methods: z.strictObject({ excluded_payment_types: z.array(z.strictObject({ id: z.enum(["ticket", "bank_transfer", "atm", "debit_card", "prepaid_card", "credit_card"]) })), installments: z.number().int().min(1).max(12) }),
  expires: z.literal(true), expiration_date_to: comFuso, back_urls: z.strictObject({ success: z.url(), pending: z.url(), failure: z.url() }).optional(), auto_return: z.literal("approved").optional(),
});
const credenciais = { client_id: z.string(), client_secret: z.string() };
const tokenSchema = z.discriminatedUnion("grant_type", [
  z.strictObject({ ...credenciais, grant_type: z.literal("authorization_code"), code: z.string(), redirect_uri: z.url(), code_verifier: z.string().min(43).max(128) }),
  z.strictObject({ ...credenciais, grant_type: z.literal("refresh_token"), refresh_token: z.string() }),
]);
type Pagamento = {
  id: number; status: string; status_detail: string; external_reference: string | null; collector_id: number; payment_method_id: string; payment_type_id: string; transaction_amount: number; transaction_amount_refunded: number; live_mode: boolean;
  transaction_details: { net_received_amount: number; total_paid_amount: number }; fee_details: { type: string; amount: number; fee_payer: string }[]; money_release_date: string | null; application_fee: number;
  point_of_interaction: { transaction_data: { qr_code: string | null } };
};
type Vendedor = { conta: number; email: string; acesso: string; renovacao: string };
type Codigo = { conta: number; desafio: string; redirect_uri: string; usado: boolean };
export type EstadoMercadoPago = {
  modo: "NORMAL" | "FORA_DO_AR" | "PERDE_RESPOSTA"; pagamentos: Pagamento[]; pix: z.infer<typeof pixSchema>[]; paginas: (z.infer<typeof paginaSchema> & { id: string; conta: number })[]; vendedores: Map<number, Vendedor>; codigos: Map<string, Codigo>;
  chaves: Map<string, number>; duracao: number; pedidos: { metodo: string; caminho: string; cabecalhos: IncomingMessage["headers"] }[];
};
const novoEstado = (): EstadoMercadoPago => ({ modo: "NORMAL", pagamentos: [], pix: [], paginas: [], vendedores: new Map(), codigos: new Map(), chaves: new Map(), duracao: 15_552_000, pedidos: [] });

export const CLIENTE_MP = "1234567890123456", SEGREDO_CLIENTE_MP = "segredo-da-aplicacao-exclusivo-de-teste", SEGREDO_AVISO_MP = "assinatura-dos-avisos-exclusiva-de-teste", PORTAL_MP = "https://rodeio.exemplo.com.br";
export const TAXAS_MP = { pix: { fixoCentavos: 0, percentualBps: 99 }, cartao: { fixoCentavos: 0, percentualBps: 498 }, cartao_parcelado: { fixoCentavos: 0, percentualBps: 498 } };
const reais = (valor: number) => Number(valor.toFixed(2));

/** Servidor local escrito a partir da documentação pública do Mercado Pago. Prova o nosso lado do contrato; não substitui um teste com as credenciais de teste deles. */
export async function subirMercadoPago() {
  let estado = novoEstado(), proximo = 90_000_000_001;
  const criarPagamento = (conta: number, dados: { valor: number; referencia: string | null; plataforma: number; tipo: "pix" | "cartao" }): Pagamento => {
    const pagamento: Pagamento = {
      id: proximo++, status: "pending", status_detail: "pending_waiting_transfer", external_reference: dados.referencia, collector_id: conta, payment_method_id: dados.tipo === "pix" ? "pix" : "master", payment_type_id: dados.tipo === "pix" ? "bank_transfer" : "credit_card",
      transaction_amount: dados.valor, transaction_amount_refunded: 0, live_mode: true, transaction_details: { net_received_amount: 0, total_paid_amount: dados.valor }, fee_details: [], money_release_date: null, application_fee: dados.plataforma,
      point_of_interaction: { transaction_data: { qr_code: dados.tipo === "pix" ? `00020126580014br.gov.bcb.pix-mercado-pago-${proximo}` : null } },
    };
    estado.pagamentos.push(pagamento);
    return pagamento;
  };
  const servidor = createServer((request, response) => {
    const responder = (status: number, corpo: object) => { response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(corpo)); };
    void (async () => {
      const url = new URL(request.url ?? "/", "http://mercadopago.local"), metodo = request.method ?? "GET", partes: Buffer[] = [];
      for await (const parte of request) partes.push(Buffer.from(parte));
      const corpo: unknown = partes.length ? JSON.parse(Buffer.concat(partes).toString("utf8")) : null;
      estado.pedidos.push({ metodo, caminho: url.pathname, cabecalhos: request.headers });
      if (estado.modo === "FORA_DO_AR") return void request.socket.destroy();
      if (metodo === "POST" && url.pathname === "/oauth/token") {
        const pedido = tokenSchema.parse(corpo), recusar = () => responder(400, { error: "invalid_grant", message: "código ou renovação sem validade", status: 400 });
        if (pedido.client_id !== CLIENTE_MP || pedido.client_secret !== SEGREDO_CLIENTE_MP) return responder(401, { error: "invalid_client" });
        let conta: number;
        if (pedido.grant_type === "authorization_code") {
          const codigo = estado.codigos.get(pedido.code);
          if (!codigo || codigo.usado || codigo.redirect_uri !== pedido.redirect_uri || createHash("sha256").update(pedido.code_verifier).digest("base64url") !== codigo.desafio) return recusar();
          codigo.usado = true; conta = codigo.conta;
        } else {
          const dono = [...estado.vendedores.values()].find(({ renovacao }) => renovacao === pedido.refresh_token);
          if (!dono) return recusar();
          conta = dono.conta;
        }
        const vendedor = { conta, email: `ctg-${conta}@exemplo.com.br`, acesso: `APP_USR-acesso-${randomUUID()}`, renovacao: `TG-renovacao-${randomUUID()}` };
        estado.vendedores.set(conta, vendedor);
        return responder(200, { access_token: vendedor.acesso, refresh_token: vendedor.renovacao, token_type: "Bearer", expires_in: estado.duracao, scope: "offline_access read write", user_id: conta, public_key: "APP_USR-publica", live_mode: true });
      }
      const vendedor = [...estado.vendedores.values()].find(({ acesso }) => request.headers.authorization === `Bearer ${acesso}`);
      if (!vendedor) return responder(401, { message: "invalid access token", error: "unauthorized", status: 401, cause: [] });
      if (metodo === "GET" && url.pathname === "/users/me") return responder(200, { id: vendedor.conta, email: vendedor.email, nickname: "CTG" });
      if (metodo === "GET" && url.pathname === "/v1/payments/search") {
        const referencia = url.searchParams.get("external_reference");
        return responder(200, { paging: { total: 0, limit: 30, offset: 0 }, results: estado.pagamentos.filter(({ collector_id, external_reference }) => collector_id === vendedor.conta && external_reference === referencia).reverse() });
      }
      const lido = /^\/v1\/payments\/(\d+)$/.exec(url.pathname)?.[1];
      if (metodo === "GET" && lido) {
        const pagamento = estado.pagamentos.find(({ id, collector_id }) => String(id) === lido && collector_id === vendedor.conta);
        return pagamento ? responder(200, { ...pagamento, atributoNovo: "o Mercado Pago pode acrescentar campos" }) : responder(404, { message: "Payment not found", error: "not_found", status: 404, cause: [{ code: 2000, description: "Payment not found" }] });
      }
      if (metodo === "POST" && url.pathname === "/v1/payments") {
        const chave = request.headers["x-idempotency-key"], pedido = pixSchema.parse(corpo);
        if (typeof chave !== "string") return responder(400, { error: "bad_request", cause: [{ code: 4292, description: "Header X-Idempotency-Key can't be null" }] });
        const prazo = Date.parse(pedido.date_of_expiration) - Date.now();
        if (prazo < 30 * 60_000 || prazo > 30 * 86_400_000) return responder(400, { error: "bad_request", cause: [{ code: 23, description: "date_of_expiration" }] });
        const repetido = estado.pagamentos.find(({ id }) => id === estado.chaves.get(chave));
        if (!repetido) estado.pix.push(pedido);
        const pagamento = repetido ?? criarPagamento(vendedor.conta, { valor: pedido.transaction_amount, referencia: pedido.external_reference, plataforma: pedido.application_fee ?? 0, tipo: "pix" });
        estado.chaves.set(chave, pagamento.id);
        if (estado.modo === "PERDE_RESPOSTA") return void request.socket.destroy();
        return responder(201, pagamento);
      }
      if (metodo === "POST" && url.pathname === "/checkout/preferences") {
        const pagina = { ...paginaSchema.parse(corpo), id: `${vendedor.conta}-${randomUUID()}`, conta: vendedor.conta };
        estado.paginas.push(pagina);
        return responder(201, { ...pagina, init_point: `https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=${pagina.id}` });
      }
      return responder(404, { error: "not_found" });
    })().catch(() => responder(500, {}));
  });
  await new Promise<void>((pronto) => { servidor.listen(0, "127.0.0.1", pronto); });
  const { port } = z.object({ port: z.number() }).parse(servidor.address()), apiUrl = `http://127.0.0.1:${port}`;
  return {
    get estado() { return estado; },
    config: { provedor: "MERCADO_PAGO", clienteId: CLIENTE_MP, clienteSegredo: SEGREDO_CLIENTE_MP, segredoWebhook: SEGREDO_AVISO_MP, senhaGuarda: "guarda-exclusiva-de-teste-com-mais-de-32-letras", apiUrl, autorizacaoUrl: "https://auth.mercadopago.com", portal: PORTAL_MP, teste: false, taxas: TAXAS_MP } as const,
    /** O que acontece no site deles: o patrão entra na conta e autoriza. */
    autorizar(endereco: string, conta: number) {
      const url = new URL(endereco), campos = z.strictObject({ client_id: z.literal(CLIENTE_MP), response_type: z.literal("code"), platform_id: z.literal("mp"), state: z.string(), redirect_uri: z.url(), code_challenge: z.string().length(43), code_challenge_method: z.literal("S256") }).parse(Object.fromEntries(url.searchParams));
      const codigo = `TG-${randomUUID()}`;
      estado.codigos.set(codigo, { conta, desafio: campos.code_challenge, redirect_uri: campos.redirect_uri, usado: false });
      return { codigo, estado: campos.state };
    },
    /** Venda feita direto na conta do CTG ou na página de pagamento. */
    criarPagamento,
    /** Tira a taxa deles e a parte da plataforma, nesta ordem, como a documentação da divisão 1:1 descreve. */
    aprovar(pagamento: Pagamento, taxa: number, liberado = new Date()) {
      Object.assign(pagamento, { status: "approved", status_detail: "accredited", money_release_date: liberado.toISOString().replace("Z", "+00:00"), transaction_details: { ...pagamento.transaction_details, net_received_amount: reais(pagamento.transaction_amount - taxa - pagamento.application_fee) },
        fee_details: [{ type: "mercadopago_fee", amount: taxa, fee_payer: "collector" }, ...(pagamento.application_fee ? [{ type: "application_fee", amount: pagamento.application_fee, fee_payer: "collector" }] : [])] });
    },
    /** Endereço, cabeçalhos e corpo do aviso, assinados como o painel deles assina. */
    aviso(pagamento: { id: number | string }, conta: number, mudancas: object = {}) {
      const id = String(pagamento.id), pedido = randomUUID(), ts = String(Date.now());
      return {
        url: `/api/v1/financeiro/webhooks/mercado-pago?data.id=${id}&type=payment`,
        headers: { "x-request-id": pedido, "x-signature": `ts=${ts},v1=${createHmac("sha256", SEGREDO_AVISO_MP).update(`id:${id.toLowerCase()};request-id:${pedido};ts:${ts};`).digest("hex")}` },
        payload: { id: proximo++, live_mode: true, type: "payment", date_created: new Date().toISOString(), user_id: conta, api_version: "v1", action: "payment.updated", data: { id }, ...mudancas },
      };
    },
    zerar: () => { estado = novoEstado(); },
    fechar: async () => { servidor.closeAllConnections(); await new Promise<void>((pronto) => { servidor.close(() => pronto()); }); },
  };
}
export type MercadoPagoLocal = Awaited<ReturnType<typeof subirMercadoPago>>;
