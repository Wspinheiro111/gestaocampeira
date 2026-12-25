import assert from "node:assert/strict";
import { DUELO, DUPLA, PINS, RODEIO, SLUG, VACA, montarAmbiente } from "./ambiente.mjs";

// Pré-fila do cartaz com nuvem, Hub e web reais: peso da página, dupla, criança com responsável, resposta perdida, nuvem fora do ar e código lido no balcão.
const LIMITE_BYTES = 50 * 1024;
const ANA = "52998224725", BENTO = "11144477735", ROSA = "39053344705", CLARA = "86288366757", DAVI = "15350946056", IVO = "12345678909";
const ambiente = await montarAmbiente("pre-fila");
try {
  const { origemNuvem, origemWeb, consultar, alterar, capturar, semRolagemLateral, noHub } = ambiente;
  const celular = await ambiente.novoAparelho(), pagina = await celular.newPage(), endereco = `${origemWeb}/r/${SLUG}/pre-fila`, avisosDoNavegador = [];
  pagina.on("console", mensagem => { if (/Content.Security.Policy|Refused to/i.test(mensagem.text())) avisosDoNavegador.push(mensagem.text()); });
  const botao = nome => pagina.getByRole("button", { name: nome }), prova = nome => pagina.getByRole("radio", { name: nome }).check(), codigos = () => consultar("nuvem", "select codigo_curto, modalidade_id, categoria_id, payload_membros_json as membros, expira_em, created_at, termo_aceite_versao, termo_aceite_ip from pre_inscricoes_fila where codigo_curto not in ('A7K2','M4P9','T8R3') order by created_at");
  const lacador = nome => pagina.getByRole("group", { name: nome, exact: true });
  const preencher = async (grupo, cpf, nome, nascimento) => { await grupo.getByLabel("CPF", { exact: true }).fill(cpf); await grupo.getByLabel("Nome completo").fill(nome); await grupo.getByLabel("Data de nascimento").fill(nascimento); };
  const codigoNaTela = async () => { await pagina.getByText("Diga este código na secretaria").waitFor(); return pagina.locator(".codigo strong").innerText(); };

  // Peso: tudo o que o aparelho baixa para a página funcionar, já descompactado, com margem para rodeio cheio de provas.
  const baixados = []; pagina.on("requestfinished", pedido => baixados.push(pedido));
  await pagina.goto(endereco); await pagina.getByRole("group", { name: "Prova" }).waitFor(); await pagina.waitForLoadState("networkidle");
  const pesos = []; for (const pedido of baixados) { const corpo = await (await pedido.response()).body(), { responseBodySize, responseHeadersSize } = await pedido.sizes(); pesos.push({ caminho: new URL(pedido.url()).pathname, descompactado: corpo.length, naRede: responseBodySize + responseHeadersSize }); }
  const soma = campo => pesos.reduce((total, item) => total + item[campo], 0);
  console.log(`Peso da pré-fila: ${soma("descompactado")} bytes descompactados, ${soma("naRede")} bytes na rede, em ${pesos.length} respostas ${JSON.stringify(pesos)}`);
  assert.equal(pesos.length, 3, "a página só pode baixar o HTML, o script e os dados do rodeio"); assert.ok(soma("descompactado") < LIMITE_BYTES, `a pré-fila passou de 50 KB: ${soma("descompactado")}`);
  await pagina.getByText("38º Rodeio Crioulo Internacional de Santo Ângelo").waitFor(); await capturar(pagina, "1-provas"); await semRolagemLateral(pagina, "provas");

  // Dupla: tudo o que falta de uma vez; o que já foi digitado fica quando se troca de prova.
  await prova(/Laço Dupla/); await botao("Gerar meu código").click(); await pagina.getByRole("alert").getByText("Laçador 1: informe o CPF.").waitFor(); await capturar(pagina, "2-faltas");
  await preencher(lacador("Laçador 1"), ANA, "Ana Prates Teste", "10051990"); assert.equal(await lacador("Laçador 1").getByLabel("Data de nascimento").inputValue(), "10/05/1990"); assert.equal(await lacador("Laçador 1").getByLabel("CPF", { exact: true }).inputValue(), "529.982.247-25");
  await prova(/Tiro de Laço Individual/); assert.equal(await lacador("Laçador").getByLabel("Nome completo").inputValue(), "Ana Prates Teste");
  await prova(/Laço Dupla/); await preencher(lacador("Laçador 2"), BENTO, "Bento Dorneles Teste", "20111988"); await lacador("Laçador 2").getByLabel("Cavalo (opcional)").fill("Tordilho");
  assert.equal(await pagina.getByRole("group", { name: "Responsável legal" }).count(), 0, "adulto em prova livre não precisa de responsável");
  await pagina.getByLabel("Li e aceito o termo de inscrição").check(); await capturar(pagina, "3-dupla-pronta"); await semRolagemLateral(pagina, "dupla");

  // A resposta se perde depois que a nuvem já reservou o código: o mesmo pedido volta sozinho e sai um código só.
  const enviados = [];
  await celular.route(`${origemNuvem}/api/v1/publico/rodeios/${SLUG}/pre-fila`, async rota => {
    if (rota.request().method() !== "POST") return rota.continue();
    enviados.push(rota.request().postDataJSON());
    if (enviados.length === 1) { await rota.fetch(); await rota.abort("failed"); } else await rota.continue();
  });
  await botao("Gerar meu código").click(); const daDupla = await codigoNaTela();
  assert.equal(enviados.length, 2); assert.deepEqual(enviados[0], enviados[1]); assert.match(daDupla, /^[A-HJ-NP-Z2-9]{4}$/);
  const [reserva, ...sobra] = codigos(); assert.equal(sobra.length, 0, "a repetição criou outro código"); assert.equal(reserva.codigo_curto, daDupla); assert.equal(reserva.modalidade_id, DUPLA);
  assert.equal(Date.parse(reserva.expira_em) - Date.parse(reserva.created_at), 12 * 3_600_000); assert.ok(reserva.termo_aceite_versao && reserva.termo_aceite_ip);
  assert.deepEqual(JSON.parse(reserva.membros).map(({ cpf, nome_cavalo_opcional }) => [cpf, nome_cavalo_opcional]), [[ANA, undefined], [BENTO, "Tordilho"]]);
  // Letra gigante, preto no branco, inteira na tela e com o foco nela.
  const letreiro = await pagina.locator(".codigo strong").evaluate(item => { const estilo = getComputedStyle(item), quadro = item.closest(".codigo").getBoundingClientRect(); return { corpo: parseFloat(estilo.fontSize), cor: estilo.color, fundo: getComputedStyle(document.body).backgroundColor, topo: quadro.top, fim: quadro.bottom, tela: innerHeight, foco: document.activeElement === item.closest(".codigo") }; });
  assert.ok(letreiro.corpo >= 90 && letreiro.topo >= 0 && letreiro.fim <= letreiro.tela && letreiro.foco, JSON.stringify(letreiro)); assert.deepEqual([letreiro.cor, letreiro.fundo], ["rgb(0, 0, 0)", "rgb(255, 255, 255)"]);
  await capturar(pagina, "4-codigo"); await semRolagemLateral(pagina, "código");
  assert.deepEqual(await pagina.evaluate(() => Object.values(localStorage).join("").match(/\d{11}|Prates|Dorneles|Tordilho/g)), null, "dado pessoal guardado no aparelho");

  // F5 ou aparelho bloqueado: o código continua lá, mesmo com a nuvem fora do ar.
  await ambiente.derrubar("nuvem"); await pagina.reload(); assert.equal(await codigoNaTela(), daDupla);
  await botao("Fazer código para outra equipe").click(); await pagina.getByRole("heading", { name: "Sem conexão com o serviço" }).waitFor(); await capturar(pagina, "5-sem-conexao");
  await ambiente.subirNuvem(); await botao("Tentar de novo").click();

  // Criança na Vaca Parada: a idade decide o bloco do responsável, e sem a autorização não sai código.
  await prova(/Vaca Parada/); const crianca = lacador("Laçador"), responsavel = pagina.getByRole("group", { name: "Responsável legal" }); await responsavel.waitFor();
  await preencher(crianca, CLARA, "Clara Prates Teste", "15032019"); await responsavel.getByText(/anos no início do rodeio, precisa da autorização/).waitFor();
  await responsavel.getByLabel("Nome do responsável").fill("Rosa Prates Teste"); await responsavel.getByLabel("CPF do responsável").fill(ROSA); await pagina.getByLabel("Li e aceito o termo de inscrição").check();
  await botao("Gerar meu código").click(); await pagina.getByRole("alert").getByText("Clara Prates Teste: marque a autorização do responsável legal.").waitFor(); assert.equal(codigos().length, 1);
  await responsavel.getByLabel("Sou o responsável legal, li e autorizo").check(); await responsavel.getByLabel(/mostrar só o primeiro nome/).check(); await capturar(pagina, "6-vaca-parada"); await semRolagemLateral(pagina, "Vaca Parada");
  await botao("Gerar meu código").click(); const daCrianca = await codigoNaTela(); assert.notEqual(daCrianca, daDupla); await pagina.getByRole("heading", { name: "Outros códigos deste aparelho" }).waitFor(); await pagina.getByText(daDupla).waitFor(); await capturar(pagina, "7-dois-codigos");
  const infantil = codigos().find(({ codigo_curto }) => codigo_curto === daCrianca), [membro] = JSON.parse(infantil.membros);
  assert.equal(infantil.modalidade_id, VACA); assert.ok(infantil.categoria_id); assert.equal(membro.consentimento.responsavel_legal_cpf, ROSA); assert.equal(membro.consentimento.mascarar_nome_publico, 1); assert.ok(membro.consentimento.consentimento_lgpd_em && membro.consentimento.consentimento_lgpd_versao);

  // Menor de 18 em prova livre também precisa do responsável; quem completa 18 até o início não.
  await botao("Fazer código para outra equipe").click(); await prova(/Tiro de Laço Individual/); const inicio = consultar("nuvem", "select data_inicio from rodeios where id = ?", RODEIO)[0].data_inicio, [ano, mes, dia] = inicio.split("-");
  await preencher(lacador("Laçador"), DAVI, "Davi Teste", `${dia}${mes}${Number(ano) - 17}`); await responsavel.waitFor();
  await lacador("Laçador").getByLabel("Data de nascimento").fill(`${dia}${mes}${Number(ano) - 18}`); await responsavel.waitFor({ state: "hidden" });
  // A porteira fechou enquanto a pessoa digitava: a recusa aparece, a lista se atualiza e o digitado não se perde.
  await pagina.getByLabel("Li e aceito o termo de inscrição").check(); const aberta = codigos().length;
  alterar("nuvem", db => db.prepare("update modalidades set porteira_fechada_em = ? where nome = 'Tiro de Laço Individual' and rodeio_id = ?").run(new Date().toISOString(), RODEIO));
  await botao("Gerar meu código").click(); await pagina.getByRole("alert").getByText("O código não foi gerado").waitFor(); assert.equal(codigos().length, aberta); assert.equal(await pagina.getByRole("radio", { name: /Tiro de Laço Individual/ }).isDisabled(), true); await capturar(pagina, "8-porteira-fechada");

  // Com o rodeio correndo no Hub, o código feito no celular chega ao balcão com a equipe pronta.
  await ambiente.iniciarRodeio(); await pagina.goto(endereco); await codigoNaTela(); await botao("Fazer código para outra equipe").click();
  const nomeDuelo = consultar("nuvem", "select nome from modalidades where id = ?", DUELO)[0].nome;
  await pagina.getByRole("radio", { name: nomeDuelo }).check(); await preencher(lacador("Laçador"), IVO, "Ivo Teste", "01021980"); await pagina.getByLabel("Li e aceito o termo de inscrição").check(); await botao("Gerar meu código").click();
  const doRodeio = await codigoNaTela(), secretaria = await ambiente.entrarNoHub(PINS.SECRETARIA);
  for (const [codigo, cpfs] of [[daDupla, [ANA, BENTO]], [daCrianca, [CLARA]], [doRodeio, [IVO]]]) {
    const lido = await ambiente.esperar(() => noHub(`/rodeios/${RODEIO}/pre-fila/${codigo}`, { token: secretaria }).catch(() => null), `código ${codigo} no Hub`);
    assert.deepEqual(lido.membros.map(({ cpf }) => cpf), cpfs);
  }

  // O resgate de verdade: a secretária digita o código no modo turbo, escolhe a forma de pagamento e aperta F2, no ritmo de quem não é datilógrafo.
  const balcao = await (await ambiente.novoAparelho({ viewport: { width: 1366, height: 768 } })).newPage(), { keyboard: teclado } = balcao, RITMO_MS = 250, META_MS = 20_000;
  await balcao.goto(`${origemWeb}/secretaria?rodeio=${RODEIO}`); await balcao.getByLabel("PIN da secretaria").fill(PINS.SECRETARIA); await teclado.press("Enter");
  await balcao.getByLabel("Dinheiro na gaveta para troco").fill("100"); await teclado.press("Enter");
  const campoCodigo = balcao.getByLabel("Código Pré-Fila (4 dígitos)"), recebidas = balcao.getByRole("region", { name: "Últimas recebidas" }), equipe = balcao.getByRole("region", { name: "Equipe" }), tempos = [];
  for (const [indice, { codigo, nomes, forma, valor, prova: idProva }] of [{ codigo: daDupla, nomes: ["Ana Prates Teste", "Bento Dorneles Teste"], forma: "1", valor: 26_000, prova: DUPLA }, { codigo: daCrianca, nomes: ["Clara Prates Teste"], forma: "2", valor: 4_000, prova: VACA }].entries()) {
    const sec = `SEC-${String(indice + 1).padStart(4, "0")}`;
    await balcao.waitForFunction(item => document.activeElement === item, await campoCodigo.elementHandle()); const inicio = Date.now();
    await teclado.type(codigo.toLowerCase(), { delay: RITMO_MS }); await teclado.press("Enter");
    for (const nome of nomes) await equipe.getByText(nome, { exact: false }).first().waitFor();
    await balcao.waitForTimeout(RITMO_MS); await teclado.press(forma); await balcao.waitForTimeout(RITMO_MS); await teclado.press("F2");
    await recebidas.getByText(sec, { exact: true }).waitFor(); const ms = Date.now() - inicio; tempos.push(ms);
    assert.ok(ms < META_MS, `o resgate de ${codigo} levou ${ms} ms, acima da meta de ${META_MS} ms`); await capturar(balcao, `9-resgate-${sec}`);
    // O que o balcão recebeu chega à nuvem sozinho, com o dinheiro e a autorização do responsável.
    const [gravada] = await ambiente.esperar(() => { const linhas = consultar("nuvem", "select i.id, i.modalidade_id as prova, i.status_pagamento as situacao, i.valor_pago_centavos as valor, p.status as codigo from inscricoes i join pre_inscricoes_fila p on p.inscricao_gerada_id = i.id where p.codigo_curto = ? and i.codigo_formacao = ?", codigo, sec); return linhas.length ? linhas : null; }, `${sec} na nuvem`);
    assert.deepEqual([gravada.prova, gravada.situacao, gravada.valor, gravada.codigo], [idProva, "PAGO", valor, "RESGATADA"]);
  }
  for (const banco of ["hub", "nuvem"]) {
    const [clara] = consultar(banco, "select nome, responsavel_legal_cpf as responsavel, consentimento_lgpd_em as em, consentimento_lgpd_versao as versao, mascarar_nome_publico as mascarar from competidores where cpf = ?", CLARA);
    assert.deepEqual([clara.nome, clara.responsavel, clara.mascarar, Boolean(clara.em && clara.versao)], ["Clara Prates Teste", ROSA, 1, true], banco);
  }
  // Código já usado não vira outra inscrição.
  await teclado.type(daDupla, { delay: 50 }); await teclado.press("Enter"); await balcao.getByRole("alert").getByText("Código de pré-fila indisponível.", { exact: true }).waitFor(); await teclado.press("1"); await teclado.press("F2"); await balcao.getByRole("listitem").getByText("Código de pré-fila indisponível.", { exact: true }).waitFor(); await capturar(balcao, "9-codigo-usado");
  assert.equal(consultar("hub", "select count(*) as total from inscricoes where codigo_formacao like 'SEC-%'")[0].total, 2);

  // Endereço errado, endereço com marcação e rodeio encerrado.
  const outro = await (await ambiente.novoAparelho()).newPage();
  await outro.goto(`${origemWeb}/r/nao-existe/pre-fila`); await outro.getByRole("heading", { name: "Rodeio não encontrado" }).waitFor();
  await outro.goto(`${origemWeb}/r/${encodeURIComponent('"><img src=x onerror=alert(1)>')}/pre-fila`); await outro.getByRole("heading", { name: "Rodeio não encontrado" }).waitFor(); assert.equal(await outro.locator("img").count(), 0);
  alterar("nuvem", db => db.prepare("update rodeios set status = 'ENCERRADO' where id = ?").run(RODEIO)); await outro.goto(endereco); await outro.getByRole("heading", { name: "Pré-fila fechada" }).waitFor();

  assert.deepEqual(avisosDoNavegador, []); assert.deepEqual(ambiente.errosPagina, []);
  console.log(`Pré-fila aprovada: menos de 50 KB, dupla, criança com responsável, um código só com resposta perdida, nuvem fora do ar, porteira fechada e resgate no modo turbo em ${tempos.map(ms => `${(ms / 1000).toFixed(1)} s`).join(" e ")}.`);
} catch (erro) { await ambiente.falhou(); throw erro; } finally { await ambiente.fechar(); }
