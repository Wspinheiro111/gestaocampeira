import assert from "node:assert/strict";
import { subirAsaas, SEGREDOS } from "./asaas-local.mjs";
import { INDIVIDUAL, montarAmbiente, RODEIO, SLUG, TENANT } from "./ambiente.mjs";

// Para onde vai o dinheiro do CTG: o patrão abre a conta pela tela, acompanha a aprovação, prova com um Pix de teste e a inscrição pela internet passa a cobrar. Nuvem e web reais, Asaas local.
const CNPJ = "11222333000181", SENHA = "campeira123", SENHA_ADM = "galpao-de-madeira", DAVI = "15350946056";
const asaas = await subirAsaas(), { estado } = asaas;
let ambiente;
try {
  ambiente = await montarAmbiente("recebimento", { nuvem: asaas.nuvem });
  const { origemNuvem, origemWeb, consultar, capturar, semRolagemLateral, esperar } = ambiente, recebido = [];
  const novaPagina = async opcoes => { const pagina = await (await ambiente.novoAparelho(opcoes)).newPage(); pagina.on("response", resposta => { if (resposta.url().startsWith(origemNuvem) && resposta.status() !== 204) recebido.push(resposta.text().catch(() => "")); }); return pagina; };
  const campo = (nome, escopo) => escopo.getByLabel(nome, { exact: true }), botao = (nome, escopo) => escopo.getByRole("button", { name: nome, exact: true }), recado = (texto, pagina) => pagina.getByRole("status").getByText(texto, { exact: false }).first().waitFor();
  const contas = () => consultar("nuvem", "select id, origem, pedido, carteira, email, situacao, vigente from contas_recebimento where tenant_id = ? order by created_at", TENANT);
  const recebe = () => consultar("nuvem", "select kyc_subconta_aprovado as recebe, gateway_subaccount_id as carteira from tenants where id = ?", TENANT)[0];

  // Sem CNPJ não há conta: a tela diz a quem pedir, e a administração completa o cadastro.
  const celular = await novaPagina(); await celular.goto(`${origemWeb}/painel/ctg`); await campo("E-mail", celular).fill("patrao@sentinela.com.br"); await campo("Senha", celular).fill(SENHA); await botao("Entrar", celular).click();
  const parte = celular.getByRole("region", { name: "Recebimento", exact: true }), situacao = parte.locator(".situacao-conta").first();
  await parte.getByText("O cadastro do CTG está sem CNPJ.", { exact: false }).waitFor(); assert.equal(await botao("Abrir a conta do CTG", parte).isDisabled(), true); await capturar(celular, "1-sem-cnpj");
  const adm = await novaPagina({ viewport: { width: 1280, height: 900 } }); await adm.goto(await ambiente.liberarAdministracao("Ana da Administração", "adm@exemplo.com.br"));
  await campo("Senha nova", adm).fill(SENHA_ADM); await botao("Gravar a senha e entrar", adm).click(); await adm.getByRole("button", { name: /Sentinela das Missões/ }).click();
  const ficha = adm.getByRole("region", { name: "Recebimento", exact: true }); await ficha.getByText("O patrão ainda não ligou a conta do Asaas.", { exact: false }).waitFor();
  await campo("CNPJ (opcional)", adm).fill("11.222.333/0001-81"); const motivoCadastro = campo("Motivo da mudança do acordo ou da identificação", adm); if (await motivoCadastro.isVisible()) await motivoCadastro.fill("O patrão mandou o cartão do CNPJ"); await botao("Salvar o cadastro", adm).click(); await recado("Cadastro salvo.", adm);
  await esperar(() => botao("Abrir a conta do CTG", parte).isEnabled(), "CNPJ novo liberar a abertura");

  // O formulário aponta tudo o que falta de uma vez. Senha errada, recusa do Asaas e resposta perdida não apagam o que foi digitado.
  await botao("Abrir a conta do CTG", parte).click(); const enviar = botao("Abrir a conta no Asaas", parte); await enviar.click(); await parte.locator('[data-erro="conta.email"]').waitFor(); await parte.locator('[data-erro="aceite"]').waitFor(); await capturar(celular, "2-faltas"); await semRolagemLateral(celular, "abertura com faltas");
  assert.deepEqual(await parte.getByRole("link", { name: /termos de uso|política de privacidade/ }).evaluateAll(links => links.map(({ hostname }) => hostname)), ["central.ajuda.asaas.com", "central.ajuda.asaas.com"]);
  for (const [nome, valor] of Object.entries({ "E-mail do CTG para a conta": "repetido@sentinela.com.br", "Celular com DDD": "(55) 99999-1234", "Quanto o CTG arrecada por mês": "15.000,50", "CEP da sede": "98.800-000", "Rua ou estrada": "Rua das Tropas", "Número": "S/N", "Bairro ou localidade": "Centro", "Sua senha deste sistema": "senha-errada" })) await campo(nome, parte).fill(valor);
  await parte.getByRole("checkbox", { name: /^Autorizo enviar estes dados/ }).check(); await capturar(celular, "3-preenchido"); await enviar.click(); await parte.locator('[data-erro="senha"]').getByText("Senha incorreta.").waitFor(); assert.equal(contas().length, 0);
  await campo("Sua senha deste sistema", parte).fill(SENHA); estado.modo = "RECUSA"; await enviar.click(); await parte.getByRole("alert").getByText("O Asaas não aceitou: O email repetido@sentinela.com.br já está em uso.", { exact: false }).waitFor(); await capturar(celular, "4-recusada"); assert.equal(await campo("Rua ou estrada", parte).inputValue(), "Rua das Tropas");
  // O Asaas cria a conta e a resposta se perde: tentar de novo acha a mesma conta, sem abrir uma segunda.
  await campo("E-mail do CTG para a conta", parte).fill("tesouraria@sentinela.com.br"); estado.modo = "PERDE_RESPOSTA"; await enviar.click(); await parte.getByRole("alert").getByText("O Asaas não respondeu agora.", { exact: false }).waitFor(); assert.equal(estado.contas.length, 1);
  const [noAsaas] = estado.contas, carteira = noAsaas.walletId.toLowerCase(); assert.deepEqual([noAsaas.cpfCnpj, noAsaas.companyType, noAsaas.incomeValue, noAsaas.webhooks.length], [CNPJ, "ASSOCIATION", 15000.5, 1]);
  await asaas.avisarConta(origemNuvem, noAsaas, "ACCOUNT_STATUS_COMMERCIAL_INFO_AWAITING_APPROVAL", { commercialInfo: "AWAITING_APPROVAL" });
  estado.modo = "NORMAL"; await enviar.click(); await recado("Pedido de abertura entregue ao Asaas.", celular); assert.equal(estado.contas.length, 1); assert.deepEqual(contas().map(({ origem, pedido, carteira: dela, vigente }) => [origem, pedido, dela, vigente]), [["ABERTA", "PRONTA", carteira, 1]]);

  // A aprovação chega por aviso do Asaas, etapa por etapa. Antes dela, nem teste nem venda.
  await situacao.getByRole("heading", { name: "Falta o Asaas aprovar a conta" }).waitFor(); await situacao.getByText("e-mail para tesouraria@sentinela.com.br", { exact: false }).waitFor(); assert.equal(await parte.getByRole("button", { name: /cobrança de teste/ }).count(), 0); await capturar(celular, "5-em-analise"); await semRolagemLateral(celular, "conta em análise");
  const portal = await novaPagina(); await portal.goto(`${origemWeb}/r/${SLUG}`); await portal.getByText("Inscrição só na secretaria do rodeio.", { exact: false }).first().waitFor(); const provas = portal.getByRole("group", { name: "Prova", exact: true }).getByRole("radio"); assert.ok(await provas.count() > 0); for (const prova of await provas.all()) assert.equal(await prova.isDisabled(), true, "conta sem aprovação não pode vender"); await capturar(portal, "6-portal-sem-venda");
  await asaas.avisarConta(origemNuvem, noAsaas, "ACCOUNT_STATUS_DOCUMENT_REJECTED", { commercialInfo: "APPROVED", documentation: "REJECTED" }); const etapas = parte.getByRole("list", { name: "O que o Asaas analisa" });
  await etapas.getByText("recusado", { exact: true }).waitFor({ timeout: 25_000 }); await capturar(celular, "7-documento-recusado");
  await asaas.avisarConta(origemNuvem, noAsaas, "ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED", { commercialInfo: "APPROVED", bankAccountInfo: "APPROVED", documentation: "APPROVED", general: "APPROVED" });
  await situacao.getByRole("heading", { name: "O CTG já recebe pela internet" }).waitFor({ timeout: 25_000 }); assert.deepEqual(recebe(), { recebe: 1, carteira });

  // O Pix de teste segue o caminho da inscrição: a tela só dá por pago quando o Asaas avisa.
  await botao("Gerar cobrança de teste", parte).click(); const codigo = parte.getByLabel("Pix copia e cola"); await codigo.waitFor(); assert.match(await codigo.inputValue(), /pay_000001$/); await parte.getByRole("img", { name: "QR Code do Pix" }).waitFor(); await capturar(celular, "8-pix-de-teste"); await semRolagemLateral(celular, "Pix de teste");
  const [teste] = estado.cobrancas; assert.deepEqual([teste.value, teste.split], [5, [{ walletId: carteira, fixedValue: 3.01 }]]);
  await asaas.avisarCobranca(origemNuvem, "PAYMENT_RECEIVED", "AWAITING_CREDIT"); await parte.getByRole("heading", { name: "Pix pago, esperando o repasse" }).waitFor();
  await asaas.avisarCobranca(origemNuvem, "PAYMENT_SPLIT_DONE", "DONE"); await parte.getByRole("heading", { name: "O dinheiro chegou" }).waitFor(); await parte.getByText("de taxa.", { exact: false }).waitFor(); assert.equal(await codigo.count(), 0); await capturar(celular, "9-dinheiro-chegou");
  await ficha.getByText("Já recebe pela internet", { exact: true }).waitFor({ timeout: 25_000 }); await ficha.getByText("Taxa do Pix no teste: ", { exact: false }).waitFor(); await capturar(adm, "10-ficha");

  // A inscrição pela internet cobra pelo Asaas, com a parte do CTG indo direto para a conta dele.
  await portal.reload(); await portal.getByRole("heading", { name: "Inscreva a equipe" }).waitFor(); await portal.getByRole("radio", { name: /Tiro de Laço Individual/ }).check(); const lacador = portal.getByRole("group", { name: "Laçador", exact: true });
  await campo("CPF", lacador).fill(DAVI); await lacador.getByLabel("Nome completo").fill("Davi Antunes Teste"); await lacador.getByLabel("Data de nascimento").fill("01021985"); await portal.getByLabel("Li e aceito o termo de inscrição").check(); await portal.getByLabel(/não há reembolso/).check();
  await portal.getByRole("button", { name: /Gerar Pix/ }).click(); await portal.getByRole("heading", { name: "Falta pagar" }).waitFor(); await portal.getByText("Pagamentos processados pelo Asaas", { exact: false }).waitFor(); assert.equal(await portal.getByText("Demonstração:", { exact: false }).count(), 0); await capturar(portal, "11-portal-pix"); await semRolagemLateral(portal, "Pix da inscrição");
  const venda = estado.cobrancas.at(-1); assert.equal(estado.cobrancas.length, 2); assert.equal(venda.split[0].walletId, carteira); assert.ok(venda.split[0].fixedValue > 0 && venda.split[0].fixedValue < venda.value);
  await asaas.avisarCobranca(origemNuvem, "PAYMENT_RECEIVED", "AWAITING_CREDIT"); await portal.getByRole("heading", { name: "Equipe inscrita" }).waitFor();
  assert.equal(consultar("nuvem", "select i.status_pagamento as s from inscricoes i join inscricao_membros m on m.inscricao_id = i.id join competidores c on c.id = m.competidor_id where c.cpf = ? and i.modalidade_id = ?", DAVI, INDIVIDUAL)[0].s, "PAGO");

  // Trocar de conta pede senha e motivo, e a venda para até alguém provar que a conta nova recebe.
  await botao("Trocar por outra conta…", parte).click(); await parte.getByText("para de cobrar até a conta nova passar na cobrança de teste", { exact: false }).waitFor(); const outra = "0b7c1d52-6a0e-4a53-8a4e-3f1f9f0c2d11", usar = botao("Usar esta conta", parte); await campo("Wallet ID", parte).fill("$aact_isto-e-uma-chave"); await campo("Sua senha deste sistema", parte).fill(SENHA); await usar.click(); await parte.locator('[data-erro="carteira"]').waitFor();
  await campo("Wallet ID", parte).fill(outra.toUpperCase()); await usar.click(); await parte.locator('[data-erro="motivo"]').waitFor(); await campo("Motivo da troca de conta", parte).fill("O CTG mudou a conta depois da assembleia"); await capturar(celular, "12-trocar"); await semRolagemLateral(celular, "trocar de conta"); await usar.click();
  await recado("Conta informada.", celular); await situacao.getByRole("heading", { name: "Falta provar que o dinheiro chega" }).waitFor(); assert.deepEqual(recebe(), { recebe: 0, carteira: outra }); assert.deepEqual(contas().map(({ carteira: dela, vigente }) => [dela, vigente]), [[carteira, 0], [outra, 1]]);
  await botao("Gerar cobrança de teste", parte).click(); await codigo.waitFor(); assert.equal(estado.cobrancas.at(-1).split[0].walletId, outra);
  await asaas.avisarCobranca(origemNuvem, "PAYMENT_RECEIVED", "REFUSED"); await parte.getByRole("heading", { name: "O Pix foi pago, mas a parte do CTG não chegou" }).waitFor(); assert.equal(recebe().recebe, 0); await capturar(celular, "13-repasse-recusado");
  // A administração confere no painel do Asaas e confirma, com motivo. Fica registrado quem confirmou.
  await ficha.getByText("Ainda não recebe", { exact: true }).waitFor({ timeout: 25_000 }); await botao("O Asaas já aprovou…", ficha).click(); await botao("Confirmar a conta", ficha).click(); await ficha.locator('[data-erro="motivo"]').waitFor(); await campo("O que você conferiu", ficha).fill("Conta aprovada no painel, no CNPJ do CTG"); await capturar(adm, "14-confirmar"); await botao("Confirmar a conta", ficha).click();
  await recado("Conta confirmada.", adm); assert.equal(recebe().recebe, 1); await situacao.getByRole("heading", { name: "O CTG já recebe pela internet" }).waitFor({ timeout: 25_000 });
  const historico = adm.getByRole("region", { name: "Histórico" }); await historico.getByText("Conta aprovada no painel, no CNPJ do CTG", { exact: false }).waitFor(); await historico.getByText("O CTG mudou a conta depois da assembleia", { exact: false }).first().waitFor(); for (const resumo of await historico.locator("summary").all()) await resumo.click(); await capturar(adm, "15-historico");

  // Nem o banco guarda o que era só do Asaas, nem o navegador recebe chave alguma.
  const naTela = (await Promise.all(recebido)).join("\n"), guardado = ["contas_recebimento", "cobrancas_teste", "auditoria_entidades", "mutation_receipts", "webhooks_gateway"].map(tabela => JSON.stringify(consultar("nuvem", `select * from ${tabela}`))).join("\n"); assert.ok(naTela.length > 5_000);
  for (const segredo of SEGREDOS) for (const texto of [naTela, guardado]) assert.equal(texto.includes(segredo), false, "chave do Asaas fora do lugar");
  for (const dado of ["Rua das Tropas", "55999991234", "98800000", SENHA, "senha-errada"]) assert.equal(guardado.includes(dado), false, `dado da abertura guardado: ${dado}`);
  assert.equal(consultar("nuvem", "select count(*) as total from rodeios where id = ?", RODEIO)[0].total, 1); assert.deepEqual(ambiente.errosPagina, []);
  console.log("Conta de recebimento validada: abertura, recusa, resposta perdida, aprovação, Pix de teste, inscrição com repasse, troca e confirmação, com Asaas local.");
} catch (erro) { await ambiente?.falhou(); throw erro; } finally { await ambiente?.fechar(); await asaas.fechar(); }
