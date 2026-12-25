import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { createServer as servidorHttps } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { encode } from "uqr";
import { v7 } from "uuid";
import { aguardar, encerrar, exec, iniciar, portaLivre, raiz } from "./servicos.mjs";

// Cenário 13 da SPEC pelas telas reais: nuvem, processo do Hub e web atrás de HTTPS, com certificado e impressora TCP só deste teste.
const tenant = "018f7f11-0000-7000-8000-000000000001", rodeio = "018f7f11-0000-7000-8000-000000000003", cancha = v7(), device = v7();
const desenhoQr = conteudo => encode(conteudo, { ecc: "M", border: 4 }).data.flatMap((linha, y) => linha.flatMap((escuro, x) => escuro ? [`M${x} ${y}h1v1h-1z`] : [])).join("");
const capturas = process.env.CAPTURAS, credencial = "credencial-exclusiva-do-pre-voo-em-navegador", segredo = "chave-exclusiva-do-teste-e2e-sem-dados-reais";

/** Mesmo papel do Caddy na rede do rodeio: termina o TLS e separa Hub e web pelo caminho. */
function proxyTls(certificado, porta, destino) {
  const repassar = (pedido, aoResponder) => {
    const saida = request({ host: "127.0.0.1", port: destino(pedido.url), method: pedido.method, path: pedido.url, headers: pedido.headers }, aoResponder);
    return saida;
  };
  const servidor = servidorHttps(certificado, (pedido, resposta) => {
    const saida = repassar(pedido, origem => { resposta.writeHead(origem.statusCode, origem.headers); origem.pipe(resposta); });
    saida.on("error", () => { if (!resposta.headersSent) resposta.writeHead(502); resposta.end(); });
    pedido.pipe(saida);
  });
  servidor.on("upgrade", (pedido, cliente, inicio) => {
    const saida = repassar(pedido); saida.end();
    saida.on("error", () => cliente.destroy()); cliente.on("error", () => saida.destroy());
    saida.on("upgrade", (origem, hub, resto) => {
      cliente.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(origem.headers).map(([nome, valor]) => `${nome}: ${valor}`).join("\r\n")}\r\n\r\n`);
      if (resto.length) cliente.write(resto); if (inicio.length) hub.write(inicio);
      hub.on("error", () => cliente.destroy()); cliente.on("close", () => hub.destroy()); hub.on("close", () => cliente.destroy());
      hub.pipe(cliente); cliente.pipe(hub);
    });
  });
  return new Promise((resolve, reject) => { servidor.once("error", reject); servidor.listen(porta, "127.0.0.1", () => resolve(servidor)); });
}

const pasta = await mkdtemp(join(tmpdir(), "gestaocampeira-prevoo-e2e-"));
const pacotes = []; let aoImprimir;
const impressora = createServer(socket => { socket.on("data", dados => pacotes.push(dados)); socket.once("end", () => aoImprimir?.()); });
let nuvem, hub, web, browser; const proxies = [];
try {
  await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", join(pasta, "chave.pem"), "-out", join(pasta, "certificado.pem")]);
  const certificado = { key: await readFile(join(pasta, "chave.pem")), cert: await readFile(join(pasta, "certificado.pem")) };
  const arquivo = join(pasta, "nuvem.db"), urlNuvem = pathToFileURL(arquivo).href, urlHub = pathToFileURL(join(pasta, "hub.db")).href;
  const portas = new Set(); while (portas.size < 5) portas.add(await portaLivre());
  const [portaNuvem, portaHub, portaWeb, portaPublica, portaApi] = portas;
  const origemWeb = `https://localhost:${portaPublica}`, origemApi = `https://localhost:${portaApi}`;
  const comBanco = (tarefa, url) => exec("pnpm", ["--filter", "@gestao-campeira/db", tarefa], { cwd: raiz, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url }, timeout: 120_000 });
  await comBanco("db:migrate", urlNuvem); await comBanco("db:seed", urlNuvem); await comBanco("db:migrate", urlHub);
  const consultar = (sql, ...valores) => { const leitura = new DatabaseSync(arquivo, { readOnly: true, timeout: 5000 }); try { return leitura.prepare(sql).all(...valores).map(linha => ({ ...linha })); } finally { leitura.close(); } };
  const db = new DatabaseSync(arquivo);
  try {
    db.prepare("update rodeios set status = 'INSCRICOES_ABERTAS' where id = ?").run(rodeio);
    db.prepare("insert into canchas (id, tenant_id, rodeio_id, nome, codigo, created_at) values (?, ?, ?, 'Cancha de teste', 'CT', ?)").run(cancha, tenant, rodeio, new Date().toISOString());
  } finally { db.close(); }
  await exec("pnpm", ["--filter", "@gestao-campeira/web", "build"], { cwd: raiz, env: { ...process.env, NEXT_PUBLIC_HUB_API_URL: origemWeb, NEXT_PUBLIC_CLOUD_API_URL: origemApi }, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
  impressora.listen(0, "127.0.0.1"); await once(impressora, "listening");
  nuvem = iniciar(["--filter", "@gestao-campeira/api", "start"], { DATABASE_URL: urlNuvem, PORT: String(portaNuvem), WEB_ORIGIN: origemWeb, JWT_SECRET: segredo, HUB_SYNC_CREDENTIALS: JSON.stringify([{ tenantId: tenant, token: credencial }]) });
  hub = iniciar(["--filter", "@gestao-campeira/hub-lan", "start"], { HUB_DATABASE_URL: urlHub, HUB_PORT: String(portaHub), WEB_ORIGIN: origemWeb, JWT_SECRET: segredo, CLOUD_API_URL: `http://127.0.0.1:${portaNuvem}`, HUB_SYNC_TOKEN: credencial, HUB_DEVICE_ID: device, PUBLIC_PORTAL_URL: "https://portal.exemplo.test", PRINTER_MODE: "TCP", PRINTER_TCP_HOST: "127.0.0.1", PRINTER_TCP_PORT: String(impressora.address().port) });
  web = iniciar(["--filter", "@gestao-campeira/web", "exec", "next", "start", "--port", String(portaWeb)], {});
  await Promise.all([aguardar(`http://127.0.0.1:${portaNuvem}/`, nuvem.processo), aguardar(`http://127.0.0.1:${portaHub}/`, hub.processo), aguardar(`http://127.0.0.1:${portaWeb}/`, web.processo)]);
  proxies.push(await proxyTls(certificado, portaPublica, url => /^\/(api|socket\.io)\//u.test(url) ? portaHub : portaWeb), await proxyTls(certificado, portaApi, () => portaNuvem));

  // O certificado é criado para esta execução; sem esta opção o navegador recusaria o Service Worker.
  browser = await chromium.launch({ headless: true, args: ["--ignore-certificate-errors"], ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });
  const contexto = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true, ignoreHTTPSErrors: true }); contexto.setDefaultTimeout(30_000);
  const painel = await contexto.newPage(), errosPagina = []; painel.on("pageerror", erro => errosPagina.push(erro.message));
  const botao = (nome, pagina = painel) => pagina.getByRole("button", { name: nome, exact: true });
  const capturar = async (nome, pagina = painel) => { if (capturas) { await mkdir(capturas, { recursive: true }); await pagina.screenshot({ path: join(capturas, `${nome}.png`), fullPage: true }); } };
  const checklist = () => consultar("select * from preflight_checklists where rodeio_id = ?", rodeio)[0];
  const situacao = titulo => painel.locator(".linha", { has: painel.getByRole("heading", { name: titulo, exact: true }) }).locator(".status");
  const esperarSituacao = (titulo, texto) => situacao(titulo).getByText(texto, { exact: true }).waitFor();
  const liberacao = painel.getByRole("region", { name: "Liberação do rodeio" });

  await painel.goto(`${origemWeb}/painel/pre-voo`);
  await painel.getByLabel("E-mail").fill("patrao@sentinela.com.br"); await painel.getByLabel("Senha").fill("campeira123"); await botao("Entrar").click();
  await painel.getByLabel("Rodeio:").selectOption(rodeio);
  await esperarSituacao("Banco de dados", "Pendente"); await capturar("1-sem-testes");
  assert.equal(await botao("Liberar rodeio para operação").isDisabled(), true);
  assert.equal(await botao("Gerar arquivos de contingência").isDisabled(), true);
  // A trava é do serviço, não do botão: sem pré-voo, nem o patrão libera ou inicia o rodeio por fora da tela.
  const pedirDireto = async (caminho, dados, token) => {
    const resposta = await fetch(`http://127.0.0.1:${portaNuvem}/api/v1${caminho}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(dados) });
    return { status: resposta.status, corpo: await resposta.json() };
  };
  const { corpo: { token: doPatrao } } = await pedirDireto("/auth/login", { email: "patrao@sentinela.com.br", senha: "campeira123" });
  const inicioNegado = await pedirDireto(`/rodeios/${rodeio}/iniciar-operacao`, { client_mutation_id: v7() }, doPatrao);
  assert.deepEqual(inicioNegado, { status: 409, corpo: { erro: "O pré-voo precisa ser aprovado antes do início." } });
  assert.equal((await pedirDireto(`/rodeios/${rodeio}/preflight`, { client_mutation_id: v7() }, doPatrao)).status, 409);
  assert.deepEqual(consultar("select status, preflight_aprovado_em from rodeios where id = ?", rodeio), [{ status: "INSCRICOES_ABERTAS", preflight_aprovado_em: null }]);
  const testarBanco = async () => { await botao("Testar banco e ensaio").click(); await painel.getByText("Banco e ensaio conferidos e registrados na nuvem.", { exact: false }).waitFor(); await esperarSituacao("Ensaio de cinco armadas", "Registrado"); };
  await testarBanco();

  // Troca de equipamento antes da liberação: tudo volta a pendente e precisa ser refeito.
  await painel.getByText("Trocou o Hub, a impressora ou o tablet?").click();
  await painel.getByLabel("Motivo da reabertura").fill("Troca do computador do Hub"); await botao("Reabrir pré-voo").click();
  await painel.getByText("Pré-voo reaberto.", { exact: false }).waitFor(); await esperarSituacao("Banco de dados", "Pendente");
  await testarBanco();

  const impresso = new Promise(resolve => { aoImprimir = resolve; });
  await botao("Imprimir ticket de teste").click(); await impresso;
  const codigoTicket = Buffer.concat(pacotes).toString("latin1").match(/PV-[0-9A-F]{16}/)?.[0]; assert.ok(codigoTicket);
  await painel.getByLabel("Código impresso").fill(codigoTicket); await botao("Confirmar ticket").click();
  await esperarSituacao("Impressora térmica", "Registrado");

  // Sem internet no tablet não há como mandar o link copiado: o código na tela leva ao mesmo endereço.
  await painel.getByRole("combobox", { name: "Cancha", exact: true }).selectOption(cancha);
  const codigoTela = painel.getByRole("img", { name: "QR Code do teste do tablet" }); await codigoTela.waitFor(); await capturar("2-codigo-do-tablet");
  assert.equal(await codigoTela.locator("path").getAttribute("d"), desenhoQr(`${origemWeb}/jurado/${cancha}?rodeio=${rodeio}`));

  const testarTablet = async (opcoes, nome) => {
    const aparelho = await browser.newContext({ viewport: { width: 1024, height: 768 }, ...opcoes }); aparelho.setDefaultTimeout(30_000);
    try {
      const tela = await aparelho.newPage(); tela.on("pageerror", erro => errosPagina.push(erro.message));
      await tela.goto(`${origemWeb}/jurado/${cancha}?rodeio=${rodeio}`);
      await tela.getByLabel("PIN do jurado").fill("444444"); await botao("Conectar ao Hub", tela).click();
      const codigo = await tela.getByText(/^TC-[0-9A-F]{16}$/).textContent(); await capturar(nome, tela);
      const resultados = await tela.getByRole("region", { name: "Testes deste aparelho" }).getByRole("listitem").allTextContents();
      assert.deepEqual(await tela.evaluate(async () => (await indexedDB.databases()).map(item => item.name).filter(item => item?.startsWith("gestaocampeira-prevoo"))), []);
      await painel.getByLabel("Código do tablet").fill(codigo); await botao("Confirmar conexão").click();
      await painel.getByText("Tablet do jurado", { exact: false }).and(painel.getByRole("status")).waitFor();
      return resultados;
    } finally { await aparelho.close(); }
  };
  // Aparelho que conecta mas não instala o Service Worker: vale como tablet conectado, não como uso offline.
  assert.deepEqual(await testarTablet({ serviceWorkers: "block" }, "2-tablet-sem-offline"), ["Conexão segura: funcionando", "Service Worker: não funcionou", "Armazenamento do aparelho: funcionando"]);
  await painel.getByText("sem HTTPS ou sem funcionamento offline", { exact: false }).waitFor();
  await esperarSituacao("Tablet do jurado", "Registrado"); await esperarSituacao("HTTPS e funcionamento offline", "Pendente");
  assert.deepEqual(await testarTablet({}, "3-tablet-completo"), ["Conexão segura: funcionando", "Service Worker: funcionando", "Armazenamento do aparelho: funcionando"]);
  await painel.getByText("Tablet do jurado conferido, com HTTPS e funcionamento offline.").waitFor(); await esperarSituacao("HTTPS e funcionamento offline", "Registrado");
  assert.equal(await botao("Liberar rodeio para operação").isDisabled(), true);

  await botao("Gerar arquivos de contingência").click();
  const baixar = async (nome, formato) => { const [download] = await Promise.all([painel.waitForEvent("download"), botao(nome).click()]); const caminho = join(capturas ?? pasta, `teste-contingencia.${formato}`); await download.saveAs(caminho); return readFile(caminho); };
  const pdf = await baixar("Baixar PDF de teste", "pdf"), csv = (await baixar("Baixar CSV de teste", "csv")).toString("utf8");
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  const codigoArquivo = csv.match(/CG-[0-9A-F]{16}/)?.[0]; assert.ok(codigoArquivo); assert.equal(csv.match(/"Positiva"/gu)?.length, 3);
  await painel.getByLabel("Código do arquivo").fill("CG-0000000000000000"); await botao("Confirmar arquivos").click();
  await painel.getByText("O código não corresponde aos arquivos gerados pelo Hub.").waitFor(); await capturar("4-contingencia");
  await painel.getByLabel("Código do arquivo").fill(codigoArquivo); await botao("Confirmar arquivos").click();
  await esperarSituacao("Contingência PDF e CSV", "Registrado");

  // Seis itens prontos ainda pedem a decisão de uma pessoa. A resposta da liberação se perde e a repetição recupera o mesmo recibo.
  assert.equal(await botao("Liberar rodeio para operação").isDisabled(), true); assert.equal(checklist().aprovado, 0);
  const liberacoes = [];
  await contexto.route(`${origemApi}/api/v1/rodeios/${rodeio}/preflight`, async rota => {
    if (rota.request().method() !== "POST") return rota.continue();
    liberacoes.push(rota.request().postDataJSON());
    if (liberacoes.length === 1) { await rota.fetch(); await rota.abort("failed"); } else await rota.continue();
  });
  await liberacao.getByRole("checkbox").check(); await capturar("5-pronto-para-liberar");
  await botao("Liberar rodeio para operação").click(); await liberacao.getByRole("alert").waitFor();
  await botao("Liberar rodeio para operação").click(); await liberacao.getByRole("heading", { name: "Rodeio liberado para operação" }).waitFor();
  assert.equal(liberacoes.length, 2); assert.deepEqual(liberacoes[0], liberacoes[1]); assert.equal(checklist().aprovado, 1);
  assert.equal(consultar("select status from rodeios where id = ?", rodeio)[0].status, "INSCRICOES_ABERTAS"); await capturar("6-liberado");

  assert.equal(await botao("Iniciar operação").isDisabled(), true);
  await liberacao.getByRole("checkbox").check(); await botao("Iniciar operação").click();
  await liberacao.getByRole("heading", { name: "Rodeio em andamento" }).waitFor(); assert.equal(await liberacao.getByRole("link", { name: "Ver o comando e se ele já assumiu" }).getAttribute("href"), `/painel/cadastro?rodeio=${rodeio}&area=computador`); await capturar("7-em-andamento");
  assert.equal(await botao("Reabrir pré-voo").count(), 0);
  assert.equal(consultar("select status from rodeios where id = ?", rodeio)[0].status, "EM_ANDAMENTO");
  const acoes = consultar("select acao, count(*) as total from audit_logs where rodeio_id = ? group by acao", rodeio);
  assert.deepEqual(Object.fromEntries(acoes.map(({ acao, total }) => [acao, total])), { CONFIRMAR_CONEXAO_JURADO_PREFLIGHT: 2, CONFIRMAR_CONTINGENCIA_PREFLIGHT: 1, CONFIRMAR_IMPRESSORA_PREFLIGHT: 1, INICIAR_OPERACAO: 1, LIBERAR_PREFLIGHT: 1, REABRIR_PREFLIGHT: 1 });
  const guardado = await painel.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]));
  assert.ok(!guardado.includes("eyJ"), "A sessão não pode ficar gravada no navegador."); assert.ok(!guardado.includes(credencial));
  assert.deepEqual(errosPagina, []);
  console.log("Pré-voo E2E: seis itens pelas telas, com HTTPS, Service Worker, ticket por TCP, PDF e CSV baixados, reabertura, liberação com resposta perdida e início da operação verificados.");
} catch (erro) {
  for (const [nome, servico] of Object.entries({ Nuvem: nuvem, Hub: hub, Web: web })) if (servico) console.error(`${nome} de teste:`, servico.saida());
  throw erro;
} finally {
  await browser?.close(); for (const proxy of proxies) { proxy.closeAllConnections(); proxy.close(); }
  impressora.close(); await Promise.all([encerrar(nuvem), encerrar(hub), encerrar(web)]); await rm(pasta, { recursive: true, force: true });
}
