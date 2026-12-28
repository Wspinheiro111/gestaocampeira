import { createHash, createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";

// O outro lado do pagamento: páginas e API locais que seguem a documentação pública do Mercado Pago, com contas e pagamentos inventados. Não substitui um teste com as credenciais de teste deles.
const CLIENTE = "1234567890123456", SEGREDO = "segredo-da-aplicacao-exclusivo-do-teste-e2e", ASSINATURA = "assinatura-dos-avisos-exclusiva-do-teste-e2e", GUARDA = "guarda-exclusiva-do-teste-e2e-com-mais-de-32-letras";
const reais = valor => Number(valor.toFixed(2)), resumo = texto => createHash("sha256").update(texto).digest("base64url");

/** `contaDoCtg`: número da conta com que o patrão entra na página de autorização. */
export async function subirMercadoPago({ contaDoCtg = 555000111 } = {}) {
  const estado = { conta: contaDoCtg, codigos: new Map(), vendedores: new Map(), chaves: new Map(), pagamentos: [], paginas: [] }, segredos = [SEGREDO, ASSINATURA, GUARDA];
  let proximo = 90_000_000_001, origem = "";
  const criar = (conta, { valor, referencia, plataforma, tipo }) => {
    const pagamento = { id: proximo++, status: "pending", status_detail: "pending_waiting_transfer", external_reference: referencia, collector_id: conta, payment_method_id: tipo === "pix" ? "pix" : "master", payment_type_id: tipo === "pix" ? "bank_transfer" : "credit_card", transaction_amount: valor, transaction_amount_refunded: 0, live_mode: true,
      transaction_details: { net_received_amount: 0, total_paid_amount: valor }, fee_details: [], money_release_date: null, application_fee: plataforma, point_of_interaction: { transaction_data: { qr_code: tipo === "pix" ? `00020101021226-pix-mercado-pago-e2e-${proximo}` : null } } };
    estado.pagamentos.push(pagamento); return pagamento;
  };
  /** Tira a taxa deles e a parte da plataforma, nesta ordem, como a documentação da divisão 1:1 descreve. */
  const aprovar = (pagamento, percentual = pagamento.payment_method_id === "pix" ? 0.0099 : 0.0498) => {
    const taxa = reais(pagamento.transaction_amount * percentual), parte = pagamento.application_fee;
    Object.assign(pagamento, { status: "approved", status_detail: "accredited", money_release_date: new Date().toISOString().replace("Z", "+00:00"), transaction_details: { ...pagamento.transaction_details, net_received_amount: reais(pagamento.transaction_amount - taxa - parte) },
      fee_details: [{ type: "mercadopago_fee", amount: taxa, fee_payer: "collector" }, ...(parte ? [{ type: "application_fee", amount: parte, fee_payer: "collector" }] : [])] });
  };
  const servidor = createServer((pedido, resposta) => {
    const partes = [], json = (status, corpo) => resposta.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(corpo));
    const pagina = (titulo, corpo) => resposta.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><html lang="pt-BR"><title>${titulo}</title><h1>${titulo}</h1>${corpo}</html>`), ligacao = (endereco, texto) => `<p><a href="${endereco.replaceAll("&", "&amp;")}">${texto}</a></p>`;
    pedido.on("data", parte => partes.push(parte)).on("end", () => {
      const { pathname, searchParams } = new URL(pedido.url, origem), qual = `${pedido.method} ${pathname}`, corpo = partes.length ? JSON.parse(Buffer.concat(partes).toString("utf8")) : null;
      if (qual === "GET /authorization") {
        const de = nome => searchParams.get(nome) ?? "", volta = campos => `${de("redirect_uri")}?${new URLSearchParams({ ...campos, state: de("state") })}`;
        if (de("client_id") !== CLIENTE || de("response_type") !== "code" || de("code_challenge_method") !== "S256") return pagina("Aplicação inválida", "");
        const codigo = `TG-${randomUUID()}`; estado.codigos.set(codigo, { conta: estado.conta, desafio: de("code_challenge"), redirect: de("redirect_uri"), usado: false }); segredos.push(codigo);
        return pagina("Mercado Pago: autorizar o Gestão Campeira", ligacao(volta({ code: codigo }), "Autorizar") + ligacao(volta({ error: "access_denied" }), "Recusar"));
      }
      if (qual === "GET /pagar") {
        const preferencia = estado.paginas.find(({ id }) => id === searchParams.get("pref"));
        return pagina("Mercado Pago: pagar", ligacao(`${origem}/pago?pref=${preferencia.id}`, `Pagar R$ ${preferencia.items[0].unit_price}`));
      }
      if (qual === "GET /pago") {
        const preferencia = estado.paginas.find(({ id }) => id === searchParams.get("pref"));
        aprovar(criar(preferencia.conta, { valor: preferencia.items[0].unit_price, referencia: preferencia.external_reference, plataforma: preferencia.marketplace_fee ?? 0, tipo: "cartao" }));
        return pagina("Mercado Pago: pagamento aprovado", ligacao(`${preferencia.back_urls.success}&status=approved`, "Voltar ao site"));
      }
      if (qual === "POST /oauth/token") {
        if (corpo.client_id !== CLIENTE || corpo.client_secret !== SEGREDO) return json(401, { error: "invalid_client" });
        const codigo = estado.codigos.get(corpo.code), dono = [...estado.vendedores.values()].find(({ renovacao }) => renovacao === corpo.refresh_token);
        if (corpo.grant_type === "authorization_code" ? !codigo || codigo.usado || codigo.redirect !== corpo.redirect_uri || resumo(corpo.code_verifier) !== codigo.desafio : !dono) return json(400, { error: "invalid_grant", status: 400 });
        if (codigo) codigo.usado = true;
        const conta = codigo?.conta ?? dono.conta, vendedor = { conta, email: `ctg-${conta}@exemplo.com.br`, acesso: `APP_USR-acesso-${randomUUID()}`, renovacao: `TG-renovacao-${randomUUID()}` }; estado.vendedores.set(conta, vendedor); segredos.push(vendedor.acesso, vendedor.renovacao);
        return json(200, { access_token: vendedor.acesso, refresh_token: vendedor.renovacao, token_type: "Bearer", expires_in: 15_552_000, scope: "offline_access read write", user_id: conta, live_mode: true });
      }
      const vendedor = [...estado.vendedores.values()].find(({ acesso }) => pedido.headers.authorization === `Bearer ${acesso}`);
      if (!vendedor) return json(401, { message: "invalid access token", error: "unauthorized", status: 401, cause: [] });
      const dela = ({ collector_id }) => collector_id === vendedor.conta;
      if (qual === "GET /users/me") return json(200, { id: vendedor.conta, email: vendedor.email });
      if (qual === "GET /v1/payments/search") return json(200, { paging: { total: 0, limit: 30, offset: 0 }, results: estado.pagamentos.filter(item => dela(item) && item.external_reference === searchParams.get("external_reference")).reverse() });
      if (/^GET \/v1\/payments\/\d+$/.test(qual)) { const achado = estado.pagamentos.find(item => dela(item) && String(item.id) === pathname.split("/")[3]); return achado ? json(200, achado) : json(404, { error: "not_found", status: 404 }); }
      if (qual === "POST /v1/payments") {
        const chave = pedido.headers["x-idempotency-key"]; if (!chave) return json(400, { error: "bad_request" });
        const pagamento = estado.chaves.get(chave) ?? criar(vendedor.conta, { valor: corpo.transaction_amount, referencia: corpo.external_reference, plataforma: corpo.application_fee ?? 0, tipo: "pix" }); pagamento.pagador ??= corpo.payer.email; estado.chaves.set(chave, pagamento);
        return json(201, pagamento);
      }
      if (qual === "POST /checkout/preferences") { const nova = { ...corpo, id: `${vendedor.conta}-${randomUUID()}`, conta: vendedor.conta }; estado.paginas.push(nova); return json(201, { id: nova.id, init_point: `${origem}/pagar?pref=${nova.id}` }); }
      return json(404, { error: "not_found" });
    });
  });
  await new Promise(pronto => servidor.listen(0, "127.0.0.1", pronto)); origem = `http://127.0.0.1:${servidor.address().port}`;
  /** Aviso assinado como o painel deles assina. O nosso serviço não acredita nele: vai ler o pagamento na conta. */
  const avisar = async (nuvem, id, conta, mudancas = {}) => {
    const marca = randomUUID(), ts = String(Date.now()), resposta = await fetch(`${nuvem}/api/v1/financeiro/webhooks/mercado-pago?data.id=${id}&type=payment`, { method: "POST", headers: { "content-type": "application/json", "x-request-id": marca, "x-signature": `ts=${ts},v1=${createHmac("sha256", ASSINATURA).update(`id:${id};request-id:${marca};ts:${ts};`).digest("hex")}` },
      body: JSON.stringify({ id: proximo++, live_mode: true, type: "payment", date_created: new Date().toISOString(), user_id: conta, api_version: "v1", action: "payment.updated", data: { id: String(id) }, ...mudancas }) });
    if (!resposta.ok) throw new Error(`Aviso recusado: ${resposta.status} ${await resposta.text()}`);
  };
  return {
    estado, segredos, origem, aprovar, avisarPagamento: (nuvem, pagamento) => avisar(nuvem, pagamento.id, pagamento.collector_id),
    /** O CTG retira a autorização no painel dele: o acesso para de valer e chega o aviso. */
    retirarAutorizacao: async nuvem => { estado.vendedores.delete(estado.conta); await avisar(nuvem, estado.conta, estado.conta, { type: "mp-connect", action: "application.deauthorized" }); },
    nuvem: { MERCADO_PAGO_CLIENT_ID: CLIENTE, MERCADO_PAGO_CLIENT_SECRET: SEGREDO, MERCADO_PAGO_WEBHOOK_SECRET: ASSINATURA, MERCADO_PAGO_TOKEN_SECRET: GUARDA, MERCADO_PAGO_API_URL: origem, MERCADO_PAGO_AUTH_URL: origem },
    fechar: async () => { servidor.closeAllConnections(); await new Promise(pronto => servidor.close(pronto)); },
  };
}
