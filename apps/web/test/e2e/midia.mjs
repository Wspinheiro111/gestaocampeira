import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { v7 } from "uuid";
import { aguardar, encerrar, exec, iniciar, portaLivre, raiz } from "./servicos.mjs";

// Telão e faixa da transmissão com Hub real, em banco temporário de demonstração. CAPTURAS=pasta grava as telas para conferência visual.
const rodeio = "018f7f11-0000-7000-8000-000000000002", cancha = "018f7f11-0000-7000-8000-000000000004", modalidade = "018f7f11-0000-7000-8000-000000000014";
const TAMANHOS = [[1920, 1080], [1280, 720], [1024, 768], [1080, 1920]], PRIVADOS = ["cpf", "telefone_whatsapp", "data_nascimento", "email", "responsavel_legal_cpf"];
const capturas = process.env.CAPTURAS;

const pasta = await mkdtemp(join(tmpdir(), "gestaocampeira-midia-e2e-"));
let hub, web, browser;
try {
  const arquivo = join(pasta, "hub.db"), databaseUrl = pathToFileURL(arquivo).href;
  const portaHub = await portaLivre(); let portaWeb = await portaLivre();
  while (portaWeb === portaHub) portaWeb = await portaLivre();
  const origemHub = `http://localhost:${portaHub}`, origemWeb = `http://localhost:${portaWeb}`;
  for (const tarefa of ["db:migrate", "db:seed"]) await exec("pnpm", ["--filter", "@gestao-campeira/db", tarefa], { cwd: raiz, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl }, timeout: 120_000 });
  const db = new DatabaseSync(arquivo);
  let segredos, protegido;
  try {
    const candidatas = db.prepare("select id from inscricoes where modalidade_id = ? order by id limit 12").all(modalidade);
    for (const item of candidatas) db.prepare("update inscricoes set status_pagamento = 'PAGO' where id = ?").run(item.id);
    const regras = JSON.parse(db.prepare("select config_regras_json from modalidades where id = ?").get(modalidade).config_regras_json);
    regras.armadas_por_volta = 4; regras.armadas_por_integrante = [2, 2]; regras.voltas_classificatorias = 1; regras.forcas = [{ nome: "A", min_armadas: 3, max_armadas: 4 }, { nome: "B", min_armadas: 0, max_armadas: 2 }];
    db.prepare("update modalidades set intervalo_minimo_descanso = 0, config_regras_json = ? where id = ?").run(JSON.stringify(regras), modalidade);
    db.prepare("update rodeios set status = 'EM_ANDAMENTO' where id = ?").run(rodeio);
    // Um integrante com nome protegido em cada equipe: o nome completo não pode chegar ao navegador.
    protegido = db.prepare("select c.id, c.nome from competidores c join inscricao_membros m on m.competidor_id = c.id join inscricoes i on i.id = m.inscricao_id where i.modalidade_id = ? and i.status_pagamento = 'PAGO' and m.ordem_na_equipe = 2").all(modalidade);
    for (const [indice, pessoa] of protegido.entries()) { pessoa.nome = `Protegido Sobrenome${indice} Completo`; db.prepare("update competidores set nome = ?, apelido_cancha = null, mascarar_nome_publico = 1 where id = ?").run(pessoa.nome, pessoa.id); }
    segredos = db.prepare("select cpf, telefone_whatsapp as telefone, data_nascimento as nascimento from competidores").all().flatMap(item => [item.cpf, item.telefone, item.nascimento]).filter(Boolean);
    assert.ok(segredos.length > 0 && protegido.length > 0);
  } finally { db.close(); }
  const consultar = (sql, ...valores) => { const leitura = new DatabaseSync(arquivo, { readOnly: true, timeout: 5000 }); try { return leitura.prepare(sql).all(...valores).map(linha => ({ ...linha })); } finally { leitura.close(); } };
  await exec("pnpm", ["--filter", "@gestao-campeira/web", "build"], { cwd: raiz, env: { ...process.env, NEXT_PUBLIC_HUB_API_URL: origemHub }, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
  const subirHub = () => iniciar(["--filter", "@gestao-campeira/hub-lan", "start"], { HUB_DATABASE_URL: databaseUrl, HUB_PORT: String(portaHub), WEB_ORIGIN: origemWeb, JWT_SECRET: "chave-exclusiva-do-teste-e2e-sem-dados-reais" });
  hub = subirHub();
  web = iniciar(["--filter", "@gestao-campeira/web", "exec", "next", "start", "--port", String(portaWeb)], {});
  await Promise.all([aguardar(`${origemHub}/`, hub.processo), aguardar(`${origemWeb}/`, web.processo)]);

  const post = async (caminho, dados, token) => {
    const resposta = await fetch(`${origemHub}/api/v1${caminho}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(dados) });
    const corpo = await resposta.json();
    assert.ok(resposta.ok, `${caminho} recusado: ${resposta.status} ${JSON.stringify(corpo)}`);
    return corpo;
  };
  const buscar = async (caminho, token) => (await fetch(`${origemHub}/api/v1${caminho}`, { headers: { authorization: `Bearer ${token}` } })).json();
  const diretor = await post("/auth/login-pin", { rodeio_id: rodeio, pin: "222222" }), juiz = await post("/auth/login-pin", { rodeio_id: rodeio, pin: "444444" });

  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });
  const contexto = await browser.newContext({ viewport: { width: 1920, height: 1080 } }); contexto.setDefaultTimeout(10_000);
  const errosPagina = [], recebido = [], quadros = [];
  async function abrir(caminho) {
    const pagina = await contexto.newPage();
    pagina.on("pageerror", erro => errosPagina.push(erro.message));
    pagina.on("response", resposta => { if (resposta.url().startsWith(origemHub) && resposta.status() === 200) recebido.push(resposta.text().catch(() => "")); });
    pagina.on("websocket", ligacao => ligacao.on("framereceived", ({ payload }) => quadros.push(String(payload))));
    await pagina.goto(`${origemWeb}${caminho}`);
    return pagina;
  }
  const capturar = async (pagina, nome, opcoes = {}) => { if (capturas) { await mkdir(capturas, { recursive: true }); await pagina.screenshot({ path: join(capturas, `${nome}.png`), ...opcoes }); } };
  async function semRolagem(pagina, nome) {
    for (const [width, height] of TAMANHOS) {
      await pagina.setViewportSize({ width, height });
      const sobra = await pagina.evaluate(() => [document.scrollingElement, ...document.querySelectorAll(".telao-brete, .telao-classificacao, .telao-rodape")].filter(item => item.scrollHeight > item.clientHeight + 1 || item.scrollWidth > item.clientWidth + 1).map(item => `${item.className || item.tagName}: ${item.scrollWidth}x${item.scrollHeight} em ${item.clientWidth}x${item.clientHeight}`));
      // Bloco sobre bloco não aumenta a página: precisa ser medido à parte.
      sobra.push(...await pagina.evaluate(() => [...document.querySelectorAll(".telao-brete, .telao-integrantes, .telao-proximas, .telao-classificacao")].flatMap(bloco => {
        const caixas = [...bloco.children].filter(item => !item.matches(".telao-destaque")).map(item => item.getBoundingClientRect()), limite = bloco.getBoundingClientRect();
        return caixas.some((caixa, i) => caixa.top < limite.top - 1 || caixa.bottom > limite.bottom + 1 || (caixas[i + 1] && caixa.bottom > caixas[i + 1].top + 1)) ? [`${bloco.className} com itens sobrepostos`] : [];
      })));
      await capturar(pagina, `${nome}-${width}x${height}`);
      assert.deepEqual(sobra, [], `${nome} em ${width}x${height}`);
    }
    await pagina.setViewportSize({ width: 1920, height: 1080 });
  }

  const telao = await abrir(`/telao/${rodeio}/${cancha}`), overlay = await abrir(`/overlay/${rodeio}/${cancha}`), verde = await abrir(`/overlay/${rodeio}/${cancha}?chroma=green`);
  await telao.getByRole("heading", { name: "As provas desta cancha ainda não começaram" }).waitFor(); await semRolagem(telao, "telao-abertura");
  await overlay.getByRole("complementary", { name: "Patrocínio" }).getByRole("img").waitFor();
  assert.equal(await overlay.getByRole("region", { name: "Na brete" }).count(), 0);
  // O OBS recebe o fundo transparente; com recorte por cor, verde puro.
  const cor = (pagina, seletor) => pagina.evaluate(alvo => getComputedStyle(document.querySelector(alvo)).backgroundColor, seletor);
  assert.deepEqual([await cor(overlay, "html"), await cor(overlay, "body"), await cor(overlay, "main")], Array(3).fill("rgba(0, 0, 0, 0)"));
  assert.equal(await cor(verde, "main"), "rgb(0, 255, 0)");
  const errado = await abrir(`/telao/${rodeio}/errada`); await errado.getByRole("heading", { name: "Endereço incompleto" }).waitFor(); await errado.close();

  await post(`/modalidades/${modalidade}/voltas/gerar-ordem`, { client_mutation_id: v7(), cancha_id: cancha, device_id: "direcao-e2e" }, diretor.token);
  const ordem = () => consultar("select o.inscricao_id, o.status, o.volta_id, o.competidor_atual_id, i.codigo_formacao as codigo from ordem_chamada o join inscricoes i on i.id = o.inscricao_id where i.modalidade_id = ? order by o.posicao", modalidade);
  const primeira = ordem()[0], total = ordem().length;
  await telao.getByRole("region", { name: "Próximas equipes" }).getByText(primeira.codigo, { exact: true }).waitFor();
  await post(`/canchas/${cancha}/chamar-proximo`, { client_mutation_id: v7(), esperada: { volta_id: primeira.volta_id, inscricao_id: primeira.inscricao_id }, device_id: "narrador-e2e" }, diretor.token);
  await telao.getByRole("region", { name: "Na brete" }).getByText(primeira.codigo, { exact: true }).waitFor();
  await overlay.getByRole("region", { name: "Na brete" }).getByText(primeira.codigo, { exact: true }).waitFor();
  await telao.getByText("Protegido S. C.").first().waitFor();

  const tentativas = new Map();
  const lancar = async resultado => {
    const atual = ordem().find(item => item.status === "NA_BRETE"), chave = `${atual.inscricao_id}:${atual.competidor_atual_id}`, numero = (tentativas.get(chave) ?? 0) + 1;
    const lancamento = await post(`/canchas/${cancha}/julgamentos`, { client_mutation_id: v7(), volta_id: atual.volta_id, inscricao_id: atual.inscricao_id, competidor_id: atual.competidor_atual_id, numero_tentativa: numero, resultado_binario: resultado, device_id: "tablet-e2e", occurred_at: new Date().toISOString() }, juiz.token);
    tentativas.set(chave, numero);
    return { id: lancamento.julgamento_id, desfazer: async () => { await post(`/canchas/${cancha}/julgamentos/${lancamento.julgamento_id}/desfazer`, { client_mutation_id: v7(), device_id: "tablet-e2e" }, juiz.token); tentativas.set(chave, numero - 1); } };
  };
  // Cenário 18: o erro desfeito dentro do intervalo nunca chega ao telão nem à transmissão.
  const vistos = await Promise.all([telao, overlay].map(pagina => pagina.evaluate(() => { window.vistos = []; new MutationObserver(() => { for (const item of document.querySelectorAll(".telao-destaque, .faixa-armada, .marca-negativa")) window.vistos.push(item.className); }).observe(document.body, { childList: true, subtree: true, attributes: true }); return true; })));
  assert.deepEqual(vistos, [true, true]);
  await (await lancar("NEGATIVA")).desfazer();
  await new Promise(resolve => setTimeout(resolve, 6500));
  for (const pagina of [telao, overlay]) assert.deepEqual(await pagina.evaluate(() => window.vistos), [], "um lançamento desfeito apareceu em tela pública");
  const antes = Date.now(); await lancar("POSITIVA");
  await Promise.all([telao, overlay].map(pagina => pagina.getByRole("status").getByText("POSITIVA", { exact: true }).waitFor()));
  const reflexo = Date.now() - antes;
  await Promise.all([capturar(telao, "telao-destaque"), capturar(overlay, "overlay-destaque", { omitBackground: true }), capturar(verde, "overlay-verde-destaque")]);
  // Só transformação: não redesenha a página a cada quadro e não mistura com o fundo do recorte.
  assert.deepEqual(await overlay.evaluate(() => [...new Set(document.getAnimations().flatMap(item => item.effect.getKeyframes().flatMap(quadro => Object.keys(quadro).filter(chave => !["offset", "computedOffset", "easing", "composite"].includes(chave)))))]), ["transform"]);
  await telao.locator(".telao-destaque").waitFor({ state: "detached" });
  for (const resultado of ["NEGATIVA", "POSITIVA"]) await lancar(resultado);
  await telao.getByRole("region", { name: "Na brete" }).getByRole("img", { name: "negativa" }).waitFor();
  await telao.locator(".telao-destaque").waitFor({ state: "detached" });
  await telao.getByText("Parcial. O resultado só vale depois da homologação da Comissão Julgadora.").waitFor();
  await semRolagem(telao, "telao-brete"); await capturar(overlay, "overlay-brete", { omitBackground: true }); await capturar(verde, "overlay-verde");

  // Queda do Hub: a transmissão tira os números do ar e o telão diz que podem ter mudado. F5 sem Hub não traz número antigo.
  await encerrar(hub); hub = undefined;
  await telao.getByRole("alert").getByText("Sem conexão com o Hub", { exact: false }).waitFor({ timeout: 25_000 });
  await overlay.getByRole("region", { name: "Na brete" }).waitFor({ state: "detached", timeout: 25_000 });
  await capturar(telao, "telao-sem-hub");
  await overlay.reload(); await telao.reload(); await telao.getByRole("heading", { name: "Sem conexão com o Hub" }).waitFor();
  assert.equal(await overlay.getByRole("region", { name: "Na brete" }).count(), 0);
  hub = subirHub(); await aguardar(`${origemHub}/`, hub.processo);
  await Promise.all([telao, overlay].map(pagina => pagina.getByRole("region", { name: "Na brete" }).getByText(primeira.codigo, { exact: true }).waitFor({ timeout: 20_000 })));

  // Fecha a volta: cada equipe laça tudo, com aproveitamentos diferentes.
  let lancadas = 3;
  for (let equipe = 0; equipe < total; equipe++) {
    const atual = ordem().find(item => item.status === "NA_BRETE") ?? ordem().find(item => item.status === "AGUARDANDO");
    if (!atual) break;
    if (atual.status === "AGUARDANDO") await post(`/canchas/${cancha}/chamar-proximo`, { client_mutation_id: v7(), esperada: { volta_id: atual.volta_id, inscricao_id: atual.inscricao_id }, device_id: "narrador-e2e" }, diretor.token);
    while (ordem().find(item => item.inscricao_id === atual.inscricao_id).status === "NA_BRETE") { await lancar((lancadas + equipe) % 4 === 0 || equipe % 5 === 4 ? "NEGATIVA" : "POSITIVA"); lancadas++; }
  }
  await telao.getByRole("heading", { name: "Volta encerrada na cancha" }).waitFor({ timeout: 15_000 });
  await overlay.getByText("Volta encerrada na cancha. Aguardando homologação").waitFor();
  await telao.getByText("Parte ", { exact: false }).waitFor(); await telao.locator(".telao-destaque").waitFor({ state: "detached" }); await semRolagem(telao, "telao-encerrada");

  const volta = primeira.volta_id, previa = await buscar(`/canchas/${cancha}/voltas/${volta}/previa-homologacao`, diretor.token);
  await post(`/canchas/${cancha}/voltas/${volta}/homologar`, { client_mutation_id: v7(), device_id: "direcao-e2e", pin: "222222", motivo: "Conferida no teste", versao_previa: previa.versao }, diretor.token);
  await telao.getByRole("heading", { name: "Resultado homologado" }).waitFor(); await telao.getByRole("columnheader", { name: "Situação" }).waitFor();
  await overlay.getByText("Resultado homologado pela Comissão Julgadora").waitFor();
  await semRolagem(telao, "telao-homologada"); await capturar(overlay, "overlay-homologada", { omitBackground: true });

  // Cenário 12: nada do que chegou aos navegadores traz dado pessoal nem o nome completo de quem pediu proteção.
  const textos = [...await Promise.all(recebido), ...quadros];
  assert.ok(textos.length > 10);
  for (const texto of textos) {
    for (const campo of PRIVADOS) assert.ok(!texto.includes(`"${campo}"`), `campo ${campo} em tela pública`);
    assert.ok(!segredos.some(valor => texto.includes(valor)), "dado pessoal em tela pública");
    assert.ok(!protegido.some(({ nome }) => texto.includes(nome)), "nome protegido em tela pública");
  }
  assert.deepEqual(errosPagina, []);
  console.log(`Telão e transmissão: do lançamento à tela em ${reflexo} ms, com o intervalo de conferência; desfazer não apareceu; queda e volta do Hub conferidas; ${textos.length} mensagens sem dado pessoal.`);
} catch (erro) {
  if (hub) console.error(hub.saida()); if (web) console.error(web.saida());
  if (browser && capturas) for (const contexto of browser.contexts()) for (const [indice, pagina] of contexto.pages().entries()) await pagina.screenshot({ path: join(capturas, `falha-${indice}.png`) }).catch(() => undefined);
  throw erro;
} finally {
  await browser?.close(); await Promise.all([encerrar(web), encerrar(hub)]); await rm(pasta, { recursive: true, force: true });
}
