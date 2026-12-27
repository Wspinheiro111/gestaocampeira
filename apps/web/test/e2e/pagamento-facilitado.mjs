import assert from "node:assert/strict";
import { DUPLA, INDIVIDUAL, PINS, RODEIO, SLUG, montarAmbiente } from "./ambiente.mjs";

// As formas de pagar com nuvem, Hub e web reais: a direção liga, a equipe escolhe no celular, cada um paga a sua parte e a secretaria resolve o que faltou.
const ANA = "52998224725", BENTO = "11144477735", ROSA = "39053344705", CAIO = "15350946056";
const daquiA = dias => new Date(Date.now() + dias * 86_400_000).toISOString().slice(0, 10), digitada = data => data.split("-").reverse().join("/");
const ambiente = await montarAmbiente("pagamento-facilitado", { preparar: db => {
  // Longe o bastante para caber parcela de Pix antes do rodeio e para o cartão ainda estar aberto.
  db.prepare("update rodeios set data_inicio = ?, data_fim = ? where id = ?").run(daquiA(75), daquiA(77), RODEIO);
} });
try {
  const { origemWeb, consultar, capturar, semRolagemLateral, esperar } = ambiente;
  const mesa = await (await ambiente.novoAparelho({ viewport: { width: 1280, height: 900 } })).newPage(), celular = await ambiente.novoAparelho({ permissions: ["clipboard-read", "clipboard-write"] }), pagina = await celular.newPage();
  const enviados = []; pagina.on("request", pedido => { if (pedido.method() === "POST" && pedido.url().endsWith("/checkout")) enviados.push(pedido.postDataJSON()); });
  const botao = (nome, onde = pagina) => onde.getByRole("button", { name: nome }), forma = nome => pagina.getByRole("radio", { name: nome }), campo = (nome, onde = mesa) => onde.getByLabel(nome, { exact: true });
  const lacador = nome => pagina.getByRole("group", { name: nome, exact: true });
  const preencher = async (grupo, cpf, nome) => { await grupo.getByLabel("CPF", { exact: true }).fill(cpf); await grupo.getByLabel("Nome completo").fill(nome); await grupo.getByLabel("Data de nascimento").fill("10051990"); };
  const aceitar = async () => { await pagina.getByLabel("Li e aceito o termo de inscrição").check(); await pagina.getByLabel(/não há reembolso/).check(); };
  const inscricao = () => new URL(pagina.url()).searchParams.get("inscricao");
  const partesDe = id => consultar("nuvem", "select parcela_numero as numero, parcela_total as total, valor_bruto_centavos as valor, status from transacoes_financeiras where inscricao_id = ? order by parcela_numero", id);

  // Desligado de início: o laçador só vê o que o CTG liberou.
  await pagina.goto(`${origemWeb}/r/${SLUG}`); await forma(/Laço Dupla/).check(); await forma(/^Pix/).waitFor();
  assert.equal(await forma(/dividido|em parcelas|Cartão parcelado/).count(), 0);

  // A direção liga as três formas, lê o aviso de quando o cartão cai e põe um lote mais barato na individual.
  await mesa.goto(`${origemWeb}/painel/cadastro?rodeio=${RODEIO}`); await mesa.getByLabel("E-mail").fill("patrao@sentinela.com.br"); await mesa.getByLabel("Senha").fill("campeira123"); await botao("Entrar", mesa).click();
  const aba = nome => mesa.getByRole("navigation", { name: "Áreas do cadastro" }).getByRole("button", { name: nome, exact: true }).click();
  await aba("Dados"); assert.equal(await campo("Parcelar no cartão").inputValue(), "1");
  await campo("Parcelar no cartão").selectOption("6"); await mesa.getByText("uma parcela a cada 32 dias", { exact: false }).waitFor();
  await mesa.getByLabel(/^Dividir o Pix entre os integrantes/).check(); await campo("Parcelar no Pix, uma parcela por mês").selectOption("3"); await capturar(mesa, "1-formas-ligadas"); await semRolagemLateral(mesa, "dados do rodeio");
  await botao("Salvar os dados", mesa).click();
  const motivo = mesa.getByLabel(/^Motivo da mudança/); if (await motivo.count()) { await motivo.fill("Comissão decidiu facilitar o pagamento"); await botao("Salvar os dados", mesa).click(); }
  await mesa.getByRole("status").getByText("Dados do rodeio salvos.").waitFor();
  assert.deepEqual(consultar("nuvem", "select pix_dividido as d, pix_parcelas_max as p, cartao_parcelas_max as c from rodeios where id = ?", RODEIO), [{ d: 1, p: 3, c: 6 }]);
  const individual = consultar("nuvem", "select nome from modalidades where id = ?", INDIVIDUAL)[0].nome;
  await aba("Provas"); await botao(`Alterar ${individual}`, mesa).click(); await botao("Incluir lote", mesa).click();
  await campo("1º lote, vale até").fill(digitada(daquiA(10))); await campo("Preço do 1º lote, em reais").fill("80"); await capturar(mesa, "2-lote"); await semRolagemLateral(mesa, "lotes");
  const motivoProva = mesa.getByLabel(/^Motivo/); if (await motivoProva.count()) await motivoProva.first().fill("Primeiro lote mais barato para quem paga antes");
  await botao("Salvar a prova", mesa).click(); await esperar(() => consultar("nuvem", "select lotes_json as l from modalidades where id = ?", INDIVIDUAL)[0].l, "lote gravado");

  // Dupla dividida: duas pessoas, dois códigos, e a equipe só fica inscrita quando os dois entram.
  await pagina.reload(); await forma(/Laço Dupla/).check(); await preencher(lacador("Laçador 1"), ANA, "Ana Prates Teste"); await preencher(lacador("Laçador 2"), BENTO, "Bento Dorneles Teste");
  await capturar(pagina, "3-formas-no-celular"); await forma(/^Pix dividido/).check(); await campo(/^Parte 2,/, pagina).waitFor(); await aceitar(); await capturar(pagina, "4-dividido"); await semRolagemLateral(pagina, "Pix dividido");
  await botao(/^Gerar 2 códigos Pix/).click(); await pagina.getByRole("heading", { name: "Falta pagar" }).waitFor();
  assert.equal(enviados.at(-1).plano.forma, "PIX_DIVIDIDO"); assert.equal(enviados.at(-1).plano.demais_pagadores[0].cpf, BENTO);
  const dividida = inscricao(), partes = pagina.getByRole("region", { name: "Partes do pagamento" }); assert.deepEqual(partesDe(dividida).map(({ numero, total, status }) => [numero, total, status]), [[1, 2, "PENDENTE"], [2, 2, "PENDENTE"]]);
  await botao("Copiar o endereço desta página").click(); await pagina.getByText("Endereço copiado.", { exact: false }).waitFor(); assert.equal(await pagina.evaluate(() => navigator.clipboard.readText()), pagina.url());
  await capturar(pagina, "5-codigos-da-equipe"); await semRolagemLateral(pagina, "códigos da equipe");
  // Quem abre o endereço em outro aparelho vê o próprio código, sem nome nem CPF de ninguém.
  const amigo = await (await ambiente.novoAparelho()).newPage(); await amigo.goto(pagina.url()); await amigo.getByRole("region", { name: "Partes do pagamento" }).waitFor(); assert.doesNotMatch(await amigo.locator("body").innerText(), /Prates|Dorneles|\d{11}(?!\d)/); await amigo.close();
  await ambiente.avisarPagamento(dividida, "PAGO", 1); await partes.getByText("Pagamento confirmado.").waitFor({ state: "attached" }); assert.equal(consultar("nuvem", "select status_pagamento as s from inscricoes where id = ?", dividida)[0].s, "PARCIAL"); await capturar(pagina, "6-metade-paga");
  await ambiente.avisarPagamento(dividida, "PAGO", 2); await pagina.getByRole("heading", { name: "Equipe inscrita" }).waitFor();

  // Individual em três Pix, pelo preço do lote; depois no cartão em seis vezes.
  await botao("Fazer outra inscrição").click(); await forma(new RegExp(individual)).check(); await pagina.getByText(/lote/i).first().waitFor(); await preencher(lacador("Laçador"), ROSA, "Rosa Prates Teste");
  await forma(/^Pix em parcelas/).check(); const vezes = pagina.getByLabel("Em quantas vezes"), opcoes = await vezes.locator("option").evaluateAll(itens => itens.map(({ value }) => value)); await vezes.selectOption(opcoes.at(-1)); await aceitar(); await capturar(pagina, "7-pix-em-parcelas"); await semRolagemLateral(pagina, "Pix em parcelas");
  await botao(/^Gerar \d códigos Pix/).click(); await pagina.getByRole("region", { name: "Parcelas" }).waitFor(); const parcelada = inscricao(); assert.equal(partesDe(parcelada).length, Number(opcoes.at(-1))); await capturar(pagina, "8-parcelas");
  const bases = consultar("nuvem", "select sum(valor_liquido_ctg_centavos) as v from transacoes_financeiras where inscricao_id = ?", parcelada)[0].v; assert.ok(bases <= 8000, `o lote não valeu: ${bases}`);
  await botao("Fazer outra inscrição").click(); await forma(/Laço Dupla/).check(); await preencher(lacador("Laçador 1"), CAIO, "Caio Rolim Teste"); await preencher(lacador("Laçador 2"), ROSA, "Rosa Prates Teste");
  await forma(/^Cartão parcelado/).check(); await pagina.getByLabel("Em quantas vezes").selectOption("6"); await aceitar(); await capturar(pagina, "9-cartao-6x"); await semRolagemLateral(pagina, "cartão parcelado");
  await botao(/no cartão/).click(); await pagina.getByRole("heading", { name: "Falta pagar" }).waitFor(); await capturar(pagina, "10-cartao-gerado"); assert.equal(partesDe(inscricao()).length, 6);

  // Uma parcela só entrou e o rodeio começou: a secretaria recebe o resto no caixa e a pessoa entra na prova, no Hub e na nuvem.
  await ambiente.avisarPagamento(parcelada, "PAGO", 1); await ambiente.iniciarRodeio(); await esperar(() => consultar("hub", "select id from inscricoes where id = ?", parcelada).length, "inscrição no Hub");
  const codigo = consultar("nuvem", "select codigo_formacao as c from inscricoes where id = ?", parcelada)[0].c, falta = 8000 - consultar("nuvem", "select valor_liquido_ctg_centavos as v from transacoes_financeiras where inscricao_id = ? and parcela_numero = 1", parcelada)[0].v;
  const balcao = await (await ambiente.novoAparelho({ viewport: { width: 1280, height: 900 } })).newPage(); await balcao.goto(`${origemWeb}/secretaria?rodeio=${RODEIO}`); await balcao.getByLabel("PIN da secretaria").fill(PINS.SECRETARIA); await botao("Abrir o balcão", balcao).click();
  await balcao.getByLabel("Dinheiro na gaveta para troco").fill("100"); await botao("Abrir caixa", balcao).click(); await botao(/^Pagamentos online/, balcao).click(); await botao(`Receber a diferença de ${codigo}`, balcao).waitFor(); await capturar(balcao, "11-falta-receber");
  await botao(`Receber a diferença de ${codigo}`, balcao).click(); await capturar(balcao, "12-recebendo"); await botao("Recebi e quero incluir", balcao).click(); await esperar(() => consultar("nuvem", "select status_pagamento as s from inscricoes where id = ?", parcelada)[0].s === "PAGO", "decisão na nuvem"); await capturar(balcao, "13-recebido");
  assert.deepEqual(consultar("nuvem", "select valor_bruto_centavos as valor, status from transacoes_financeiras where inscricao_id = ? and origem <> 'ONLINE'", parcelada), [{ valor: falta, status: "PAGO" }]);
  await pagina.goto(`${origemWeb}/r/${SLUG}?inscricao=${parcelada}`); await pagina.getByRole("heading", { name: "Equipe inscrita" }).waitFor(); await capturar(pagina, "14-inscrita");
  assert.ok(consultar("nuvem", "select count(*) as t from inscricoes where modalidade_id = ?", DUPLA)[0].t > 0); assert.deepEqual(ambiente.errosPagina, []);
  console.log("Pagamento facilitado: formas ligadas pela direção, lote, Pix dividido, Pix em parcelas, cartão em 6 vezes e diferença recebida no caixa conferidos.");
} catch (erro) { await ambiente.falhou(); throw erro; } finally { await ambiente.fechar(); }
