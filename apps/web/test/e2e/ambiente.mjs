import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { v7 } from "uuid";
import { aguardar, encerrar, exec, iniciar, portaLivre, raiz } from "./servicos.mjs";

// Nuvem, Hub e web de verdade, cada um no seu processo e com o seu banco temporário de demonstração.
export const TENANT = "018f7f11-0000-7000-8000-000000000001", RODEIO = "018f7f11-0000-7000-8000-000000000002", SLUG = "38-rodeio-santo-angelo";
export const C1 = "018f7f11-0000-7000-8000-000000000004", VP = "018f7f11-0000-7000-8000-000000000005";
export const DUPLA = "018f7f11-0000-7000-8000-000000000014", DUELO = "018f7f11-0000-7000-8000-000000000015", VACA = "018f7f11-0000-7000-8000-000000000017", INDIVIDUAL = "018f7f11-0000-7000-8000-000000000018";
export const PINS = { PATRAO: "111111", DIRETOR: "222222", JUIZ_CHEFE: "333333", JUIZ: "444444", JUIZ_VP: "444445", NARRADOR: "555555", SECRETARIA: "666666" };
const segredo = "chave-exclusiva-do-teste-e2e-sem-dados-reais", credencial = "credencial-exclusiva-do-teste-e2e-sem-dados-reais", segredoPagamento = "segredo-do-sandbox-exclusivo-do-teste-e2e";
export const PRIVADOS = ["cpf", "telefone_whatsapp", "data_nascimento", "email", "responsavel_legal_cpf"];

/**
 * `preparar` recebe o banco da nuvem antes de qualquer serviço subir. `nuvem` são variáveis a mais para ela, e pode ser uma função que recebe os endereços sorteados.
 * `telas` troca variáveis da compilação: sem o endereço do Hub, sai a cópia que fica na internet, e `null` não liga tela nenhuma. O Hub só liga quando o teste pede.
 */
export async function montarAmbiente(nome, { preparar, nuvem = {}, telas = {} } = {}) {
  const pasta = await mkdtemp(join(tmpdir(), `gestaocampeira-${nome}-e2e-`)), servicos = {}, errosPagina = [];
  const capturas = process.env.CAPTURAS;
  let browser;
  const fechar = async () => { await browser?.close(); await Promise.all(Object.values(servicos).map(encerrar)); await rm(pasta, { recursive: true, force: true }); };
  try {
    const arquivos = { nuvem: join(pasta, "nuvem.db"), hub: join(pasta, "hub.db") }, url = qual => pathToFileURL(arquivos[qual]).href;
    const portas = new Set(); while (portas.size < 3) portas.add(await portaLivre());
    const [portaNuvem, portaHub, portaWeb] = portas, origemNuvem = `http://localhost:${portaNuvem}`, origemHub = `http://localhost:${portaHub}`, origemWeb = `http://localhost:${portaWeb}`;
    const comBanco = (tarefa, qual) => exec("pnpm", ["--filter", "@gestao-campeira/db", tarefa], { cwd: raiz, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url(qual) }, timeout: 120_000 });
    await comBanco("db:migrate", "nuvem"); await comBanco("db:seed", "nuvem"); await comBanco("db:migrate", "hub");
    const alterar = (qual, mudar) => { const db = new DatabaseSync(arquivos[qual]); try { return mudar(db); } finally { db.close(); } };
    // Quem acabou de ser desligado ainda pode estar fechando o banco: a leitura espera a vez.
    const consultar = (qual, sql, ...valores) => { const leitura = new DatabaseSync(arquivos[qual], { readOnly: true, timeout: 5000 }); try { return leitura.prepare(sql).all(...valores).map(linha => ({ ...linha })); } finally { leitura.close(); } };
    if (preparar) alterar("nuvem", preparar);
    if (telas) await exec("pnpm", ["--filter", "@gestao-campeira/web", "build"], { cwd: raiz, env: { ...process.env, NEXT_PUBLIC_HUB_API_URL: origemHub, NEXT_PUBLIC_CLOUD_API_URL: origemNuvem, ...telas }, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
    const comum = { WEB_ORIGIN: origemWeb, JWT_SECRET: segredo }, daNuvem = typeof nuvem === "function" ? await nuvem({ origemNuvem, pasta }) : nuvem;
    const subirNuvem = async () => {
      servicos.nuvem = iniciar(["--filter", "@gestao-campeira/api", "start"], { ...comum, NODE_ENV: "test", DATABASE_URL: url("nuvem"), PORT: String(portaNuvem), HUB_SYNC_CREDENTIALS: JSON.stringify([{ tenantId: TENANT, token: credencial }]),
        PAYMENT_PROVIDER: "SANDBOX", SANDBOX_WEBHOOK_SECRET: segredoPagamento, GATEWAY_PIX_FEE_CENTAVOS: "199", GATEWAY_PIX_FEE_BPS: "0", GATEWAY_CARD_FEE_CENTAVOS: "49", GATEWAY_CARD_FEE_BPS: "299", ...daNuvem });
      await aguardar(`${origemNuvem}/`, servicos.nuvem.processo);
    };
    let device = v7(), senha = credencial;
    const subirHub = async () => {
      servicos.hub = iniciar(["--filter", "@gestao-campeira/hub-lan", "start"], { ...comum, HUB_DATABASE_URL: url("hub"), HUB_PORT: String(portaHub), CLOUD_API_URL: `http://127.0.0.1:${portaNuvem}`, HUB_SYNC_TOKEN: senha, HUB_DEVICE_ID: device, SYNC_PUSH_INTERVAL_MS: "600", PUBLIC_PORTAL_URL: origemWeb, PRINTER_MODE: "PREVIEW_ONLY" });
      await aguardar(`${origemHub}/`, servicos.hub.processo);
    };
    /** Outro computador no lugar do que se perdeu: identificação própria e banco vazio, na mesma rede. Daqui em diante, "hub" é o banco dele. O instalado com código traz a própria senha. */
    const ligarOutroHub = async (identificacao, propria = credencial) => { arquivos.hub = join(pasta, `hub-${identificacao}.db`); [device, senha] = [identificacao, propria]; await comBanco("db:migrate", "hub"); await subirHub(); };
    /** Os mesmos comandos que o painel manda rodar no computador do parque: `carregar` no início, `recuperar` depois de uma troca. */
    const rodarNoHub = async acao => (await exec("pnpm", ["--filter", "@gestao-campeira/hub-lan", acao, RODEIO], { cwd: raiz, env: { ...process.env, HUB_PORT: String(portaHub), HUB_SYNC_TOKEN: senha }, timeout: 60_000 })).stdout;
    /** O comando que abre a primeira conta da administração, no servidor da nuvem. Devolve o endereço para criar a senha. */
    const liberarAdministracao = async (nomePessoa, email) => {
      const { stdout } = await exec("pnpm", ["--filter", "@gestao-campeira/api", "acesso-plataforma", nomePessoa, email], { cwd: raiz, env: { ...process.env, ...comum, NODE_ENV: "test", DATABASE_URL: url("nuvem") }, timeout: 60_000 });
      const achado = /^https?:\/\/\S+\/acesso#\S+$/m.exec(stdout); assert.ok(achado, `o comando não mostrou o endereço: ${stdout}`); return achado[0];
    };
    const derrubar = async qual => { const servico = servicos[qual]; delete servicos[qual]; await encerrar(servico); };
    if (telas) servicos.web = iniciar(["--filter", "@gestao-campeira/web", "exec", "next", "start", "--port", String(portaWeb)], {});
    await Promise.all([subirNuvem(), telas ? aguardar(`${origemWeb}/`, servicos.web.processo) : undefined]);

    async function chamar(origem, caminho, { token, dados } = {}) {
      const resposta = await fetch(`${origem}/api/v1${caminho}`, { method: dados ? "POST" : "GET", headers: { ...(dados ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(dados ? { body: JSON.stringify(dados) } : {}) });
      const corpo = await resposta.json();
      assert.ok(resposta.ok, `${caminho} recusado: ${resposta.status} ${JSON.stringify(corpo)}`);
      return corpo;
    }
    const naNuvem = (caminho, opcoes) => chamar(origemNuvem, caminho, opcoes), noHub = (caminho, opcoes) => chamar(origemHub, caminho, opcoes);
    const entrarNoHub = async pin => (await noHub("/auth/login-pin", { dados: { rodeio_id: RODEIO, pin } })).token;
    /** A direção inicia a operação na nuvem. Daqui até o computador do parque carregar o rodeio, ninguém escreve. O serviço aceita poucas entradas por minuto: quem já tem acesso pode passar o seu. */
    async function iniciarOperacao(acesso) {
      const token = acesso ?? (await naNuvem("/auth/login", { dados: { email: "patrao@sentinela.com.br", senha: "campeira123" } })).token;
      await naNuvem(`/rodeios/${RODEIO}/iniciar-operacao`, { token, dados: { client_mutation_id: v7() } });
    }
    /** O início inteiro: operação iniciada, Hub ligado e rodeio carregado nele. */
    async function iniciarRodeio(acesso) { await iniciarOperacao(acesso); await subirHub(); await rodarNoHub("carregar"); }
    /** Aviso assinado do provedor de demonstração: é por ele, e não pela tela, que um pagamento entra. */
    async function avisarPagamento(inscricaoId, sentido = "PAGO") {
      const [transacao] = consultar("nuvem", "select id, valor_bruto_centavos as valor from transacoes_financeiras where inscricao_id = ? and tipo = 'INSCRICAO'", inscricaoId);
      const corpo = JSON.stringify({ id: `evt_${v7()}`, sentido, gateway_payment_id: `sbx_${transacao.id}`, valor_centavos: transacao.valor, liquido_centavos: transacao.valor - 199 });
      const resposta = await fetch(`${origemNuvem}/api/v1/financeiro/webhooks/sandbox`, { method: "POST", headers: { "content-type": "application/json", "x-sandbox-assinatura": createHmac("sha256", segredoPagamento).update(corpo).digest("hex") }, body: corpo });
      assert.equal(resposta.status, 200, await resposta.text());
    }

    browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });
    /** Últimas respostas dos serviços em cada página, para uma falha que só acontece no GitHub contar o que a tela recebeu. */
    const diarios = new Map(), anotar = (pagina, texto) => { const linhas = diarios.get(pagina) ?? []; diarios.set(pagina, linhas); linhas.push(`${new Date().toISOString().slice(11, 23)} ${texto}`); if (linhas.length > 25) linhas.shift(); };
    const observar = pagina => {
      pagina.on("pageerror", erro => errosPagina.push(erro.message));
      const daApi = endereco => { const { pathname } = new URL(endereco); return pathname.startsWith("/api/") ? pathname : null; };
      pagina.on("response", resposta => { const caminho = daApi(resposta.url()); if (caminho) anotar(pagina, `${resposta.status()} ${resposta.request().method()} ${caminho}`); });
      pagina.on("requestfailed", pedido => { const caminho = daApi(pedido.url()); if (caminho) anotar(pagina, `sem resposta (${pedido.failure()?.errorText}) ${pedido.method()} ${caminho}`); });
    };
    async function novoAparelho(opcoes = {}) {
      const contexto = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "pt-BR", timezoneId: "America/Sao_Paulo", ...opcoes }); contexto.setDefaultTimeout(15_000);
      contexto.on("page", observar);
      return contexto;
    }
    const capturar = async (pagina, nomeCaptura, opcoes = {}) => { if (capturas) { await mkdir(capturas, { recursive: true }); await pagina.evaluate(() => window.scrollTo(0, 0)); await pagina.screenshot({ path: join(capturas, `${nomeCaptura}.png`), fullPage: true, ...opcoes }); } };
    /** Nada pode sair da largura da tela: no celular, isso esconde botão e preço. */
    const semRolagemLateral = async (pagina, onde) => assert.deepEqual(await pagina.evaluate(() => { const largura = document.documentElement.clientWidth; return document.documentElement.scrollWidth <= largura ? [] : [...document.querySelectorAll("body *")].filter(item => item.getBoundingClientRect().right > largura + 1).slice(0, 5).map(item => `${item.tagName}.${item.className}`); }), [], `rolagem lateral: ${onde}`);
    const esperar = async (condicao, descricao, limiteMs = 20_000) => { const fim = Date.now() + limiteMs; for (;;) { const valor = await condicao(); if (valor) return valor; if (Date.now() > fim) throw new Error(`Não aconteceu a tempo: ${descricao}`); await new Promise(resolve => setTimeout(resolve, 150)); } };
    const falhou = async () => {
      for (const [qual, servico] of Object.entries(servicos)) console.error(`--- ${qual} ---\n${servico.saida()}`);
      for (const [pagina, linhas] of diarios) {
        const tela = pagina.isClosed() ? "página fechada" : await pagina.evaluate(() => `${location.pathname} (${document.visibilityState})\n${[...document.querySelectorAll("h1, h2, [role=alert], [role=status], dialog[open]")].map(item => item.textContent.trim()).filter(Boolean).join(" | ").slice(0, 600)}`).catch(erro => `sem resposta da página: ${erro.message}`);
        console.error(`--- página ${tela} ---\n${linhas.join("\n")}`);
      }
      if (capturas) { await mkdir(capturas, { recursive: true }); for (const [i, contexto] of browser.contexts().entries()) for (const [j, pagina] of contexto.pages().entries()) await pagina.screenshot({ path: join(capturas, `falha-${i}-${j}.png`), fullPage: true }).catch(() => undefined); }
    };
    return { pasta, origemNuvem, origemHub, origemWeb, segredo, alterar, consultar, naNuvem, noHub, entrarNoHub, iniciarOperacao, iniciarRodeio, avisarPagamento, subirNuvem, subirHub, ligarOutroHub, rodarNoHub, liberarAdministracao, derrubar, novoAparelho, capturar, semRolagemLateral, esperar, errosPagina, falhou, fechar };
  } catch (erro) { await fechar(); throw erro; }
}
