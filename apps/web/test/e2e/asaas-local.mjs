import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { v7 } from "uuid";

// O outro lado do pagamento: um servidor HTTP local que segue a documentação pública do Asaas, com contas, cobranças e avisos inventados. Não substitui um teste no ambiente deles.
const CHAVE = "$aact_hmlg_chave-exclusiva-do-teste-e2e", TOKEN = "token-do-webhook-exclusivo-do-teste-e2e-sem-dados-reais", PUBLICA = "https://api.exemplo.com.br";
/** O Asaas devolve isto na criação da conta. Não pode ser guardado nem chegar a um navegador. */
export const CHAVE_DO_CTG = "$aact_hmlg_chave-da-conta-do-ctg-que-ninguem-pode-guardar";
export const SEGREDOS = [CHAVE, TOKEN, CHAVE_DO_CTG];

/**
 * `publica`: endereço em que a nuvem recebe os avisos. `escuta`: rede em que atende, quando a nuvem não está nesta máquina.
 * `modo`: NORMAL responde; RECUSA devolve motivo, como faz com e-mail repetido; PERDE_RESPOSTA grava e some; FORA_DO_AR não atende.
 * `combinado`: o que os avisos usam. A nuvem instalada pelo comando cria o próprio token e só é achada depois, com `pedir`.
 */
export async function subirAsaas({ publica = PUBLICA, escuta = "127.0.0.1" } = {}) {
  const combinado = { token: TOKEN, pedir: fetch };
  const estado = { modo: "NORMAL", contas: [], clientes: [], cobrancas: [] };
  const servidor = createServer((pedido, resposta) => {
    const partes = [], enviar = (status, corpo) => resposta.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(corpo)), sumir = () => void pedido.socket.destroy();
    pedido.on("data", parte => partes.push(parte)).on("end", () => {
      const { pathname, searchParams } = new URL(pedido.url, "http://asaas.local"), qual = `${pedido.method} ${pathname}`, corpo = partes.length ? JSON.parse(Buffer.concat(partes).toString("utf8")) : null;
      if (estado.modo === "FORA_DO_AR") return sumir();
      if (pedido.headers.access_token !== CHAVE) return enviar(401, { errors: [{ code: "invalid_access_token", description: "A chave de API é inválida" }] });
      if (qual === "GET /v3/accounts") return enviar(200, { object: "list", hasMore: false, data: estado.contas.filter(({ cpfCnpj }) => cpfCnpj === searchParams.get("cpfCnpj")).map(({ id, walletId, email, cpfCnpj }) => ({ object: "account", id, walletId, email, cpfCnpj })) });
      if (qual === "POST /v3/accounts") {
        if (estado.modo === "RECUSA") return enviar(400, { errors: [{ code: "invalid_email", description: `O email ${corpo.email} já está em uso.` }] });
        const conta = { ...corpo, id: randomUUID(), walletId: randomUUID().toUpperCase() }; estado.contas.push(conta);
        if (estado.modo === "PERDE_RESPOSTA") return sumir();
        return enviar(200, { object: "account", id: conta.id, walletId: conta.walletId, email: conta.email, cpfCnpj: conta.cpfCnpj, apiKey: CHAVE_DO_CTG, accessToken: { id: "1", apiKey: CHAVE_DO_CTG } });
      }
      if (qual === "POST /v3/customers") { estado.clientes.push(corpo); return enviar(200, { object: "customer", id: `cus_${String(estado.clientes.length).padStart(6, "0")}` }); }
      if (qual === "GET /v3/payments") return enviar(200, { object: "list", hasMore: false, data: estado.cobrancas.filter(({ externalReference }) => externalReference === searchParams.get("externalReference")) });
      if (qual === "POST /v3/payments") {
        const id = `pay_${String(estado.cobrancas.length + 1).padStart(6, "0")}`, cobranca = { ...corpo, id, deleted: false, invoiceUrl: `https://sandbox.asaas.com/i/${id}` }; estado.cobrancas.push(cobranca);
        return enviar(200, { object: "payment", ...cobranca });
      }
      if (/^GET \/v3\/payments\/pay_\d+\/pixQrCode$/.test(qual)) return enviar(200, { encodedImage: "aW1hZ2Vt", payload: `00020101021226-pix-do-teste-e2e-${pathname.split("/")[3]}`, expirationDate: "2027-12-31 23:59:59" });
      return enviar(404, { errors: [{ code: "not_found", description: "" }] });
    });
  });
  await new Promise(pronto => servidor.listen(0, escuta, pronto));
  const mandar = async (origem, caminho, token, corpo) => { const resposta = await combinado.pedir(`${origem}${caminho}`, { method: "POST", headers: { "content-type": "application/json", "asaas-access-token": token }, body: JSON.stringify({ id: `evt_${v7()}`, ...corpo }) }), lido = await resposta.json(); if (!resposta.ok) throw new Error(`Aviso recusado: ${resposta.status} ${JSON.stringify(lido)}`); return lido.situacao; };
  let relogio = Date.now();
  /** Aviso sobre a conta, no endereço e com o token que o nosso serviço combinou na abertura. */
  const avisarConta = (origem, conta, event, partes) => {
    const [{ url, authToken }] = conta.webhooks; relogio += 1000;
    return mandar(origem, url.slice(publica.length), authToken, { event, dateCreated: new Date(relogio).toISOString().slice(0, 19).replace("T", " "), account: { id: conta.id, ownerId: null }, accountStatus: { id: "1", commercialInfo: "PENDING", bankAccountInfo: "PENDING", documentation: "PENDING", general: "PENDING", ...partes } });
  };
  /** Aviso sobre a última cobrança. O repasse vai com a situação pedida. */
  const avisarCobranca = (origem, event, repasse, taxa = 0.99) => {
    const { id, value, externalReference, billingType, split } = estado.cobrancas.at(-1);
    return mandar(origem, "/api/v1/financeiro/webhooks/asaas", combinado.token, { event, payment: { id, value, netValue: Number((value - taxa).toFixed(2)), billingType, status: "RECEIVED", externalReference, split: split.map((item, i) => ({ id: `split_${i + 1}`, ...item, status: repasse })) } });
  };
  return {
    estado, combinado, avisarConta, avisarCobranca, porta: servidor.address().port, chave: CHAVE,
    nuvem: { PAYMENT_PROVIDER: "ASAAS", ASAAS_API_URL: `http://127.0.0.1:${servidor.address().port}`, ASAAS_API_KEY: CHAVE, ASAAS_WEBHOOK_TOKEN: TOKEN, PUBLIC_API_URL: publica, ASAAS_ALERT_EMAIL: "avisos@exemplo.com.br" },
    fechar: async () => { servidor.closeAllConnections(); await new Promise(pronto => servidor.close(pronto)); },
  };
}
