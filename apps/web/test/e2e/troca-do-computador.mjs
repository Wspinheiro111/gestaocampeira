import assert from "node:assert/strict";
import { v7 } from "uuid";
import { C1, DUPLA, PINS, RODEIO, montarAmbiente } from "./ambiente.mjs";

// O computador do parque se perde no meio da prova, com a internet fora do ar minutos antes. A direção troca pelo painel, o novo refaz o rodeio e o tablet do jurado devolve o que faltava.
const ambiente = await montarAmbiente("troca", { preparar: db => {
  const { regras } = db.prepare("select config_regras_json as regras from modalidades where id = ?").get(DUPLA);
  db.prepare("update modalidades set intervalo_minimo_descanso = 0, config_regras_json = ? where id = ?").run(JSON.stringify({ ...JSON.parse(regras), armadas_por_volta: 4, armadas_por_integrante: [2, 2] }), DUPLA);
  for (const { id } of db.prepare("select id from inscricoes where modalidade_id = ? order by codigo_formacao desc limit 3").all(DUPLA)) db.prepare("update inscricoes set status_pagamento = 'PAGO' where id = ?").run(id);
} });
try {
  const { origemWeb, consultar, capturar, esperar, noHub, semRolagemLateral } = ambiente;
  await ambiente.iniciarRodeio();
  const diretor = await ambiente.entrarNoHub(PINS.DIRETOR);
  await noHub(`/modalidades/${DUPLA}/voltas/gerar-ordem`, { token: diretor, dados: { client_mutation_id: v7(), cancha_id: C1, device_id: "direcao-e2e" } });
  await noHub(`/canchas/${C1}/chamar-proximo`, { token: diretor, dados: { client_mutation_id: v7(), device_id: "narrador-e2e" } });
  const armadas = qual => consultar(qual, "select client_mutation_id as id, inscricao_id, competidor_id, numero_tentativa, resultado_binario from julgamentos order by client_mutation_id");
  const registros = () => consultar("nuvem", "select max(hub_seq) as seq from hub_sync_receipts where rodeio_id = ?", RODEIO)[0].seq;

  // O tablet lança uma armada com tudo funcionando.
  const contexto = await ambiente.novoAparelho({ viewport: { width: 768, height: 1024 } }), tablet = await contexto.newPage(), noTablet = nome => tablet.getByRole("button", { name: nome, exact: true });
  await tablet.goto(`${origemWeb}/jurado/${C1}?rodeio=${RODEIO}`); await tablet.getByRole("link", { name: "Abrir terminal do jurado" }).click();
  await noTablet("Guardar tela básica neste aparelho").click(); await tablet.getByText("Tela básica guardada.", { exact: false }).waitFor({ timeout: 45_000 });
  await tablet.getByLabel("PIN do jurado").fill(PINS.JUIZ); await noTablet("Consultar cancha").click(); await noTablet("Abrir lançamentos").click();
  const lancar = async nome => { await tablet.waitForFunction(rotulo => [...document.querySelectorAll("button")].some(item => item.textContent === rotulo && !item.disabled), nome); await noTablet(nome).click(); };
  const vazia = () => tablet.getByText("Não há armadas pendentes nesta cancha.").waitFor({ timeout: 45_000 });
  await lancar("POSITIVA (1/P)"); await vazia(); await esperar(() => armadas("nuvem").length === 1, "a primeira armada chegar à nuvem"); const recebidos = registros();

  // A internet cai: a segunda armada fica só no Hub. Logo depois o computador se perde, e a terceira fica só no tablet.
  await ambiente.derrubar("nuvem");
  await lancar("NEGATIVA (2/N)"); await vazia(); await esperar(() => armadas("hub").length === 2, "a segunda armada no Hub");
  await ambiente.derrubar("hub"); const perdidas = armadas("hub");
  await lancar("POSITIVA (1/P)"); await tablet.getByText("1 armada(s) preservada(s) neste aparelho.").waitFor();
  await ambiente.subirNuvem(); assert.equal(registros(), recebidos);

  // A direção troca o computador pelo painel, na nuvem.
  const mesa = await (await ambiente.novoAparelho({ viewport: { width: 1280, height: 900 } })).newPage(), naMesa = (nome, onde = mesa) => onde.getByRole("button", { name: nome, exact: true });
  await mesa.goto(`${origemWeb}/painel/cadastro?rodeio=${RODEIO}&area=computador`); await mesa.getByLabel("E-mail").fill("patrao@sentinela.com.br"); await mesa.getByLabel("Senha").fill("campeira123"); await naMesa("Entrar").click();
  await mesa.getByRole("region", { name: "Computador em uso" }).getByText(`o registro nº ${recebidos}`, { exact: false }).waitFor(); await capturar(mesa, "1-em-uso");
  const troca = mesa.getByRole("region", { name: "Trocar de computador" }), confirmar = naMesa("Trocar o computador", troca);
  await naMesa("Trocar o computador…", troca).click(); await troca.getByLabel("Motivo").fill("Notebook caiu na água e não liga mais"); assert.ok(await confirmar.isDisabled(), "trocou sem confirmar que o antigo está desligado");
  await troca.getByLabel("O computador antigo está desligado", { exact: false }).check(); await capturar(mesa, "2-confirmar"); await confirmar.click();
  await mesa.getByText("Troca registrada. O computador antigo não é mais aceito.").waitFor();
  const preparar = mesa.getByRole("region", { name: "Preparar o computador novo" }), [{ device_novo: identificacao }] = consultar("nuvem", "select device_novo from hub_substituicoes");
  await preparar.getByText(identificacao, { exact: true }).waitFor(); await preparar.getByText(`pnpm --filter @gestao-campeira/hub-lan recuperar ${RODEIO}`, { exact: true }).waitFor();
  await mesa.getByRole("region", { name: "Trocas feitas" }).getByText("Notebook caiu na água e não liga mais").waitFor(); await capturar(mesa, "3-preparar");
  await mesa.setViewportSize({ width: 390, height: 844 }); await semRolagemLateral(mesa, "computador do parque no celular"); await capturar(mesa, "4-preparar-celular"); await mesa.setViewportSize({ width: 1280, height: 900 });

  // O computador novo entra vazio, no mesmo endereço, e refaz o rodeio com o comando que a tela mostrou.
  await ambiente.ligarOutroHub(identificacao); assert.equal(consultar("hub", "select count(*) as total from rodeios")[0].total, 0);
  // Ligado e ainda vazio, ele já atende o tablet, que espera sem perder a sessão nem a armada guardada.
  await tablet.getByText("O computador do parque ainda está sem o rodeio.", { exact: false }).first().waitFor({ timeout: 20_000 }); await tablet.getByText("1 armada(s) preservada(s) neste aparelho.").waitFor(); await capturar(tablet, "5-tablet-espera");
  assert.match(await ambiente.rodarNoHub("recuperar"), new RegExp(`Rodeio refeito neste computador: ${recebidos} registros, até o nº ${recebidos}\\.`));
  assert.deepEqual(armadas("hub"), armadas("nuvem")); await assert.rejects(ambiente.rodarNoHub("recuperar"), /já tem um rodeio gravado/);

  // O tablet percebe que o Hub é outro, para e só segue depois que o jurado confere: a armada confirmada pelo antigo volta, e a que estava guardada também.
  const conferencia = tablet.getByRole("alert", { name: "Conferência do histórico" }); await conferencia.waitFor({ timeout: 45_000 }); assert.equal(armadas("hub").length, 1);
  await noTablet("Conferir armadas com o Hub").click(); await conferencia.getByText("1 armada(s) confirmada(s) antes não estão neste Hub:").waitFor(); await capturar(tablet, "6-tablet-confere");
  await noTablet("Reenviar 1 armada(s) a este Hub").click(); await vazia(); await esperar(() => armadas("hub").length === 3, "as três armadas no computador novo");
  for (const perdida of perdidas) assert.deepEqual(armadas("hub").find(({ id }) => id === perdida.id), perdida);
  await lancar("POSITIVA (1/P)"); await vazia(); await esperar(() => armadas("nuvem").length === 4, "a nuvem receber tudo do computador novo"); assert.deepEqual(armadas("nuvem"), armadas("hub"));

  // Chegou registro novo: o quadro de preparo sai, e a troca fica na auditoria com quem mandou e por quê.
  await preparar.waitFor({ state: "detached", timeout: 20_000 }); await capturar(mesa, "7-funcionando");
  await naMesa("Auditoria").click(); await mesa.getByRole("heading", { name: "Computador do parque trocado" }).waitFor();
  assert.deepEqual(ambiente.errosPagina, []);
  console.log(`Troca do computador do parque: ${recebidos} registros refeitos em outro computador pelo comando do painel; armada confirmada e não enviada voltou pelo tablet; quatro armadas iguais no Hub novo e na nuvem.`);
} catch (erro) { await ambiente.falhou(); throw erro; } finally { await ambiente.fechar(); }
