import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as servidorHttp } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { v7 } from "uuid";
import { aguardar, encerrar, exec, iniciar, portaLivre, raiz } from "./servicos.mjs";

// Executa somente com dados e PINs de demonstração em banco temporário. CAPTURAS=pasta grava as telas para conferência visual.
const tenant = "018f7f11-0000-7000-8000-000000000001", rodeio = "018f7f11-0000-7000-8000-000000000002", rascunho = "018f7f11-0000-7000-8000-000000000003", cancha = "018f7f11-0000-7000-8000-000000000004";
const dupla = "018f7f11-0000-7000-8000-000000000014", duelo = "018f7f11-0000-7000-8000-000000000015", individual = "018f7f11-0000-7000-8000-000000000018";
const capturas = process.env.CAPTURAS;
/** Intervalo entre teclas nas inscrições cronometradas: quatro por segundo, digitação de quem não é datilógrafo. */
const RITMO_MS = 250, META_MS = 20_000;

const pasta = await mkdtemp(join(tmpdir(), "gestaocampeira-secretaria-e2e-"));
const papel = [];
const impressora = createServer(socket => { const partes = []; socket.on("data", dados => partes.push(dados)); socket.once("end", () => papel.push(Buffer.concat(partes).toString("latin1"))); });
/** Hub lento: recusa a sessão na hora, mas o corpo da resposta só chega depois. */
const recusasAbertas = new Set();
const lento = servidorHttp((_pedido, resposta) => {
  resposta.writeHead(401, { "content-type": "application/json", "access-control-allow-origin": "*" }); resposta.flushHeaders();
  const recusa = { fim: setTimeout(() => resposta.end('{"erro":"Sessão inválida ou expirada."}'), 4_000) };
  recusasAbertas.add(recusa); resposta.once("close", () => { clearTimeout(recusa.fim); recusasAbertas.delete(recusa); });
});
let hub, web, browser, pagina;
try {
  const arquivo = join(pasta, "hub.db"), databaseUrl = pathToFileURL(arquivo).href;
  const portas = new Set(); while (portas.size < 2) portas.add(await portaLivre());
  const [portaHub, portaWeb] = portas, origemHub = `http://localhost:${portaHub}`, origemWeb = `http://localhost:${portaWeb}`;
  for (const tarefa of ["db:migrate", "db:seed"]) await exec("pnpm", ["--filter", "@gestao-campeira/db", tarefa], { cwd: raiz, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl }, timeout: 120_000 });
  const agora = new Date().toISOString(), codigos = {};
  const db = new DatabaseSync(arquivo);
  try {
    const inscritas = id => db.prepare("select id, codigo_formacao as codigo, valor_devido_centavos as valor from inscricoes where modalidade_id = ? order by id").all(id);
    const pagar = db.prepare("update inscricoes set status_pagamento = 'PAGO', valor_pago_centavos = valor_devido_centavos where id = ?");
    for (const item of inscritas(duelo).slice(0, 3)) pagar.run(item.id);
    const regras = JSON.parse(db.prepare("select config_regras_json from modalidades where id = ?").get(duelo).config_regras_json);
    db.prepare("update modalidades set intervalo_minimo_descanso = 0, config_regras_json = ? where id = ?").run(JSON.stringify({ ...regras, armadas_por_volta: 1, armadas_por_integrante: [1] }), duelo);
    // Pagamentos do portal que chegaram com o rodeio correndo, como a sincronização os deixaria no Hub.
    const cobrar = (item, situacao) => db.prepare("insert into transacoes_financeiras (id, client_mutation_id, tenant_id, rodeio_id, inscricao_id, tipo, origem, metodo, status, valor_bruto_centavos, valor_liquido_ctg_centavos, gateway_payment_id, created_at) values (?, ?, ?, ?, ?, 'INSCRICAO', 'ONLINE', 'PIX', ?, ?, ?, ?, ?)")
      .run(v7(), v7(), tenant, rodeio, item.id, situacao, item.valor, item.valor, `demo_${item.id}`, agora);
    const [, , , , , , aIncluir, aDevolver] = inscritas(dupla), [estornada] = inscritas(individual);
    cobrar(aIncluir, "PAGO"); cobrar(aDevolver, "PAGO"); pagar.run(estornada.id); cobrar(estornada, "ESTORNADO");
    Object.assign(codigos, { incluir: aIncluir.codigo, devolver: aDevolver.codigo, estorno: estornada.codigo });
    const pessoa = nome => db.prepare("select id, cpf from competidores where nome = ?").get(nome);
    // O cadastro contradiz a pré-fila M4P9, e outra pessoa tem crédito de um rodeio que a chuva parou.
    db.prepare("update competidores set nome = 'Thiago Cardozo', data_nascimento = '1979-08-02' where id = ?").run(pessoa("Tiago Cardoso").id);
    db.prepare("insert into creditos_competidores (id, tenant_id, competidor_id, rodeio_origem_id, valor_centavos, created_at, reservado_rodeio_id) values (?, ?, ?, ?, 15000, ?, ?)").run(v7(), tenant, pessoa("Felipe Rodrigues").id, rascunho, agora, rodeio);
    codigos.cpfAntonio = pessoa("Antônio Fagundes").cpf;
    db.prepare("update rodeios set status = 'EM_ANDAMENTO' where id = ?").run(rodeio);
  } finally { db.close(); }
  const consultar = (sql, ...valores) => { const leitura = new DatabaseSync(arquivo, { readOnly: true, timeout: 5000 }); try { return leitura.prepare(sql).all(...valores).map(linha => ({ ...linha })); } finally { leitura.close(); } };
  const contar = (sql, ...valores) => consultar(`select count(*) as total from ${sql}`, ...valores)[0].total;
  await exec("pnpm", ["--filter", "@gestao-campeira/web", "build"], { cwd: raiz, env: { ...process.env, NEXT_PUBLIC_HUB_API_URL: origemHub }, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
  impressora.listen(0, "127.0.0.1"); await once(impressora, "listening");
  const subirHub = segredo => iniciar(["--filter", "@gestao-campeira/hub-lan", "start"], { HUB_DATABASE_URL: databaseUrl, HUB_PORT: String(portaHub), WEB_ORIGIN: origemWeb, JWT_SECRET: segredo, PUBLIC_PORTAL_URL: "https://portal.exemplo.test", PRINTER_MODE: "TCP", PRINTER_TCP_HOST: "127.0.0.1", PRINTER_TCP_PORT: String(impressora.address().port) });
  hub = subirHub("chave-exclusiva-do-teste-e2e-sem-dados-reais");
  web = iniciar(["--filter", "@gestao-campeira/web", "exec", "next", "start", "--port", String(portaWeb)], {});
  await Promise.all([aguardar(`${origemHub}/`, hub.processo), aguardar(`${origemWeb}/`, web.processo)]);
  const post = async (caminho, dados, token) => {
    const resposta = await fetch(`${origemHub}/api/v1${caminho}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(dados) });
    const corpo = await resposta.json();
    assert.ok(resposta.ok, `${caminho} recusado: ${resposta.status} ${JSON.stringify(corpo)}`);
    return corpo;
  };

  // Primeira volta do duelo em andamento, com uma equipe já eliminada: é a que pode comprar recompra.
  const diretor = await post("/auth/login-pin", { rodeio_id: rodeio, pin: "222222" }), juiz = await post("/auth/login-pin", { rodeio_id: rodeio, pin: "444444" });
  const { volta_id } = await post(`/modalidades/${duelo}/voltas/gerar-ordem`, { client_mutation_id: v7(), cancha_id: cancha, device_id: "direcao-e2e" }, diretor.token);
  await post(`/canchas/${cancha}/chamar-proximo`, { client_mutation_id: v7(), device_id: "direcao-e2e" }, diretor.token);
  const [naBrete] = consultar("select o.inscricao_id, o.competidor_atual_id, i.codigo_formacao as codigo from ordem_chamada o join inscricoes i on i.id = o.inscricao_id where o.status = 'NA_BRETE'");
  await post(`/canchas/${cancha}/julgamentos`, { client_mutation_id: v7(), volta_id, inscricao_id: naBrete.inscricao_id, competidor_id: naBrete.competidor_atual_id, numero_tentativa: 1, resultado_binario: "NEGATIVA", device_id: "tablet-e2e", occurred_at: new Date().toISOString() }, juiz.token);
  assert.equal(consultar("select eliminado from inscricoes where id = ?", naBrete.inscricao_id)[0].eliminado, 1);

  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });
  const contexto = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: "pt-BR", timezoneId: "America/Sao_Paulo", acceptDownloads: true }); contexto.setDefaultTimeout(10_000);
  pagina = await contexto.newPage(); const errosPagina = []; pagina.on("pageerror", erro => errosPagina.push(erro.message));
  const { keyboard: teclado } = pagina;
  const botao = nome => pagina.getByRole("button", { name: nome, exact: true });
  const recebidas = pagina.getByRole("region", { name: "Últimas recebidas" }), pagamento = pagina.getByRole("group", { name: "Pagamento" }), codigo = pagina.getByLabel("Código Pré-Fila (4 dígitos)");
  const capturar = async nome => { if (capturas) { await mkdir(capturas, { recursive: true }); await pagina.screenshot({ path: join(capturas, `${nome}.png`), fullPage: true }); } };
  /** O balcão usa o monitor que houver no parque: nada pode exigir rolagem para o lado. */
  const conferirLarguras = async nome => {
    for (const [width, height] of [[1280, 720], [1024, 768], [800, 600]]) { await pagina.setViewportSize({ width, height }); assert.ok(await pagina.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${nome} rola para o lado em ${width} pixels`); await capturar(`${nome}-${width}`); }
    await pagina.setViewportSize({ width: 1366, height: 768 });
  };
  /** Abre abas e aciona botões secundários pelo teclado, como quem chegou neles com Tab. */
  const acionar = alvo => alvo.press("Enter");
  let ritmo = 0; const tempos = [];
  const digitar = texto => teclado.type(texto, { delay: ritmo });
  const tecla = async (nome, vezes = 1) => { for (let i = 0; i < vezes; i++) { if (ritmo) await pagina.waitForTimeout(ritmo); await teclado.press(nome); } };
  const focoEm = async alvo => { await alvo.waitFor(); await pagina.waitForFunction(item => document.activeElement === item, await alvo.elementHandle()); };
  /** Do foco no código da pré-fila até a inscrição gravada, com as teclas no ritmo de uma pessoa. */
  async function cronometrar(nome, fazer) {
    await focoEm(codigo); ritmo = RITMO_MS; const inicio = Date.now();
    try { await fazer(); } finally { ritmo = 0; }
    const ms = Date.now() - inicio; tempos.push({ nome, ms });
    assert.ok(ms < META_MS, `${nome} levou ${ms} ms, acima da meta de ${META_MS} ms`);
  }
  let numero = 0;
  /** Confere a gravação, a impressão única e a volta do foco para a próxima pessoa. */
  async function recebida({ equipe, valor, tipo = "INSCRICAO" }) {
    numero += 1; const sec = `SEC-${String(numero).padStart(4, "0")}`, primeira = recebidas.getByRole("listitem").first();
    await primeira.getByText(sec, { exact: true }).waitFor(); await primeira.getByText("Enviado à impressora").waitFor();
    assert.ok((await primeira.textContent()).includes(equipe), `${sec} deveria mostrar ${equipe}`);
    const [linha] = consultar("select id, status_pagamento, valor_pago_centavos from inscricoes where codigo_formacao = ?", sec);
    assert.deepEqual([linha.status_pagamento, linha.valor_pago_centavos], ["PAGO", valor]);
    assert.equal(contar("transacoes_financeiras where inscricao_id = ? and tipo = ? and status = 'PAGO'", linha.id, tipo), 1);
    assert.equal(papel.filter(texto => texto.includes(sec)).length, 1, `${sec} deveria sair uma vez na impressora`);
    await focoEm(codigo);
    return { sec, id: linha.id };
  }
  const modalidade = pagina.getByRole("combobox", { name: "Modalidade", exact: true });
  /** Enter vazio pula o código. Na primeira vez cai na modalidade; depois ela já vem escolhida, e quem quer trocar volta com Shift+Tab. */
  async function escolherModalidade(nome) { await tecla("Enter"); for (let volta = 0; volta < 3 && !await modalidade.evaluate(item => item === document.activeElement); volta++) await tecla("Shift+Tab"); await focoEm(modalidade); await digitar(nome); await tecla("Enter"); }

  await pagina.goto(`${origemWeb}/secretaria?rodeio=${rodeio}`);
  await focoEm(pagina.getByLabel("PIN da secretaria")); await digitar("555555"); await tecla("Enter");
  await pagina.getByText("Este PIN não pertence à secretaria.").waitFor(); await capturar("01-acesso");
  await focoEm(pagina.getByLabel("PIN da secretaria")); await digitar("666666"); await tecla("Enter");
  const troco = pagina.getByLabel("Dinheiro na gaveta para troco");
  await focoEm(troco); await digitar("12.5"); await tecla("Enter"); await pagina.getByText("Digite o valor em reais, como 150 ou 150,50.").waitFor(); await capturar("02-abrir-caixa");
  await troco.press("Control+A"); await digitar("150,50"); await tecla("Enter");
  await focoEm(codigo); await capturar("03-turbo-vazio");
  assert.deepEqual(consultar("select fechado_em, saldo_inicial_centavos from sessoes_caixa"), [{ fechado_em: null, saldo_inicial_centavos: 15_050 }]);

  await cronometrar("código da pré-fila", async () => { await digitar("a7k2"); await tecla("Enter"); await digitar("1"); await tecla("F2"); await recebidas.getByText("SEC-0001").waitFor(); });
  await recebida({ equipe: "Gustavo Nunes e Bruno Duarte", valor: 26_000 }); await capturar("04-prefila-recebida");
  // Sem pré-fila: busca pelo nome, com quem já tem cadastro.
  await cronometrar("individual pelo nome", async () => { await escolherModalidade("Tiro"); await digitar("Mariana"); await pagina.getByRole("option", { name: /Mariana Lopes/u }).waitFor(); await tecla("Enter"); await digitar("2"); await tecla("F2"); await recebidas.getByText("SEC-0002").waitFor(); });
  await recebida({ equipe: "Mariana Lopes", valor: 12_000 });

  // A modalidade da última inscrição fica escolhida. Pessoa nova entra só com CPF e nome, sem data nem responsável.
  await cronometrar("individual com cadastro novo", async () => { await tecla("Enter"); await digitar("52998224725"); await focoEm(pagina.getByLabel("Nome completo")); await digitar("Maria Aparecida Rolim"); await tecla("Enter"); await digitar("1"); await tecla("F2"); await recebidas.getByText("SEC-0003").waitFor(); });
  await recebida({ equipe: "Maria Aparecida Rolim", valor: 12_000 });
  assert.deepEqual(consultar("select nome, data_nascimento, cadastro_simplificado_turbo from competidores where cpf = '52998224725'"), [{ nome: "Maria Aparecida Rolim", data_nascimento: null, cadastro_simplificado_turbo: 1 }]);

  // Hub lento: o que a pessoa tecla enquanto o cadastro abre vai para o campo certo. Número de CPF não vira forma de pagamento, nem o contrário.
  const rotaCadastro = "**/competidores/cadastro", laçador2 = pagina.getByLabel("CPF ou nome do laçador 2");
  await pagina.route(rotaCadastro, async rota => { await new Promise(pronto => setTimeout(pronto, 1200)); await rota.continue(); });
  const escolherSemEsperar = async (nome, seguintes) => { await digitar(nome); await pagina.getByRole("option", { name: nome }).waitFor(); await tecla("Enter"); await digitar(seguintes); await pagina.getByText(`Abrindo o cadastro de ${nome}`, { exact: false }).waitFor(); };
  await escolherModalidade("La"); await focoEm(pagina.getByLabel("CPF ou nome do laçador 1")); await escolherSemEsperar("Mariana Lopes", "129"); await focoEm(laçador2); assert.equal(await laçador2.inputValue(), "129"); assert.equal(await pagamento.locator(".metodo-ativo").count(), 0);
  await tecla("Control+A"); await escolherSemEsperar("Gustavo Nunes", "3"); await pagamento.locator(".metodo-ativo").getByText("Cartão de crédito").waitFor(); await pagina.unroute(rotaCadastro);
  await tecla("Escape", 2); await focoEm(codigo); assert.equal(await pagamento.locator(".metodo-ativo").count(), 0);
  // A dupla não fica lembrada: digitar "La" com ela já escolhida pularia para a modalidade seguinte.
  await modalidade.selectOption({ label: "Tiro de Laço Individual" }); await tecla("Escape"); await focoEm(codigo);

  // Dupla digitada em que os dois laçam no mesmo cavalo.
  await escolherModalidade("La"); await focoEm(pagina.getByLabel("CPF ou nome do laçador 1"));
  await digitar(codigos.cpfAntonio); await focoEm(pagina.getByLabel("CPF ou nome do laçador 2"));
  await digitar("11144477734"); await pagina.getByText("Este CPF não confere. Revise os números.").waitFor(); await capturar("05-cpf-invalido");
  await tecla("Backspace"); await digitar("5"); await focoEm(pagina.getByLabel("Nome completo")); await digitar("José Antônio Prestes"); await tecla("Enter");
  await acionar(botao("José Antônio Prestes compartilha cavalo com outra pessoa")); await focoEm(pagina.getByLabel("Compartilha cavalo com", { exact: true })); await capturar("06-cavalo");
  await tecla("Shift+Tab"); await tecla("Enter"); await pagina.getByText("Divide o cavalo com").waitFor();
  await pagamento.getByText("R$ 260,00").waitFor(); await digitar("3"); await capturar("07-dupla-completa"); await tecla("F2");
  const comCavalo = await recebida({ equipe: "Antônio Fagundes e José Antônio Prestes", valor: 26_000 });
  const cavalos = consultar("select chave_cavalo_compartilhado as chave from inscricao_membros where inscricao_id = ?", comCavalo.id);
  assert.ok(cavalos.length === 2 && cavalos[0].chave && cavalos[0].chave === cavalos[1].chave, "Os dois laçadores deveriam ficar com o mesmo cavalo");

  // Criança em categoria com idade: sem responsável não há como receber.
  await escolherModalidade("Vaca"); await focoEm(pagina.getByLabel("CPF ou nome do laçador")); await digitar("39053344705"); await focoEm(pagina.getByLabel("Nome completo")); await digitar("Bento Prestes"); await tecla("Enter");
  await focoEm(pagina.getByLabel("Nascimento")); await digitar("15032018"); await tecla("F2");
  await pagamento.getByText("Bento Prestes: informe o nome do responsável legal.").waitFor(); await capturar("08-menor-sem-responsavel");
  assert.equal(contar("competidores where cpf = '39053344705'"), 0);
  await focoEm(pagina.getByLabel("Nome do responsável")); await digitar("José Antônio Prestes"); await tecla("Enter"); await focoEm(pagina.getByLabel("CPF do responsável")); await digitar("11144477735"); await tecla("Enter");
  await focoEm(pagina.getByLabel("O responsável leu e autorizou agora")); await tecla("Space"); await pagamento.getByText("R$ 40,00").waitFor(); await digitar("1"); await capturar("09-menor-completo"); await conferirLarguras("09-menor-completo"); await tecla("F2");
  await recebida({ equipe: "Bento Prestes", valor: 4_000 });
  const [crianca] = consultar("select data_nascimento, responsavel_legal_nome, responsavel_legal_cpf, consentimento_lgpd_em, consentimento_lgpd_versao from competidores where cpf = '39053344705'");
  assert.equal(crianca.data_nascimento, "2018-03-15");
  assert.deepEqual([crianca.responsavel_legal_nome, crianca.responsavel_legal_cpf, crianca.consentimento_lgpd_versao], ["José Antônio Prestes", "11144477735", "1"]); assert.ok(crianca.consentimento_lgpd_em);

  // O cadastro contradiz a pré-fila: a tela mostra os dois lados e só recebe depois da decisão.
  await digitar("m4p9"); await tecla("Enter"); const conferir = pagina.getByRole("region", { name: /Conferir o cadastro/u });
  await conferir.getByRole("cell", { name: "Thiago Cardozo" }).waitFor(); await conferir.getByRole("cell", { name: "Tiago Cardoso", exact: true }).waitFor(); await digitar("1"); await tecla("F2");
  await pagamento.getByText("Confira o cadastro antes de receber.").waitFor(); await capturar("10-conferir-cadastro");
  await focoEm(botao("Manter o cadastro")); await tecla("Enter"); await pagina.getByText("fica valendo o cadastro.").waitFor(); await pagamento.getByText("Agora está completo.", { exact: false }).waitFor(); await tecla("F2");
  await recebida({ equipe: "Thiago Cardozo", valor: 12_000 });
  assert.equal(contar("competidores where nome = 'Thiago Cardozo'"), 1);

  // Crédito por chuva cobre o valor inteiro e dispensa a forma de pagamento.
  await escolherModalidade("Tiro"); await digitar("Felipe Rod"); await pagina.getByRole("option", { name: /Felipe Rodrigues/u }).waitFor(); await tecla("Enter");
  const credito = pagamento.getByLabel(/Usar crédito por chuva de Felipe Rodrigues/u); await credito.press("Space"); await pagamento.getByText("Sobram R$ 30,00 para outra inscrição", { exact: false }).waitFor(); await capturar("11-credito"); await tecla("F2");
  await recebida({ equipe: "Felipe Rodrigues", valor: 12_000 }); 
  assert.equal(contar("creditos_competidores where utilizado = 0 and valor_centavos = 3000"), 1);

  // O Hub grava, mas a resposta se perde duas vezes. A tela segura o próximo pedido e repete o mesmo até saber.
  const pedidos = [];
  await contexto.route("**/inscricoes/turbo", async rota => { pedidos.push(rota.request().postDataJSON()); if (pedidos.length <= 2) { await rota.fetch(); await rota.abort("failed"); } else await rota.continue(); });
  await tecla("Enter"); await digitar("86288366757"); await focoEm(pagina.getByLabel("Nome completo")); await digitar("Rosa Medeiros"); await tecla("Enter"); await digitar("2"); await pagamento.getByText("R$ 120,00").waitFor(); await tecla("F2");
  await pagina.getByRole("heading", { name: "Não sabemos se a inscrição de Rosa Medeiros foi gravada" }).waitFor(); await capturar("12-pedido-incerto");
  await tecla("F2"); assert.equal(await botao("Sair").isDisabled(), true);
  await recebida({ equipe: "Rosa Medeiros", valor: 12_000 });
  assert.equal(pedidos.length, 3); assert.deepEqual(pedidos[1], pedidos[0]); assert.deepEqual(pedidos[2], pedidos[0]);
  assert.equal(contar("inscricao_membros m join competidores c on c.id = m.competidor_id where c.cpf = '86288366757'"), 1);
  await contexto.unroute("**/inscricoes/turbo");

  // Duelo com a volta correndo: a tela diz a posição e a equipe entra nela.
  await escolherModalidade("Duelo"); await digitar("Camila"); await pagina.getByRole("option", { name: /Camila Nunes/u }).waitFor(); await tecla("Enter");
  await pagamento.getByText("Entra na 1ª volta, posição 4", { exact: false }).waitFor(); await digitar("1"); await capturar("13-porteira-aberta"); await tecla("F2");
  const encaixada = await recebida({ equipe: "Camila Nunes", valor: 15_000 });
  assert.deepEqual(consultar("select posicao, status from ordem_chamada where inscricao_id = ?", encaixada.id), [{ posicao: 4, status: "AGUARDANDO" }]);

  // Segunda via e recompra saem da aba de inscrições.
  const inscricoes = pagina.getByRole("region", { name: "Inscrições", exact: true }); await acionar(botao("Inscrições")); await focoEm(pagina.getByLabel("Código, CPF ou nome")); await inscricoes.getByText("SEC-0001").waitFor(); await capturar("14-inscricoes"); await conferirLarguras("14-inscricoes");
  await digitar("SEC-0001"); await inscricoes.getByText("1 inscrição", { exact: true }).waitFor(); await acionar(botao("Imprimir SEC-0001")); await inscricoes.getByText("Enviado à impressora").waitFor();
  assert.equal(papel.filter(texto => texto.includes("SEC-0001")).length, 2);
  const [baixado] = await Promise.all([pagina.waitForEvent("download"), acionar(botao("Baixar PDF de SEC-0001"))]);
  assert.ok((await readFile(await baixado.path(), "latin1")).startsWith("%PDF-"));
  await pagina.getByLabel("Código, CPF ou nome").press("Control+A"); await digitar(naBrete.codigo); await inscricoes.getByText("Eliminada").waitFor(); await capturar("15-eliminada");
  await acionar(botao(`Vender recompra de ${naBrete.codigo}`)); await pagina.getByRole("heading", { name: `Recompra de ${naBrete.codigo}` }).waitFor(); await pagamento.getByText("R$ 150,00").waitFor(); await digitar("4"); await capturar("16-recompra"); await tecla("F2");
  const recompra = await recebida({ equipe: "", valor: 15_000, tipo: "RECOMPRA" });
  assert.equal(consultar("select inscricao_origem_id as origem from inscricoes where id = ?", recompra.id)[0].origem, naBrete.inscricao_id);
  assert.ok(papel.some(texto => texto.includes(recompra.sec) && texto.includes("COMPROVANTE DE RECOMPRA")));

  // Dinheiro do portal que chegou com a prova correndo: incluir, devolver ou deixar para a direção.
  const online = pagina.getByRole("region", { name: "Pagamentos online" }); await acionar(pagina.getByRole("button", { name: /^Pagamentos online/u })); await online.getByText(codigos.estorno).waitFor(); await capturar("17-online"); await conferirLarguras("17-online");
  assert.equal(await online.getByRole("listitem").filter({ hasText: codigos.estorno }).getByRole("button").count(), 0);
  await acionar(botao(`Incluir ${codigos.incluir} na prova`)); await online.getByText("incluída. A posição sai no sorteio.").waitFor();
  await acionar(botao(`Devolver o pagamento de ${codigos.devolver}`)); await focoEm(pagina.getByLabel("Motivo da devolução")); await digitar("curto"); assert.equal(await botao("Confirmar devolução").isDisabled(), true);
  await digitar(" demais, a equipe desistiu"); await capturar("18-devolucao"); await tecla("Enter"); await online.getByText("marcada para devolução.", { exact: false }).waitFor(); await capturar("19-online-decidido");
  const situacaoDe = codigoFormacao => consultar("select status_pagamento as situacao from inscricoes where codigo_formacao = ?", codigoFormacao)[0].situacao;
  assert.deepEqual([situacaoDe(codigos.incluir), situacaoDe(codigos.devolver)], ["PAGO", "CANCELADO"]);

  // O Hub cai com uma equipe na tela e volta recusando a sessão antiga: nada do que foi digitado se perde.
  await acionar(botao("Modo turbo")); await focoEm(codigo); await escolherModalidade("Tiro"); await digitar("15350946056"); await focoEm(pagina.getByLabel("Nome completo")); await digitar("Noel Guimarães"); await tecla("Enter"); await digitar("1"); await pagamento.getByText("R$ 120,00").waitFor();
  process.kill(-hub.processo.pid, "SIGKILL"); await pagina.getByText("Sem conexão com o Hub", { exact: true }).waitFor({ timeout: 20_000 }); await capturar("20-hub-fora");
  await tecla("F2"); await pagamento.getByText("Sem conexão com o Hub. A equipe continua na tela; receba quando ele voltar.").waitFor();
  hub = subirHub("outra-chave-do-teste-e2e-que-invalida-a-sessao"); await aguardar(`${origemHub}/`, hub.processo);
  const renovar = pagina.getByRole("dialog", { name: "Sua sessão terminou" }); await renovar.waitFor({ timeout: 20_000 }); await capturar("21-renovar");
  await focoEm(renovar.getByLabel("PIN da secretaria")); await digitar("222222"); await tecla("Enter"); await renovar.getByText("Este PIN não pertence à secretaria.").waitFor();
  // Uma consulta da sessão antiga ainda está no ar quando a nova entra: a recusa dela não pode pedir o PIN outra vez.
  lento.listen(0, "127.0.0.1"); await once(lento, "listening");
  await contexto.route("**/balcao", rota => rota.continue({ url: `http://127.0.0.1:${lento.address().port}/` }));
  for (const limite = Date.now() + 15_000; !recusasAbertas.size;) { assert.ok(Date.now() < limite, "A consulta da sessão antiga não saiu"); await pagina.waitForTimeout(50); }
  await focoEm(renovar.getByLabel("PIN da secretaria")); await digitar("666666"); await contexto.unroute("**/balcao"); await tecla("Enter"); await renovar.waitFor({ state: "detached" });
  await pagamento.getByText("Agora está completo. Confira o valor e aperte F2.").waitFor(); await pagina.getByText("Hub conectado").waitFor(); await capturar("22-renovada"); await tecla("F2");
  await recebida({ equipe: "Noel Guimarães", valor: 12_000 });

  // O F2 sai antes de a tela saber da queda. O mesmo pedido atravessa a troca de sessão e vale uma vez só.
  await escolherModalidade("Tiro"); await digitar("12345678909"); await focoEm(pagina.getByLabel("Nome completo")); await digitar("Celso Portela"); await tecla("Enter"); await digitar("2"); await pagamento.getByText("R$ 120,00").waitFor();
  process.kill(-hub.processo.pid, "SIGKILL"); await tecla("F2"); await pagina.getByRole("alert", { name: "Pedido sem resposta" }).waitFor(); await capturar("25-pedido-incerto"); assert.equal(contar("inscricoes where codigo_formacao = 'SEC-0012'"), 0);
  hub = subirHub("terceira-chave-do-teste-e2e-que-invalida-a-sessao"); await aguardar(`${origemHub}/`, hub.processo);
  await renovar.waitFor({ timeout: 20_000 }); await focoEm(renovar.getByLabel("PIN da secretaria")); await digitar("666666"); await tecla("Enter"); await renovar.waitFor({ state: "detached" });
  await recebida({ equipe: "Celso Portela", valor: 12_000 });

  // Fechamento: a contagem vem antes do esperado, e a diferença aparece.
  const total = consultar("select coalesce(sum(valor_bruto_centavos), 0) as total from transacoes_financeiras where origem = 'SECRETARIA' and metodo = 'DINHEIRO'")[0].total + 15_050;
  await acionar(botao("Caixa")); await focoEm(pagina.getByLabel("Dinheiro contado na gaveta, com o troco")); assert.ok(!(await pagina.getByRole("region", { name: "Caixa", exact: true }).textContent()).includes("esperado na gaveta"));
  const contado = total - 1_000; await digitar((contado / 100).toFixed(2).replace(".", ",")); await tecla("Enter"); await focoEm(pagina.getByRole("button", { name: /^Fechar com/u })); await capturar("23-fechar-caixa"); await tecla("Enter");
  await pagina.getByText("Faltam R$ 10,00 na gaveta.").waitFor(); await capturar("24-caixa-fechado"); await conferirLarguras("24-caixa-fechado");
  await acionar(botao("Imprimir turno de caixa")); await pagina.getByRole("region", { name: "Conferência do caixa" }).getByText("Enviado à impressora").waitFor();

  const guardado = await pagina.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]));
  assert.ok(!/eyJ|52998224725|Rosa/u.test(guardado), "Sessão e dados pessoais não podem ficar gravados no computador do balcão.");
  await pagina.reload(); await focoEm(pagina.getByLabel("PIN da secretaria"));
  assert.deepEqual(errosPagina, []);
  console.log(`Secretaria E2E: ${numero} inscrições só pelo teclado, impressão pela rede, resposta perdida sem cobrança dupla, cadastro divergente, menor com responsável, cavalo dividido, crédito, encaixe, recompra, pagamentos online, queda do Hub, sessão renovada e caixa verificados.`);
  console.log(`Tempo na tela a ${1000 / RITMO_MS} teclas por segundo: ${tempos.map(({ nome, ms }) => `${nome} ${(ms / 1000).toFixed(1)} s`).join("; ")}. Não inclui a conversa com a pessoa.`);
} catch (erro) {
  if (pagina && capturas) await pagina.screenshot({ path: join(capturas, "falha.png"), fullPage: true }).catch(() => undefined);
  if (hub) console.error("Hub de teste:", hub.saida());
  if (web) console.error("Web de teste:", web.saida());
  throw erro;
} finally {
  await browser?.close(); await Promise.all([encerrar(hub), encerrar(web)]); impressora.close(); lento.close(); await rm(pasta, { recursive: true, force: true });
}
