import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const base = {
  customer: z.string(), billingType: z.enum(["PIX", "CREDIT_CARD"]), dueDate: z.iso.date(), description: z.string().max(500), externalReference: z.string(),
  split: z.array(z.strictObject({ walletId: z.string(), fixedValue: z.number() })),
};
// Parcelamento: `installmentCount` com um só dos dois valores, e nunca junto com `value`.
const cobrancaSchema = z.union([z.strictObject({ ...base, value: z.number() }), z.strictObject({ ...base, installmentCount: z.number().int().min(2).max(21), installmentValue: z.number() })]);
// Só os campos e os limites que a documentação descreve: um nome errado ou um campo a mais do nosso lado reprova aqui.
const contaSchema = z.strictObject({
  name: z.string().min(1), email: z.email(), cpfCnpj: z.string().length(14), companyType: z.enum(["MEI", "LIMITED", "INDIVIDUAL", "ASSOCIATION"]), mobilePhone: z.string().regex(/^\d{11}$/), incomeValue: z.number().positive(),
  address: z.string().min(1), addressNumber: z.string().min(1), complement: z.string().optional(), province: z.string().min(1), postalCode: z.string().regex(/^\d{8}$/),
  webhooks: z.array(z.strictObject({
    name: z.string().min(1), url: z.url(), email: z.email(), enabled: z.literal(true), interrupted: z.literal(false), apiVersion: z.literal(3), authToken: z.string().min(32).max(255), sendType: z.enum(["SEQUENTIALLY", "NON_SEQUENTIALLY"]),
    events: z.array(z.string().startsWith("ACCOUNT_STATUS_")).min(1),
  })).max(10),
  accessTokenConfig: z.strictObject({ name: z.string().min(1), expirationDate: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/), permissions: z.array(z.strictObject({ name: z.string(), scope: z.enum(["READ", "READ_WRITE"]) })).min(1) }),
});
type Modo = "NORMAL" | "FORA_DO_AR" | "PERDE_RESPOSTA" | "RECUSA";
type Cobranca = { [campo in keyof typeof base]: z.infer<(typeof base)[campo]> } & { value: number; installment: string | null; installmentNumber: number | null; id: string; deleted: boolean; invoiceUrl: string };
type Conta = { id: string; walletId: string; email: string; cpfCnpj: string; pedido: z.infer<typeof contaSchema> | null };
export type EstadoAsaas = { modo: Modo; cobrancas: Cobranca[]; clientes: unknown[]; contas: Conta[]; pedidos: { metodo: string; caminho: string; cabecalhos: IncomingMessage["headers"] }[]; /** Segura as consultas até o teste liberar. */ espera: Promise<void> | null };

export const CHAVE_ASAAS = "$aact_hmlg_chave-exclusiva-de-teste", TOKEN_WEBHOOK = "token-do-webhook-exclusivo-para-teste-automatizado";
export const TAXAS = { pix: { fixoCentavos: 199, percentualBps: 0 }, cartao: { fixoCentavos: 49, percentualBps: 299 } };
/** O que o Asaas devolve na criação da conta e nunca pode ser guardado nem mostrado. */
export const CHAVE_DA_CONTA = "$aact_hmlg_chave-da-conta-do-ctg-que-ninguem-pode-guardar";

const lerCorpo = async (request: IncomingMessage): Promise<unknown> => {
  const partes: Buffer[] = [];
  for await (const parte of request) partes.push(Buffer.from(parte));
  return JSON.parse(Buffer.concat(partes).toString("utf8"));
};

/** Servidor local escrito a partir da documentação pública do Asaas. Prova o nosso lado do contrato; não substitui um teste no sandbox deles. */
export async function subirAsaas() {
  const estado: EstadoAsaas = { modo: "NORMAL", cobrancas: [], clientes: [], contas: [], pedidos: [], espera: null };
  const provedor = createServer((request, response) => {
    const responder = (status: number, corpo: object) => { response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(corpo)); };
    void (async () => {
      const url = new URL(request.url ?? "/", "http://asaas.local"), metodo = request.method ?? "GET", { modo, cobrancas, clientes, contas } = estado;
      estado.pedidos.push({ metodo, caminho: url.pathname, cabecalhos: request.headers });
      if (request.headers.access_token !== CHAVE_ASAAS) return responder(401, { errors: [{ code: "invalid_access_token", description: "A chave de API é inválida" }] });
      if (modo === "FORA_DO_AR") return void request.socket.destroy();
      if (metodo === "GET" && url.pathname === "/v3/payments") {
        await estado.espera;
        return responder(200, { object: "list", hasMore: false, data: cobrancas.filter(({ externalReference, installment }) => url.searchParams.has("installment") ? installment === url.searchParams.get("installment") : externalReference === url.searchParams.get("externalReference")).reverse() });
      }
      if (metodo === "POST" && url.pathname === "/v3/customers") { clientes.push(await lerCorpo(request)); return responder(200, { object: "customer", id: "cus_000001" }); }
      if (metodo === "POST" && url.pathname === "/v3/payments") {
        const corpo = cobrancaSchema.parse(await lerCorpo(request));
        if (modo === "RECUSA") return responder(400, { errors: [{ code: "invalid_customer", description: "O cliente Pagador de Teste 11144477735 não existe" }] });
        const parcelado = "installmentCount" in corpo, plano = parcelado ? `ins_${randomUUID()}` : null, quantas = parcelado ? corpo.installmentCount : 1, primeira = cobrancas.length;
        const { customer, billingType, dueDate, description, externalReference, split } = corpo;
        for (let numero = 1; numero <= quantas; numero += 1) {
          const id = `pay_${String(cobrancas.length + 1).padStart(6, "0")}`;
          cobrancas.push({ customer, billingType, dueDate, description, externalReference, split, value: parcelado ? corpo.installmentValue : corpo.value, installment: plano, installmentNumber: parcelado ? numero : null, id, deleted: false, invoiceUrl: `https://sandbox.asaas.com/i/${id}` });
        }
        if (modo === "PERDE_RESPOSTA") return void request.socket.destroy();
        return responder(200, { object: "payment", ...cobrancas[primeira], atributoNovo: "o Asaas pode acrescentar campos" });
      }
      if (metodo === "GET" && /^\/v3\/payments\/pay_\d+\/pixQrCode$/.test(url.pathname)) return responder(200, { encodedImage: "aW1hZ2Vt", payload: "00020101021226730014br.gov.bcb.pix-exemplo", expirationDate: "2027-12-22 23:59:59" });
      if (metodo === "GET" && url.pathname === "/v3/accounts") {
        await estado.espera;
        return responder(200, { object: "list", hasMore: false, data: contas.filter(({ cpfCnpj }) => cpfCnpj === url.searchParams.get("cpfCnpj")).map(({ pedido: _pedido, ...conta }) => ({ object: "account", ...conta, commercialInfoExpiration: null })) });
      }
      if (metodo === "POST" && url.pathname === "/v3/accounts") {
        const pedido = contaSchema.parse(await lerCorpo(request));
        if (modo === "RECUSA") return responder(400, { errors: [{ code: "invalid_email", description: "O email informado já está em uso." }, { code: "invalid_mobilePhone", description: "O celular informado é inválido." }] });
        const conta = { id: randomUUID(), walletId: randomUUID().toUpperCase(), email: pedido.email, cpfCnpj: pedido.cpfCnpj, pedido };
        contas.push(conta);
        if (modo === "PERDE_RESPOSTA") return void request.socket.destroy();
        return responder(200, { object: "account", id: conta.id, walletId: conta.walletId, email: conta.email, cpfCnpj: conta.cpfCnpj, apiKey: CHAVE_DA_CONTA, accessToken: { id: "1", apiKey: CHAVE_DA_CONTA } });
      }
      return responder(404, { errors: [{ code: "not_found", description: "" }] });
    })().catch(() => responder(500, {}));
  });
  await new Promise<void>((pronto) => { provedor.listen(0, "127.0.0.1", pronto); });
  const { port } = z.object({ port: z.number() }).parse(provedor.address());
  return {
    estado,
    config: { provedor: "ASAAS", apiUrl: `http://127.0.0.1:${port}`, chaveApi: CHAVE_ASAAS, tokenWebhook: TOKEN_WEBHOOK, apiPublica: "https://api.exemplo.com.br", emailAvisos: "avisos@exemplo.com.br", taxas: TAXAS } as const,
    zerar: () => { Object.assign(estado, { modo: "NORMAL", cobrancas: [], clientes: [], contas: [], pedidos: [], espera: null } satisfies EstadoAsaas); },
    fechar: async () => { provedor.closeAllConnections(); await new Promise<void>((pronto) => { provedor.close(() => pronto()); }); },
  };
}
export type AsaasLocal = Awaited<ReturnType<typeof subirAsaas>>;
