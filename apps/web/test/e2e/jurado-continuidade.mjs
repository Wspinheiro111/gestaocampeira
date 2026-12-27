import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { v7 } from "uuid";
import { aguardar, encerrar, exec, iniciar, portaLivre, raiz } from "./servicos.mjs";

// Quedas e trocas do Hub durante a operação do jurado, com processos, banco e navegador reais. Somente dados e PINs de demonstração.
// CAPTURAS=pasta grava as telas para conferência visual.
const rodeio = "018f7f11-0000-7000-8000-000000000002", cancha = "018f7f11-0000-7000-8000-000000000004", modalidade = "018f7f11-0000-7000-8000-000000000014";
const capturas = process.env.CAPTURAS;

const pasta = await mkdtemp(join(tmpdir(), "gestaocampeira-continuidade-e2e-"));
let hub, web, browser;
try {
  const arquivo = join(pasta, "hub.db"), copia = join(pasta, "hub-restaurado.db"), endereco = caminho => pathToFileURL(caminho).href;
  const portaHub = await portaLivre(); let portaWeb = await portaLivre();
  while (portaWeb === portaHub) portaWeb = await portaLivre();
  const origemHub = `http://localhost:${portaHub}`, origemWeb = `http://localhost:${portaWeb}`;
  for (const tarefa of ["db:migrate", "db:seed"]) await exec("pnpm", ["--filter", "@gestao-campeira/db", tarefa], { cwd: raiz, env: { ...process.env, NODE_ENV: "test", DATABASE_URL: endereco(arquivo) }, timeout: 120_000 });
  const db = new DatabaseSync(arquivo);
  try {
    const candidatas = db.prepare("select id from inscricoes where modalidade_id = ? order by id limit 5").all(modalidade);
    assert.equal(candidatas.length, 5);
    for (const item of candidatas) db.prepare("update inscricoes set status_pagamento = 'PAGO' where id = ?").run(item.id);
    const regras = JSON.parse(db.prepare("select config_regras_json from modalidades where id = ?").get(modalidade).config_regras_json);
    regras.armadas_por_volta = 2; regras.armadas_por_integrante = [1, 1];
    db.prepare("update modalidades set intervalo_minimo_descanso = 0, config_regras_json = ? where id = ?").run(JSON.stringify(regras), modalidade);
    db.prepare("update rodeios set status = 'EM_ANDAMENTO' where id = ?").run(rodeio);
  } finally { db.close(); }
  await exec("pnpm", ["--filter", "@gestao-campeira/web", "build"], { cwd: raiz, env: { ...process.env, NEXT_PUBLIC_HUB_API_URL: origemHub }, timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
  let banco = arquivo;
  const subirHub = async () => { hub = iniciar(["--filter", "@gestao-campeira/hub-lan", "start"], { HUB_DATABASE_URL: endereco(banco), HUB_PORT: String(portaHub), WEB_ORIGIN: origemWeb, JWT_SECRET: "chave-exclusiva-do-teste-e2e-sem-dados-reais" }); await aguardar(`${origemHub}/`, hub.processo); };
  const derrubarHub = async () => { await encerrar(hub); hub = undefined; };
  web = iniciar(["--filter", "@gestao-campeira/web", "exec", "next", "start", "--port", String(portaWeb)], {});
  await Promise.all([subirHub(), aguardar(`${origemWeb}/`, web.processo)]);
  const consultar = (sql, ...valores) => { const leitura = new DatabaseSync(banco, { readOnly: true, timeout: 5000 }); try { return leitura.prepare(sql).all(...valores).map(linha => ({ ...linha })); } finally { leitura.close(); } };
  const armadas = () => consultar("select client_mutation_id from julgamentos order by client_mutation_id").map(item => item.client_mutation_id);
  const ordem = () => consultar("select o.inscricao_id, o.status, o.volta_id, i.codigo_formacao as codigo from ordem_chamada o join inscricoes i on i.id = o.inscricao_id order by o.posicao");
  const post = async (caminho, dados, token) => {
    const resposta = await fetch(`${origemHub}/api/v1${caminho}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(dados) });
    const corpo = await resposta.json();
    assert.ok(resposta.ok, `${caminho} recusado: ${resposta.status} ${JSON.stringify(corpo)}`);
    return corpo;
  };
  const diretor = await post("/auth/login-pin", { rodeio_id: rodeio, pin: "222222" });
  await post(`/modalidades/${modalidade}/voltas/gerar-ordem`, { client_mutation_id: v7(), cancha_id: cancha, device_id: "direcao-e2e" }, diretor.token);
  await post(`/canchas/${cancha}/chamar-proximo`, { client_mutation_id: v7(), device_id: "direcao-e2e" }, diretor.token);
  const [um, dois, tres, quatro, cinco] = ordem().map(item => item.codigo);

  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });
  const contexto = await browser.newContext({ viewport: { width: 768, height: 1024 } }); contexto.setDefaultTimeout(20_000);
  const pagina = await contexto.newPage(); const errosPagina = [];
  pagina.on("pageerror", erro => errosPagina.push(erro.message));
  const botao = nome => pagina.getByRole("button", { name: nome, exact: true });
  const naBrete = codigo => pagina.getByText(`Equipe ${codigo} ·`, { exact: false }).waitFor();
  const preservadas = total => pagina.getByText(`${total} armada(s) preservada(s) neste aparelho.`).waitFor();
  const confirmadas = total => pagina.getByText(`Sincronização confirmada. ${total} armada(s)`, { exact: false }).waitFor({ timeout: 45_000 });
  async function capturar(nome) { if (capturas) { await mkdir(capturas, { recursive: true }); await pagina.screenshot({ path: join(capturas, `${nome}.png`), fullPage: true }); } }
  async function lancar(total) { await botao("POSITIVA (1/P)").click(); await preservadas(total); }

  await pagina.goto(`${origemWeb}/jurado/${cancha}/operacao?rodeio=${rodeio}`);
  await pagina.getByLabel("PIN do jurado").fill("444444"); await botao("Consultar cancha").click();
  await pagina.getByText("Hub respondendo.").waitFor();
  await botao("Abrir lançamentos").click(); await naBrete(um);

  // 1. O Hub cai logo depois de confirmar a única armada da fila, sem responder a nenhuma consulta depois dela.
  await contexto.route(/\/estado-jurado/, rota => rota.abort("failed"));
  await lancar(1); await confirmadas(1); await derrubarHub();
  await pagina.getByText("Sem conexão com o Hub.", { exact: false }).waitFor();
  await lancar(1); await naBrete(dois); await lancar(2); await capturar("1-hub-fora-do-ar");
  assert.equal(armadas().length, 1);
  await contexto.unroute(/\/estado-jurado/); await subirHub(); await confirmadas(2);
  assert.equal(armadas().length, 3); assert.equal(ordem().find(item => item.codigo === dois)?.status, "NA_BRETE");

  // 2. O Hub volta de uma cópia anterior à última armada confirmada.
  const original = new DatabaseSync(arquivo);
  try { original.prepare("vacuum into ?").run(copia); } finally { original.close(); }
  await lancar(1); await confirmadas(1); await naBrete(tres);
  const completas = armadas(); assert.equal(completas.length, 4);
  await derrubarHub(); banco = copia; await subirHub(); assert.equal(armadas().length, 3);
  await pagina.getByRole("heading", { name: "O Hub não é o mesmo de antes" }).waitFor();
  assert.equal(await botao("POSITIVA (1/P)").isDisabled(), true);
  await botao("Conferir armadas com o Hub").click();
  await pagina.getByText("1 armada(s) confirmada(s) antes não estão neste Hub:").waitFor(); await capturar("2-hub-restaurado");
  assert.equal(await pagina.getByText("Sincronização confirmada.", { exact: false }).count(), 0, "Uma confirmação do histórico anterior continuou na tela.");
  await botao("Reenviar 1 armada(s) a este Hub").click();
  await pagina.getByRole("heading", { name: "O Hub não é o mesmo de antes" }).waitFor({ state: "detached" }); await confirmadas(1);
  assert.deepEqual(armadas(), completas);
  await naBrete(tres); await lancar(1); await lancar(2); await confirmadas(2); await naBrete(quatro);

  // 3. O narrador pula a equipe enquanto o tablet, sem rede, lança para ela.
  const narrador = await post("/auth/login-pin", { rodeio_id: rodeio, pin: "555555" });
  await contexto.setOffline(true); await lancar(1);
  const alvo = ordem().find(item => item.status === "NA_BRETE"); assert.equal(alvo?.codigo, quatro);
  await post(`/canchas/${cancha}/pular`, { client_mutation_id: v7(), volta_id: alvo.volta_id, inscricao_id: alvo.inscricao_id, motivo: "Não se apresentou na brete", device_id: "cockpit-e2e" }, narrador.token);
  if (!ordem().some(item => item.status === "NA_BRETE")) await post(`/canchas/${cancha}/chamar-proximo`, { client_mutation_id: v7(), device_id: "cockpit-e2e" }, narrador.token);
  await contexto.setOffline(false);
  await pagina.getByRole("heading", { name: "Armada recusada pelo Hub" }).waitFor({ timeout: 45_000 });
  await pagina.getByText(`No Hub, na brete agora: ${cinco} ·`, { exact: false }).waitFor(); await capturar("3-armada-recusada");
  assert.equal(await botao("POSITIVA (1/P)").isDisabled(), true);
  await botao("Tentar novamente").click(); await pagina.getByRole("heading", { name: "Armada recusada pelo Hub" }).waitFor({ state: "detached" });
  await pagina.getByRole("heading", { name: "Armada recusada pelo Hub" }).waitFor({ timeout: 45_000 });
  await botao("Não aproveitar, com a comissão").click();
  const dialogo = pagina.getByRole("dialog"); await dialogo.getByLabel("Motivo da decisão").fill("Equipe pulada pelo narrador antes desta armada.");
  await dialogo.getByLabel("PIN do juiz chefe ou da direção").fill("444444"); await botao("Assinar decisão").click();
  await dialogo.getByText("Só o juiz chefe ou a direção campeira podem assinar esta decisão.").waitFor(); await capturar("4-decisao-da-comissao");
  await dialogo.getByLabel("PIN do juiz chefe ou da direção").fill("333333"); await botao("Assinar decisão").click();
  await dialogo.waitFor({ state: "detached" }); await pagina.getByText("Não há armadas pendentes nesta cancha.").waitFor();
  assert.equal(armadas().length, 6);
  assert.deepEqual(consultar("select pin_verificado, count(*) as total from audit_logs where acao = 'DESCONSIDERAR_ARMADA_RECUSADA' group by pin_verificado"), [{ pin_verificado: 1, total: 1 }]);
  await naBrete(cinco); await lancar(1); await confirmadas(1); await capturar("5-operacao-retomada");
  assert.equal(armadas().length, 7); assert.equal(ordem().find(item => item.codigo === quatro)?.status, "PULADO");

  // 4. A página recarrega sem o retrato guardado e com o Hub fora do ar: a tela espera o Hub e volta aos lançamentos sem pedir o PIN.
  await pagina.evaluate(async () => {
    for (const { name } of await indexedDB.databases()) {
      const banco = await new Promise((resolve, reject) => { const pedido = indexedDB.open(name); pedido.onsuccess = () => resolve(pedido.result); pedido.onerror = () => reject(pedido.error); });
      if (banco.objectStoreNames.contains("estados")) await new Promise((resolve, reject) => { const troca = banco.transaction("estados", "readwrite"); troca.objectStore("estados").clear(); troca.oncomplete = resolve; troca.onerror = () => reject(troca.error); });
      banco.close();
    }
  });
  await derrubarHub(); await pagina.reload();
  await pagina.getByText("A sessão e as armadas continuam guardadas", { exact: false }).waitFor(); await capturar("6-esperando-o-hub");
  const reabertos = () => pagina.getByText("Lançamentos reabertos depois da recarga.", { exact: false }).waitFor({ timeout: 45_000 });
  await subirHub(); await reabertos(); await naBrete(cinco);

  // 5. Outra aba já está lançando: a que recarrega tenta de novo, avisa e não toma o lugar dela.
  const segunda = await contexto.newPage(); segunda.on("pageerror", erro => errosPagina.push(erro.message));
  await segunda.goto(`${origemWeb}/jurado/${cancha}/operacao?rodeio=${rodeio}`);
  await segunda.getByLabel("PIN do jurado").fill("444444"); await segunda.getByRole("button", { name: "Consultar cancha", exact: true }).click();
  // O botão aparece desligado e só liga depois que a sessão está gravada nesta aba.
  await segunda.getByRole("button", { name: "Abrir lançamentos", exact: true, disabled: false }).waitFor();
  await segunda.evaluate(({ canchaId, rodeioId }) => {
    const sessao = JSON.parse(sessionStorage.getItem(`gestaocampeira:sessao-jurado:${canchaId}:${rodeioId}`));
    sessionStorage.setItem(`gestaocampeira:lancamentos-abertos:${canchaId}:${rodeioId}`, sessao.escopo.usuario_id);
  }, { canchaId: cancha, rodeioId: rodeio });
  await segunda.reload(); await segunda.getByText("Os lançamentos desta cancha já estão abertos em outra aba.").waitFor();
  assert.equal(await segunda.getByRole("button", { name: "Abrir lançamentos", exact: true }).isVisible(), true); await segunda.close();

  // 6. O jurado sai com uma armada guardada e entra de novo: ela vai para o Hub sem que ele toque em mais nada.
  await contexto.route(/\/julgamentos\?/, rota => rota.abort("failed"));
  await lancar(1); await botao("Sair").click();
  await pagina.getByLabel("PIN do jurado").fill("444444"); await botao("Consultar cancha").click(); await preservadas(1);
  await contexto.unroute(/\/julgamentos\?/); await confirmadas(1); await capturar("7-enviada-depois-do-pin");
  assert.equal(await botao("Abrir lançamentos").isVisible(), true); assert.equal(armadas().length, 8);
  await pagina.reload(); await pagina.getByRole("heading", { name: "Ordem da cancha" }).waitFor(); await pagina.waitForTimeout(1500);
  assert.equal(await botao("Abrir lançamentos").isVisible(), true, "Sair precisa esquecer que os lançamentos estavam abertos.");
  assert.deepEqual(errosPagina, []);
  console.log("Jurado E2E: lançamentos após queda do Hub, Hub restaurado de cópia antiga com reenvio sem duplicar, armada recusada decidida pela comissão, volta aos lançamentos depois da recarga e envio automático depois de novo PIN verificados.");
} catch (erro) {
  if (hub) console.error("Hub de teste:", hub.saida());
  if (web) console.error("Web de teste:", web.saida());
  throw erro;
} finally {
  await browser?.close(); await Promise.all([encerrar(hub), encerrar(web)]); await rm(pasta, { recursive: true, force: true });
}
