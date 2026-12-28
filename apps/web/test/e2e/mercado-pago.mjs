import assert from "node:assert/strict";
import { subirAsaas, SEGREDOS } from "./asaas-local.mjs";
import { montarAmbiente, SLUG, TENANT } from "./ambiente.mjs";
import { subirMercadoPago } from "./mercado-pago-local.mjs";

// O Mercado Pago ao lado do Asaas: o patrão liga a conta que o CTG já tem, prova com um Pix, e o laçador paga por Pix e por cartão. Nuvem e web reais, provedores locais.
const SENHA = "campeira123", DAVI = "15350946056", BENTO = "11144477735", daquiA = dias => new Date(Date.now() + dias * 86_400_000).toISOString().slice(0, 10);
const asaas = await subirAsaas(), mercado = await subirMercadoPago(), { estado } = mercado, conta = String(estado.conta);
let ambiente;
try {
  ambiente = await montarAmbiente("mercado-pago", { nuvem: { ...asaas.nuvem, ...mercado.nuvem, PAYMENT_PROVIDER: "ASAAS,MERCADO_PAGO" }, preparar: db => {
    db.prepare("update tenants set cnpj = '11222333000181' where id = ?").run(TENANT);
    // Longe o bastante para o cartão estar aberto, com o parcelado ligado pela direção.
    db.prepare("update rodeios set data_inicio = ?, data_fim = ?, cartao_parcelas_max = 6 where slug = ?").run(daquiA(25), daquiA(27), SLUG);
  } });
  const { origemNuvem, origemWeb, consultar, capturar, semRolagemLateral } = ambiente, recebido = [];
  const novaPagina = async opcoes => { const pagina = await (await ambiente.novoAparelho(opcoes)).newPage(); pagina.on("response", resposta => { if (resposta.url().startsWith(origemNuvem) && resposta.status() !== 204) recebido.push(resposta.text().catch(() => "")); }); return pagina; };
  const campo = (nome, escopo) => escopo.getByLabel(nome, { exact: true }), botao = (nome, escopo) => escopo.getByRole("button", { name: nome, exact: true });
  const recebe = () => consultar("nuvem", "select kyc_subconta_aprovado as recebe, gateway_subaccount_id as carteira from tenants where id = ?", TENANT)[0];
  const situacaoDe = cpf => consultar("nuvem", "select i.status_pagamento as s from inscricoes i join inscricao_membros m on m.inscricao_id = i.id join competidores c on c.id = m.competidor_id where c.cpf = ? and i.codigo_formacao like 'ON-%' order by i.created_at desc", cpf)[0]?.s;

  // Com os dois provedores, a tela explica a diferença. A senha deste sistema é conferida antes de sair daqui.
  const celular = await novaPagina(); await celular.goto(`${origemWeb}/painel/ctg`); await campo("E-mail", celular).fill("patrao@sentinela.com.br"); await campo("Senha", celular).fill(SENHA); await botao("Entrar", celular).click();
  const parte = celular.getByRole("region", { name: "Recebimento", exact: true }), situacao = parte.locator(".situacao-conta").first();
  await botao("Abrir uma conta no Asaas", parte).waitFor(); await botao("O CTG já tem conta no Asaas", parte).waitFor(); await capturar(celular, "1-duas-opcoes"); await semRolagemLateral(celular, "escolha do provedor");
  const ligar = async (senha = SENHA) => { await campo("Sua senha deste sistema", parte).fill(senha); await botao("Continuar no Mercado Pago", parte).click(); };
  await botao("Ligar a conta do Mercado Pago", parte).click(); await ligar("senha-errada"); await parte.locator('[data-erro="senha"]').getByText("Senha incorreta.").waitFor(); await capturar(celular, "2-ligar"); await semRolagemLateral(celular, "ligar a conta");

  // Recusar lá não muda nada aqui.
  await ligar(); await celular.getByRole("link", { name: "Recusar" }).click(); await celular.getByRole("alert").getByText("O Mercado Pago não autorizou a ligação", { exact: false }).waitFor(); assert.equal(new URL(celular.url()).search, ""); assert.equal(consultar("nuvem", "select count(*) as n from contas_recebimento")[0].n, 0); await capturar(celular, "3-recusada");
  const entrar = async nome => { await campo("E-mail", celular).fill("patrao@sentinela.com.br"); await campo("Senha", celular).fill(SENHA); await botao(nome, celular).click(); };
  await celular.getByRole("link", { name: "Voltar ao Meu CTG" }).click(); await entrar("Entrar"); await botao("Ligar a conta do Mercado Pago", parte).click(); await ligar();

  // Autorizada, a volta pede só o acesso do patrão, e o código sai do endereço na hora.
  await celular.getByRole("link", { name: "Autorizar" }).click(); await botao("Entrar e ligar a conta", celular).waitFor(); assert.equal(new URL(celular.url()).search, ""); await capturar(celular, "4-volta"); await semRolagemLateral(celular, "volta do Mercado Pago");
  await entrar("Entrar e ligar a conta"); await celular.getByRole("status").getByText("Conta do Mercado Pago ligada.", { exact: false }).waitFor(); await situacao.getByRole("heading", { name: "Falta provar que o dinheiro chega" }).waitFor(); assert.equal(new URL(celular.url()).pathname, "/painel/ctg"); assert.deepEqual(recebe(), { recebe: 0, carteira: conta }); await capturar(celular, "5-ligada");

  // O Pix de teste prova a divisão. Ninguém paga a si mesmo: o e-mail da própria conta é recusado.
  const testar = async email => { await campo("E-mail de quem vai pagar o teste", parte).fill(email); await botao("Gerar cobrança de teste", parte).click(); };
  await testar(`ctg-${conta}@exemplo.com.br`); await parte.locator('[data-erro="email"]').waitFor(); await capturar(celular, "6-mesmo-email");
  await testar("tesoureira@exemplo.com.br"); const codigo = parte.getByLabel("Pix copia e cola"); await codigo.waitFor(); await capturar(celular, "7-pix-de-teste"); await semRolagemLateral(celular, "Pix de teste");
  const [teste] = estado.pagamentos; assert.deepEqual([teste.transaction_amount, teste.application_fee, teste.pagador], [5, 0.01, "tesoureira@exemplo.com.br"]);
  mercado.aprovar(teste); await mercado.avisarPagamento(origemNuvem, teste); await parte.getByRole("heading", { name: "O dinheiro chegou" }).waitFor({ timeout: 25_000 }); await situacao.getByRole("heading", { name: "O CTG já recebe pela internet" }).waitFor({ timeout: 25_000 }); assert.deepEqual(recebe(), { recebe: 1, carteira: conta }); await capturar(celular, "8-provada");

  // O laçador paga por Pix na nossa página. O aviso só faz o serviço ir ler o pagamento na conta do CTG.
  const portal = await novaPagina(); await portal.goto(`${origemWeb}/r/${SLUG}`);
  const preencher = async (cpf, nome, forma) => {
    await portal.getByRole("radio", { name: /Tiro de Laço Individual/ }).check(); const lacador = portal.getByRole("group", { name: "Laçador", exact: true }); await campo("CPF", lacador).fill(cpf); await lacador.getByLabel("Nome completo").fill(nome); await lacador.getByLabel("Data de nascimento").fill("01021985");
    await portal.getByRole("radio", { name: forma }).check(); await portal.getByLabel("Li e aceito o termo de inscrição").check(); await portal.getByLabel(/não há reembolso/).check();
  };
  await preencher(DAVI, "Davi Antunes Teste", /^Pix/); await portal.getByRole("button", { name: /Gerar Pix/ }).click(); await portal.getByText("Informe o e-mail de quem vai pagar.", { exact: false }).first().waitFor(); assert.equal(estado.pagamentos.length, 1); await capturar(portal, "9-falta-email");
  await campo("E-mail de quem paga", portal).fill("davi@exemplo.com.br"); await portal.getByRole("button", { name: /Gerar Pix/ }).click(); await portal.getByRole("heading", { name: "Falta pagar" }).waitFor(); await portal.getByText("Pagamentos processados pelo Mercado Pago", { exact: false }).waitFor(); await capturar(portal, "10-pix"); await semRolagemLateral(portal, "Pix da inscrição");
  const venda = estado.pagamentos.at(-1); assert.equal(venda.pagador, "davi@exemplo.com.br"); assert.ok(venda.application_fee > 0 && venda.application_fee < venda.transaction_amount);
  mercado.aprovar(venda); await mercado.avisarPagamento(origemNuvem, venda); await portal.getByRole("heading", { name: "Equipe inscrita" }).waitFor({ timeout: 25_000 }); assert.equal(situacaoDe(DAVI), "PAGO");
  const [lancado] = consultar("nuvem", "select valor_liquido_ctg_centavos as ctg, taxa_plataforma_centavos as plataforma from transacoes_financeiras where gateway_payment_id = ?", String(venda.id)); assert.deepEqual(lancado, { ctg: Math.round(venda.transaction_details.net_received_amount * 100), plataforma: Math.round(venda.application_fee * 100) });

  // No cartão a página é a do Mercado Pago, avisada antes, e a volta cai na inscrição certa.
  await portal.getByRole("button", { name: "Fazer outra inscrição" }).click(); await preencher(BENTO, "Bento Garcia Teste", /^Cartão/); await campo("E-mail de quem paga", portal).fill("bento@exemplo.com.br"); await portal.getByText("os juros são de quem paga", { exact: false }).first().waitFor(); await capturar(portal, "11-cartao"); await semRolagemLateral(portal, "cartão");
  await portal.getByRole("button", { name: /no cartão/ }).click(); const abrir = portal.getByRole("link", { name: "Pagar no Mercado Pago" }); await abrir.waitFor(); await capturar(portal, "12-cartao-gerado");
  const [deles] = await Promise.all([portal.waitForEvent("popup"), abrir.click()]); await deles.getByRole("link", { name: /^Pagar/ }).click(); await deles.getByRole("link", { name: "Voltar ao site" }).click(); await deles.getByRole("heading", { name: "Falta pagar" }).waitFor();
  assert.equal(estado.paginas.length, 1); assert.equal(estado.paginas[0].payment_methods.installments, 6); await mercado.avisarPagamento(origemNuvem, estado.pagamentos.at(-1)); await deles.getByRole("heading", { name: "Equipe inscrita" }).waitFor({ timeout: 25_000 }); assert.equal(situacaoDe(BENTO), "PAGO"); await capturar(deles, "13-inscrita");

  // O CTG retira a autorização: a venda para, a tela diz o que fazer, e ligar de novo a mesma conta volta a vender sem outra prova.
  await mercado.retirarAutorizacao(origemNuvem); await situacao.getByRole("heading", { name: "O Mercado Pago não aceita mais a nossa cobrança" }).waitFor({ timeout: 25_000 }); assert.equal(recebe().recebe, 0); await capturar(celular, "14-desligada");
  await portal.goto(`${origemWeb}/r/${SLUG}`); await portal.getByText("Inscrição só na secretaria do rodeio.", { exact: false }).first().waitFor();
  await botao("Ligar a conta de novo", parte).click(); await campo("Sua senha deste sistema", parte).fill(SENHA); await campo("Motivo para ligar de novo", parte).fill("A autorização foi retirada por engano"); await ligar(); await celular.getByRole("link", { name: "Autorizar" }).click(); await entrar("Entrar e ligar a conta");
  await situacao.getByRole("heading", { name: "O CTG já recebe pela internet" }).waitFor(); assert.deepEqual(recebe(), { recebe: 1, carteira: conta }); await capturar(celular, "15-religada");

  // Nenhum acesso do CTG aparece no navegador nem aberto no banco.
  const naTela = (await Promise.all(recebido)).join("\n"), guardado = ["contas_recebimento", "credenciais_recebimento", "autorizacoes_recebimento", "cobrancas_teste", "cobrancas_online", "auditoria_entidades", "mutation_receipts", "webhooks_gateway"].map(tabela => JSON.stringify(consultar("nuvem", `select * from ${tabela}`))).join("\n"); assert.ok(naTela.length > 5_000);
  for (const segredo of [...mercado.segredos, ...SEGREDOS]) for (const texto of [naTela, guardado]) assert.equal(texto.includes(segredo), false, "segredo do provedor fora do lugar");
  assert.equal(estado.pagamentos.length, 3); assert.equal(asaas.estado.cobrancas.length, 0); assert.deepEqual(ambiente.errosPagina, []);
  console.log("Mercado Pago validado ao lado do Asaas: recusa, ligação, Pix de teste, inscrição por Pix e por cartão, autorização retirada e religada, com provedores locais.");
} catch (erro) { await ambiente?.falhou(); throw erro; } finally { await ambiente?.fechar(); await mercado.fechar(); await asaas.fechar(); }
