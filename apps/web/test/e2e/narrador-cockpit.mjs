import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { v7 } from "uuid";
import { aguardar, encerrar, exec, iniciar, portaLivre, raiz } from "./servicos.mjs";

// Executa somente com dados e PINs de demonstração em banco temporário. CAPTURAS=pasta grava as telas para conferência visual.
const rodeio = "018f7f11-0000-7000-8000-000000000002", cancha = "018f7f11-0000-7000-8000-000000000004", modalidade = "018f7f11-0000-7000-8000-000000000014";
const TAMANHOS = [[1024, 768], [768, 1024], [1280, 800], [1366, 768]];
const capturas = process.env.CAPTURAS, ENDERECO_ESTADO = /\/estado-narrador(\?|$)/;

const pasta = await mkdtemp(join(tmpdir(), "gestaocampeira-narrador-e2e-"));
let hub, web, browser;
try {
  const arquivo = join(pasta, "hub.db"), databaseUrl = pathToFileURL(arquivo).href;
  const portaHub = await portaLivre(); let portaWeb = await portaLivre();
  while (portaWeb === portaHub) portaWeb = await portaLivre();
  const origemHub = `http://localhost:${portaHub}`, origemWeb = `http://localhost:${portaWeb}`;
  for (const tarefa of ["db:migrate", "db:seed"]) await exec("pnpm", ["--filter", "@gestao-campeira/db", tarefa], { cwd: raiz, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl }, timeout: 120_000 });
  const db = new DatabaseSync(arquivo);
  let cpfs;
  try {
    const candidatas = db.prepare("select id from inscricoes where modalidade_id = ? order by id limit 9").all(modalidade);
    assert.equal(candidatas.length, 9);
    for (const item of candidatas) db.prepare("update inscricoes set status_pagamento = 'PAGO' where id = ?").run(item.id);
    const regras = JSON.parse(db.prepare("select config_regras_json from modalidades where id = ?").get(modalidade).config_regras_json);
    regras.armadas_por_volta = 2; regras.armadas_por_integrante = [1, 1];
    db.prepare("update modalidades set intervalo_minimo_descanso = 0, config_regras_json = ? where id = ?").run(JSON.stringify(regras), modalidade);
    db.prepare("update rodeios set status = 'EM_ANDAMENTO' where id = ?").run(rodeio);
    cpfs = db.prepare("select cpf from competidores where cpf is not null").all().map(item => item.cpf);
    assert.ok(cpfs.length > 0);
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
  const diretor = await post("/auth/login-pin", { rodeio_id: rodeio, pin: "222222" }), juiz = await post("/auth/login-pin", { rodeio_id: rodeio, pin: "444444" });

  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });
  const contexto = await browser.newContext({ viewport: { width: 1024, height: 768 }, acceptDownloads: true }); contexto.setDefaultTimeout(10_000);
  const pagina = await contexto.newPage(); const errosPagina = [], recebido = [];
  pagina.on("pageerror", erro => errosPagina.push(erro.message));
  pagina.on("response", resposta => { if (new URL(resposta.url()).pathname.endsWith("/estado-narrador") && resposta.ok()) recebido.push(resposta.text().catch(() => "")); });
  const botao = nome => pagina.getByRole("button", { name: nome, exact: true });
  const brete = pagina.getByRole("region", { name: "Na brete" }), fila = pagina.getByRole("region", { name: "Fila da mangueira" }), ultimo = pagina.getByRole("region", { name: "Último lançamento" });
  const ordem = () => consultar("select o.inscricao_id, o.status, o.posicao, o.volta_id, o.competidor_atual_id, i.codigo_formacao as codigo from ordem_chamada o join inscricoes i on i.id = o.inscricao_id order by o.posicao");
  const contar = (sql, ...valores) => consultar(sql, ...valores)[0].total;
  const armada = async () => {
    const atual = ordem().find(item => item.status === "NA_BRETE");
    return post(`/canchas/${cancha}/julgamentos`, { client_mutation_id: v7(), volta_id: atual.volta_id, inscricao_id: atual.inscricao_id, competidor_id: atual.competidor_atual_id, numero_tentativa: 1, resultado_binario: "POSITIVA", device_id: "tablet-e2e", occurred_at: new Date().toISOString() }, juiz.token);
  };
  async function capturar(nome) { if (capturas) { await mkdir(capturas, { recursive: true }); await pagina.screenshot({ path: join(capturas, `${nome}.png`) }); } }
  async function conferirSemRolagem(momento) {
    const original = pagina.viewportSize();
    for (const [largura, altura] of TAMANHOS) {
      await pagina.setViewportSize({ width: largura, height: altura });
      const sobras = await pagina.evaluate(() => [document.scrollingElement, ...document.querySelectorAll(".narrador-bloco, .narrador-avisos")].filter(item => item.scrollHeight > item.clientHeight + 1 || item.scrollWidth > item.clientWidth + 1).map(item => `${item.className || item.tagName}: ${item.scrollWidth}x${item.scrollHeight} em ${item.clientWidth}x${item.clientHeight}`));
      await capturar(`${momento}-${largura}x${altura}`);
      assert.deepEqual(sobras, [], `${momento} em ${largura}x${altura} exige rolagem`);
    }
    await pagina.setViewportSize(original);
  }
  async function entrar(pin) { await pagina.getByLabel("PIN do narrador").fill(pin); await botao("Abrir cockpit").click(); }

  await pagina.goto(`${origemWeb}/narrador/${cancha}?rodeio=${rodeio}`);
  await entrar("666666");
  await pagina.getByText("Este PIN não pertence ao narrador nem à direção campeira.").waitFor();
  await entrar("555555");
  await brete.getByText("Aguarde a direção gerar a ordem da próxima volta.").waitFor();
  await pagina.getByText("Ao vivo", { exact: false }).waitFor();

  // Sorteio e armadas feitos em outro aparelho aparecem sem recarregar.
  await post(`/modalidades/${modalidade}/voltas/gerar-ordem`, { client_mutation_id: v7(), cancha_id: cancha, device_id: "direcao-e2e" }, diretor.token);
  await brete.getByText("Brete livre. Chame a primeira da fila.").waitFor();
  const [a, b, c] = ordem().map(item => item.codigo);
  assert.equal(await fila.getByRole("listitem").count(), 5);
  await fila.getByText("Mais 4 depois destas.", { exact: false }).waitFor();
  assert.equal(await botao(`Chamar agora ${b}`).isDisabled(), true);
  await conferirSemRolagem("brete-livre");
  await botao(`Chamar agora ${a}`).dblclick();
  await brete.getByText(`${a} · Laçador 1 de 2`, { exact: false }).waitFor();
  assert.equal(contar("select count(*) as total from local_event_store where event_type = 'BRETE_PONTEIRO_ATUALIZADO'"), 1);
  assert.equal(await brete.locator(".narrador-apelido").evaluate(item => getComputedStyle(item).fontSize), "44px");
  await conferirSemRolagem("na-brete");

  const antes = Date.now(); const lancamento = await armada();
  await brete.getByText(`${a} · Laçador 2 de 2`, { exact: false }).waitFor();
  const reflexo = Date.now() - antes;
  await ultimo.getByText("POSITIVA", { exact: true }).waitFor(); await ultimo.getByText("O jurado ainda pode desfazer").waitFor();
  assert.equal(await botao("Equipe já laçou: o jurado conclui").isDisabled(), true);
  await post(`/canchas/${cancha}/julgamentos/${lancamento.julgamento_id}/desfazer`, { client_mutation_id: v7(), device_id: "tablet-e2e" }, juiz.token);
  await brete.getByText(`${a} · Laçador 1 de 2`, { exact: false }).waitFor();
  await ultimo.getByText("Desfeita pelo jurado: não anuncie").waitFor();
  await armada(); await brete.getByText(`${a} · Laçador 2 de 2`, { exact: false }).waitFor();
  await armada(); await brete.getByText(`${b} · Laçador 1 de 2`, { exact: false }).waitFor();

  // O Hub grava o pulo, mas a resposta se perde: a tela não supõe sucesso nem falha.
  const pulos = [];
  await contexto.route("**/pular", async rota => {
    pulos.push(rota.request().postDataJSON());
    if (pulos.length === 1) { await rota.fetch(); await rota.abort("failed"); } else await rota.continue();
  });
  await botao("PULAR EQUIPE DA BRETE").click();
  await pagina.getByRole("heading", { name: `Pular ${b}` }).waitFor(); await capturar("dialogo-pular");
  await botao("Voltar sem alterar").click(); assert.equal(pulos.length, 0);
  await botao("PULAR EQUIPE DA BRETE").click(); await botao("Não se apresentou na brete").click();
  await pagina.getByText(`Não sabemos se ${b} foi pulada.`, { exact: false }).waitFor(); await capturar("pedido-incerto");
  assert.equal(await botao("PULAR EQUIPE DA BRETE").isDisabled(), true);
  await botao("Confirmar novamente").click();
  await pagina.getByText(`Equipe ${b} pulada. Ela continua pendente na volta.`).waitFor();
  await brete.getByText(`${c} · Laçador 1 de 2`, { exact: false }).waitFor();
  assert.equal(pulos.length, 2); assert.deepEqual(pulos[0], pulos[1]); assert.equal(pulos[0].motivo, "Não se apresentou na brete");
  assert.equal(ordem().find(item => item.codigo === b).status, "PULADO");
  assert.equal(contar("select count(*) as total from local_event_store where event_type = 'INSCRICAO_PULADA_FILA'"), 1);
  assert.equal(contar("select count(*) as total from audit_logs where acao = 'PULAR_INSCRICAO'"), 1);
  assert.equal(contar("select count(*) as total from julgamentos where resultado_binario = 'WO'"), 0);
  await fila.getByText("1 pulada", { exact: true }).waitFor(); await conferirSemRolagem("com-pulada");

  // Outro aparelho muda a fila com o diálogo aberto: o motivo escolhido não vale para a equipe errada.
  const d = ordem()[3].codigo;
  await botao(`Pular ${d}`).click(); await pagina.getByRole("heading", { name: `Pular ${d}` }).waitFor();
  const alvo = ordem()[3];
  await post(`/canchas/${cancha}/pular`, { client_mutation_id: v7(), volta_id: alvo.volta_id, inscricao_id: alvo.inscricao_id, motivo: "Avisou à direção", device_id: "direcao-e2e" }, diretor.token);
  await pagina.getByText("A fila mudou enquanto você escolhia o motivo.", { exact: false }).waitFor();
  assert.equal(pulos.length, 2);
  await botao("RECHAMAR").click(); await pagina.getByRole("heading", { name: "Qual equipe se apresentou?" }).waitFor();
  await pagina.getByRole("button", { name: b, exact: false }).last().click(); await botao("Outro motivo…").click();
  await pagina.getByLabel("Descreva o motivo").fill("Cavalo trocado"); await botao("Rechamar com este motivo").click();
  await pagina.getByText(`Equipe ${b} voltou para a fila.`).waitFor();
  // A confirmação aparece antes do novo retrato da fila; a equipe precisa chegar ao primeiro lugar.
  await fila.getByRole("listitem").first().getByText(b, { exact: false }).waitFor();
  assert.equal(ordem().find(item => item.codigo === b).status, "AGUARDANDO");

  for (const [formato, assinatura] of [["PDF", "%PDF-"], ["CSV", ""]]) {
    const [arquivoBaixado] = await Promise.all([pagina.waitForEvent("download"), botao(`PÂNICO: ${formato}`).click()]);
    const conteudo = await readFile(await arquivoBaixado.path(), "utf8");
    assert.match(arquivoBaixado.suggestedFilename(), new RegExp(`^contingencia-[a-z0-9-]+z\\.${formato.toLowerCase()}$`));
    assert.ok(conteudo.startsWith(assinatura)); if (formato === "CSV") for (const codigo of [a, b, c]) assert.ok(conteudo.includes(codigo));
    for (const cpf of cpfs) assert.ok(!conteudo.includes(cpf));
  }

  // Queda abrupta do Hub: o último retrato fica visível, rotulado, e nenhuma decisão sai da tela.
  const antesDaQueda = ordem();
  process.kill(-hub.processo.pid, "SIGKILL");
  await pagina.getByText("SEM CONFIRMAÇÃO", { exact: false }).waitFor({ timeout: 15_000 });
  await pagina.getByText("ações bloqueadas até o Hub responder", { exact: false }).waitFor();
  assert.equal(await pagina.locator(".narrador-proximas button:enabled, .narrador-pular:enabled, .narrador-pendentes button:enabled").count(), 0);
  await conferirSemRolagem("hub-fora");
  await botao("PÂNICO: PDF").click(); await pagina.getByText("O Hub não respondeu à exportação. Use a cópia do último retrato.").waitFor();
  const [copia] = await Promise.all([pagina.waitForEvent("download"), botao("Cópia do último retrato").click()]);
  assert.match(copia.suggestedFilename(), /^contingencia-NAO-CONFIRMADA-/u);
  const linhas = (await readFile(await copia.path(), "utf8")).trimEnd().split("\r\n").slice(1);
  assert.ok(linhas.length >= 18 && linhas.every(linha => linha.startsWith("\"RETRATO NÃO CONFIRMADO PELO HUB")));
  hub = subirHub(); await aguardar(`${origemHub}/`, hub.processo);
  await pagina.getByText("Ao vivo", { exact: false }).waitFor({ timeout: 20_000 });
  assert.deepEqual(ordem(), antesDaQueda);
  await armada(); await brete.getByText(`${c} · Laçador 2 de 2`, { exact: false }).waitFor();

  // Só para o desenho da tela: equipe de quatro, nomes longos, insight, descanso curto e puladas ao mesmo tempo.
  await contexto.route(ENDERECO_ESTADO, async rota => {
    const resposta = await rota.fetch(); const estado = await resposta.json();
    for (const item of estado.fila) {
      const base = item.membros[0];
      item.membros = [1, 2, 3, 4].map(indice => ({ ...base, competidor_id: indice === 1 ? base.competidor_id : v7(), ordem: indice, nome: `Tio Bagual do Passo ${indice}`, cavalo: "Relâmpago da Coxilha", entidade: { nome: "CTG Sentinela da Fronteira Oeste", cidade_uf: "Santana do Livramento/RS", regiao: "18ª RT" } }));
      if (item.ponteiro) item.ponteiro = { ...item.ponteiro, competidor_id: item.membros[0].competidor_id, ordem_membro: 1 };
      item.armadas = item.armadas.map(tiro => ({ ...tiro, competidor_id: item.membros[0].competidor_id }));
      if (item.status === "AGUARDANDO") item.descanso = { equipes_de_intervalo: 2, insuficiente: true };
    }
    estado.insight = "Precisa acertar as duas armadas restantes para seguir na disputa da Força A nesta volta.";
    await rota.fulfill({ response: resposta, json: estado });
  });
  await brete.getByText("Tio Bagual do Passo 1", { exact: true }).first().waitFor({ timeout: 10_000 });
  await conferirSemRolagem("equipe-de-quatro");
  await contexto.unroute(ENDERECO_ESTADO);

  const guardado = await pagina.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]));
  assert.ok(!guardado.includes("eyJ"), "A sessão não pode ficar gravada no aparelho.");
  await pagina.reload(); await pagina.getByLabel("PIN do narrador").waitFor();
  const respostas = await Promise.all(recebido); assert.ok(respostas.length > 5);
  for (const texto of respostas) { assert.ok(!/"cpf|telefone|data_nascimento/iu.test(texto)); for (const cpf of cpfs) assert.ok(!texto.includes(cpf)); }
  assert.deepEqual(errosPagina, []);
  console.log(`Narrador E2E: chamada, pulo com resposta perdida, rechamada, tempo real (${reflexo} ms nesta máquina), queda e volta do Hub, exportações, privacidade e tela sem rolagem verificados.`);
} catch (erro) {
  if (hub) console.error("Hub de teste:", hub.saida());
  if (web) console.error("Web de teste:", web.saida());
  throw erro;
} finally {
  await browser?.close(); await Promise.all([encerrar(hub), encerrar(web)]); await rm(pasta, { recursive: true, force: true });
}
