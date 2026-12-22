import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { v7 } from "uuid";

// Executa somente com dados e PINs de demonstração em banco temporário.
const raiz = fileURLToPath(new URL("../../../../", import.meta.url));
const exec = promisify(execFile);
const rodeio = "018f7f11-0000-7000-8000-000000000002", cancha = "018f7f11-0000-7000-8000-000000000004", modalidade = "018f7f11-0000-7000-8000-000000000014";
async function portaLivre() {
  const servidor = createServer();
  await new Promise((resolve, reject) => { servidor.once("error", reject); servidor.listen(0, "127.0.0.1", resolve); });
  const endereco = servidor.address();
  if (!endereco || typeof endereco === "string") throw new Error("Porta de teste indisponível.");
  await new Promise((resolve, reject) => servidor.close(erro => erro ? reject(erro) : resolve()));
  return endereco.port;
}
async function aguardar(url, processo) {
  const fim = Date.now() + 45_000;
  while (Date.now() < fim) {
    if (processo.exitCode !== null) throw new Error("O serviço de teste encerrou antes de ficar pronto.");
    try { await fetch(url, { signal: AbortSignal.timeout(1000) }); return; } catch { await new Promise(resolve => setTimeout(resolve, 200)); }
  }
  throw new Error("O serviço de teste não ficou disponível.");
}
function iniciar(args, env) {
  const processo = spawn("pnpm", args, { cwd: raiz, env: { ...process.env, ...env }, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  let saida = "";
  for (const stream of [processo.stdout, processo.stderr]) stream.on("data", dados => { saida = (saida + dados.toString()).slice(-12_000); });
  return { processo, saida: () => saida };
}
async function encerrar(servico) {
  if (!servico || !servico.processo.pid) return;
  const processo = servico.processo;
  const terminou = processo.exitCode === null ? new Promise(resolve => processo.once("exit", resolve)) : Promise.resolve();
  try { if (process.platform === "win32") processo.kill("SIGTERM"); else process.kill(-processo.pid, "SIGTERM"); } catch { /* o grupo de teste já terminou */ }
  let timer;
  await Promise.race([terminou, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
  if (timer) clearTimeout(timer);
  if (processo.exitCode === null) { try { if (process.platform === "win32") processo.kill("SIGKILL"); else process.kill(-processo.pid, "SIGKILL"); } catch { /* o grupo de teste já terminou */ } }
}

const pasta = await mkdtemp(join(tmpdir(), "gestaocampeira-jurado-e2e-"));
let hub, web, browser;
try {
  const arquivo = join(pasta, "hub.db"), databaseUrl = pathToFileURL(arquivo).href;
  const portaHub = await portaLivre(); let portaWeb = await portaLivre();
  while (portaWeb === portaHub) portaWeb = await portaLivre();
  const origemHub = `http://localhost:${portaHub}`, origemWeb = `http://localhost:${portaWeb}`;
  for (const tarefa of ["db:migrate", "db:seed"]) await exec("pnpm", ["--filter", "@gestao-campeira/db", tarefa], { cwd: raiz, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl }, timeout: 120_000 });
  const db = new DatabaseSync(arquivo);
  try {
    const m = db.prepare("select id, config_regras_json from modalidades where nome = ?").get("Laço Dupla");
    if (!m || typeof m.id !== "string" || typeof m.config_regras_json !== "string") throw new Error("Modalidade de teste ausente.");
    const candidatas = db.prepare("select id from inscricoes where modalidade_id = ? order by id limit 2").all(m.id);
    assert.equal(candidatas.length, 2);
    for (const item of candidatas) db.prepare("update inscricoes set status_pagamento = 'PAGO' where id = ?").run(item.id);
    const regras = JSON.parse(m.config_regras_json); regras.armadas_por_volta = 3; regras.armadas_por_integrante = [1, 2];
    db.prepare("update modalidades set intervalo_minimo_descanso = 0, config_regras_json = ? where id = ?").run(JSON.stringify(regras), m.id);
    db.prepare("update rodeios set status = 'EM_ANDAMENTO' where id = ?").run(rodeio);
  } finally { db.close(); }
  await exec("pnpm", ["--filter", "@gestao-campeira/web", "build"], { cwd: raiz, env: { ...process.env, NEXT_PUBLIC_HUB_API_URL: origemHub }, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
  hub = iniciar(["--filter", "@gestao-campeira/hub-lan", "start"], { HUB_DATABASE_URL: databaseUrl, HUB_PORT: String(portaHub), WEB_ORIGIN: origemWeb, JWT_SECRET: "chave-exclusiva-do-teste-e2e-sem-dados-reais" });
  web = iniciar(["--filter", "@gestao-campeira/web", "exec", "next", "start", "--port", String(portaWeb)], {});
  await Promise.all([aguardar(`${origemHub}/`, hub.processo), aguardar(`${origemWeb}/`, web.processo)]);
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });
  const contexto = await browser.newContext({ viewport: { width: 768, height: 1024 } });
  const pagina = await contexto.newPage(); const errosPagina = [];
  pagina.on("pageerror", erro => errosPagina.push(erro.message));
  await pagina.goto(`${origemWeb}/jurado/${cancha}?rodeio=${rodeio}`);
  await pagina.getByRole("link", { name: "Abrir terminal do jurado em desenvolvimento" }).click();
  await pagina.evaluate(async ({ base, rodeioId, canchaId, modalidadeId, idOrdem, idChamada }) => {
    async function post(caminho, dados, token) {
      const r = await fetch(`${base}/api/v1${caminho}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(dados) });
      if (!r.ok) throw new Error(`Preparação do Hub recusada: ${r.status}.`);
      return r.json();
    }
    const diretor = await post("/auth/login-pin", { rodeio_id: rodeioId, pin: "222222" });
    await post(`/modalidades/${modalidadeId}/voltas/gerar-ordem`, { client_mutation_id: idOrdem, cancha_id: canchaId, device_id: "teste-e2e" }, diretor.token);
    await post(`/canchas/${canchaId}/chamar-proximo`, { client_mutation_id: idChamada, device_id: "teste-e2e" }, diretor.token);
  }, { base: origemHub, rodeioId: rodeio, canchaId: cancha, modalidadeId: modalidade, idOrdem: v7(), idChamada: v7() });
  await pagina.getByRole("button", { name: "Guardar tela básica neste aparelho" }).click();
  await pagina.getByText("Tela básica guardada.", { exact: false }).waitFor({ timeout: 45_000 });
  await pagina.getByLabel("PIN do jurado").fill("444444");
  await pagina.getByRole("button", { name: "Consultar cancha" }).click();
  await pagina.getByRole("button", { name: "Abrir lançamentos" }).click();
  await pagina.getByRole("button", { name: "POSITIVA (1/P)" }).waitFor();
  const escopo = await pagina.evaluate(() => {
    const chave = Object.keys(sessionStorage).find(k => k.startsWith("gestaocampeira:sessao-jurado:"));
    if (!chave) throw new Error("Sessão da aba ausente.");
    return JSON.parse(sessionStorage.getItem(chave)).escopo;
  });
  const outraAba = await contexto.newPage();
  await outraAba.goto(`${origemWeb}/jurado/${cancha}/operacao?rodeio=${rodeio}`);
  await outraAba.getByLabel("PIN do jurado").fill("444444");
  await outraAba.getByRole("button", { name: "Consultar cancha" }).click();
  await outraAba.getByRole("button", { name: "Abrir lançamentos" }).click();
  await outraAba.getByText("Os lançamentos desta cancha já estão abertos em outra aba.").waitFor();
  await outraAba.goto(`${origemWeb}/`);
  await outraAba.evaluate(escopoLocal => {
    const nome = `gestaocampeira:outbox:${escopoLocal.tenant_id}:${escopoLocal.rodeio_id}:${escopoLocal.cancha_id}`;
    window.travaPronta = false;
    void navigator.locks.request(nome, async () => { window.travaPronta = true; await new Promise(resolve => { window.soltarTrava = resolve; }); });
  }, escopo);
  await outraAba.waitForFunction(() => window.travaPronta === true);
  await pagina.getByRole("button", { name: "POSITIVA (1/P)" }).click();
  await pagina.getByText("A sincronização está em andamento", { exact: false }).waitFor();
  await outraAba.evaluate(() => window.soltarTrava());
  await outraAba.close();
  async function lancar(nome, total) {
    const botao = pagina.getByRole("button", { name: nome, exact: true });
    await botao.waitFor();
    await pagina.waitForFunction(rotulo => Array.from(document.querySelectorAll("button")).some(botao => botao.textContent === rotulo && !botao.disabled), nome);
    await botao.click();
    await pagina.getByText(`${total} armada(s) preservada(s) neste aparelho.`).waitFor({ timeout: 10_000 });
  }
  let avisarRequisicao, liberarRequisicao;
  const requisicaoIniciada = new Promise(resolve => { avisarRequisicao = resolve; });
  const redeSuspensa = new Promise(resolve => { liberarRequisicao = resolve; });
  let atrasar = true;
  await contexto.route("**/julgamentos", async rota => {
    if (atrasar) { atrasar = false; avisarRequisicao(); await redeSuspensa; await rota.abort("failed"); }
    else await rota.continue();
  });
  await lancar("POSITIVA (1/P)", 1);
  let limite;
  try { await Promise.race([requisicaoIniciada, new Promise((_, reject) => { limite = setTimeout(() => reject(new Error("Envio ao Hub não iniciou.")), 30_000); })]); }
  finally { if (limite) clearTimeout(limite); }
  // Wi-Fi continua conectado e a requisição anterior está suspensa: o jurado segue operando.
  await lancar("REPETIÇÃO (3/R)", 2);
  await pagina.getByRole("button", { name: "Desfazer última armada" }).click();
  await pagina.getByText("Desfazer guardado neste aparelho", { exact: false }).waitFor();
  await contexto.setOffline(true); liberarRequisicao();
  await lancar("REPETIÇÃO (3/R)", 3); await lancar("NEGATIVA (2/N)", 4); await lancar("NEGATIVA (2/N)", 5);
  await pagina.getByRole("button", { name: "Desfazer última armada" }).click();
  await pagina.getByText("Desfazer guardado neste aparelho", { exact: false }).waitFor();
  await lancar("POSITIVA (1/P)", 6);
  await pagina.reload(); await pagina.getByText("Retrato local recuperado nesta aba", { exact: false }).waitFor();
  await pagina.getByRole("button", { name: "Abrir lançamentos" }).click();
  await lancar("POSITIVA (1/P)", 7); await lancar("REPETIÇÃO (3/R)", 8); await lancar("NEGATIVA (2/N)", 9); await lancar("POSITIVA (1/P)", 10);
  await pagina.reload(); await pagina.getByText("Retrato local recuperado nesta aba", { exact: false }).waitFor();
  await pagina.getByText("10 armada(s) preservada(s) neste aparelho.").waitFor();
  await pagina.getByRole("button", { name: "Abrir lançamentos" }).click();
  let primeira = true; const pares = [];
  await contexto.route("**/julgamentos-desfeitos-offline", async rota => {
    pares.push(rota.request().postDataJSON());
    if (primeira) { primeira = false; await rota.fetch({ timeout: 30_000 }); await rota.abort("failed"); }
    else await rota.continue();
  });
  await contexto.setOffline(false);
  await pagina.getByText("Sincronização confirmada.", { exact: false }).waitFor({ timeout: 45_000 });
  await pagina.getByText("Não há armadas pendentes nesta cancha.").waitFor();
  assert.equal(pares.length, 3); assert.deepEqual(pares[0], pares[1]); assert.notDeepEqual(pares[1], pares[2]);
  const verificar = new DatabaseSync(arquivo);
  try {
    const resumo = verificar.prepare("select count(*) as total, sum(is_superseded) as desfeitos, sum(case when is_superseded=0 then 1 else 0 end) as ativos from julgamentos").get();
    assert.deepEqual({ ...resumo }, { total: 10, desfeitos: 2, ativos: 8 });
  } finally { verificar.close(); }
  assert.deepEqual(errosPagina, []);
  console.log("Jurado E2E: oito armadas, desfazer durante falha do Hub, F5 offline, trava, perda de resposta e sincronização sem duplicação verificados.");
} catch (erro) {
  if (hub) console.error("Hub de teste:", hub.saida());
  if (web) console.error("Web de teste:", web.saida());
  throw erro;
} finally {
  await browser?.close(); await Promise.all([encerrar(hub), encerrar(web)]); await rm(pasta, { recursive: true, force: true });
}
