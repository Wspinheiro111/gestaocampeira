import assert from "node:assert/strict";
import { v7 } from "uuid";
import { C1, DUPLA, PINS, PRIVADOS, RODEIO, VACA, VP, montarAmbiente } from "./ambiente.mjs";

// Fluxo 4 da Etapa 6: duas canchas ao mesmo tempo, com os dois jurados, o narrador e as telas públicas abertos juntos, enquanto o tablet da C1 perde a rede.
const PROTEGIDO = "Protegido Sobrenome Completo", CRIANCA = "Prendinha Sobrenome Reservado";
const ambiente = await montarAmbiente("simultanea", { preparar: db => {
  const regrar = (prova, mudancas) => { const { regras } = db.prepare("select config_regras_json as regras from modalidades where id = ?").get(prova); db.prepare("update modalidades set intervalo_minimo_descanso = 0, config_regras_json = ? where id = ?").run(JSON.stringify({ ...JSON.parse(regras), ...mudancas }), prova); };
  regrar(DUPLA, { armadas_por_volta: 4, armadas_por_integrante: [2, 2] }); regrar(VACA, {});
  for (const [prova, quantas] of [[DUPLA, 3], [VACA, 3]]) for (const { id } of db.prepare("select id from inscricoes where modalidade_id = ? order by codigo_formacao desc limit ?").all(prova, quantas)) db.prepare("update inscricoes set status_pagamento = 'PAGO' where id = ?").run(id);
  // Todo mundo protegido: em tela pública só pode sair o primeiro nome com as iniciais.
  for (const [prova, nome] of [[DUPLA, PROTEGIDO], [VACA, CRIANCA]]) db.prepare("update competidores set nome = ?, apelido_cancha = null, mascarar_nome_publico = 1 where id in (select m.competidor_id from inscricao_membros m join inscricoes i on i.id = m.inscricao_id where i.modalidade_id = ? and i.status_pagamento = 'PAGO')").run(nome, prova);
} });
try {
  const { origemHub, origemWeb, consultar, capturar, esperar, noHub } = ambiente;
  await ambiente.iniciarRodeio();
  const diretor = await ambiente.entrarNoHub(PINS.DIRETOR);
  for (const [prova, cancha] of [[DUPLA, C1], [VACA, VP]]) await noHub(`/modalidades/${prova}/voltas/gerar-ordem`, { token: diretor, dados: { client_mutation_id: v7(), cancha_id: cancha, device_id: "direcao-e2e" } });
  const ordem = cancha => consultar("hub", "select o.inscricao_id, o.volta_id, o.status, i.codigo_formacao as codigo from ordem_chamada o join inscricoes i on i.id = o.inscricao_id join voltas_baterias v on v.id = o.volta_id where v.cancha_id = ? order by o.posicao", cancha);
  const armadas = (cancha, banco = "hub") => consultar(banco, "select j.client_mutation_id as id, j.inscricao_id, j.competidor_id, j.numero_tentativa, j.resultado_binario, j.is_superseded from julgamentos j join voltas_baterias v on v.id = j.volta_id where v.cancha_id = ? order by j.client_mutation_id", cancha);
  const [um, dois, tres] = ordem(C1).map(({ codigo }) => codigo), criancas = ordem(VP).map(({ codigo }) => codigo); assert.equal(criancas.length, 3);

  // Seis aparelhos: cada um com o seu navegador, como na cancha.
  const publico = { C1: [], VP: [] };
  async function telaPublica(caminho, cancha) {
    const pagina = await (await ambiente.novoAparelho({ viewport: { width: 1920, height: 1080 } })).newPage();
    pagina.on("response", resposta => { if (resposta.url().startsWith(origemHub) && resposta.status() === 200) publico[cancha].push(resposta.text().catch(() => "")); });
    pagina.on("websocket", ligacao => ligacao.on("framereceived", ({ payload }) => publico[cancha].push(String(payload))));
    await pagina.goto(`${origemWeb}${caminho}`); return pagina;
  }
  const transmissao = await telaPublica(`/overlay/${RODEIO}/${C1}`, "C1"), telao = await telaPublica(`/telao/${RODEIO}/${C1}`, "C1"), transmissaoVp = await telaPublica(`/overlay/${RODEIO}/${VP}`, "VP");
  const naBretePublica = (pagina, codigo) => pagina.getByRole("region", { name: "Na brete" }).getByText(codigo, { exact: true }).waitFor({ timeout: 30_000 });

  const cabine = await (await ambiente.novoAparelho({ viewport: { width: 1280, height: 800 } })).newPage();
  await cabine.goto(`${origemWeb}/narrador/${C1}?rodeio=${RODEIO}`); await cabine.getByLabel("PIN do narrador").fill(PINS.NARRADOR); await cabine.getByRole("button", { name: "Abrir cockpit", exact: true }).click();
  const breteNarrador = cabine.getByRole("region", { name: "Na brete" });
  await cabine.getByRole("button", { name: `Chamar agora ${um}`, exact: true }).click(); await breteNarrador.getByText(`${um} · Laçador 1 de 2`, { exact: false }).waitFor();
  await noHub(`/canchas/${VP}/chamar-proximo`, { token: diretor, dados: { client_mutation_id: v7(), device_id: "narrador-vp-e2e" } });

  async function tablet(cancha, pin) {
    const contexto = await ambiente.novoAparelho({ viewport: { width: 768, height: 1024 } }); contexto.setDefaultTimeout(20_000);
    const pagina = await contexto.newPage(), botao = nome => pagina.getByRole("button", { name: nome, exact: true });
    await pagina.goto(`${origemWeb}/jurado/${cancha}?rodeio=${RODEIO}`); await pagina.getByRole("link", { name: "Abrir terminal do jurado" }).click();
    await botao("Guardar tela básica neste aparelho").click(); await pagina.getByText("Tela básica guardada.", { exact: false }).waitFor({ timeout: 45_000 });
    await pagina.getByLabel("PIN do jurado").fill(pin); await botao("Consultar cancha").click(); await botao("Abrir lançamentos").click(); await botao("POSITIVA (1/P)").waitFor();
    const lancar = async nome => { const alvo = botao(nome); await alvo.waitFor(); await pagina.waitForFunction(rotulo => [...document.querySelectorAll("button")].some(item => item.textContent === rotulo && !item.disabled), nome); await alvo.click(); };
    return { contexto, pagina, botao, lancar, vazia: () => pagina.getByText("Não há armadas pendentes nesta cancha.").waitFor({ timeout: 45_000 }), guardadas: total => pagina.getByText(`${total} armada(s) preservada(s) neste aparelho.`).waitFor(), equipe: codigo => pagina.getByText(`Equipe ${codigo} ·`, { exact: false }).waitFor() };
  }
  const juradoC1 = await tablet(C1, PINS.JUIZ), juradoVp = await tablet(VP, PINS.JUIZ_VP);
  await juradoC1.equipe(um); await juradoVp.equipe(criancas[0]); await Promise.all([naBretePublica(transmissao, um), naBretePublica(telao, um), naBretePublica(transmissaoVp, criancas[0])]);

  // 1. As duas canchas lançam no mesmo instante e cada uma só vê o que é seu.
  await Promise.all([juradoC1.lancar("POSITIVA (1/P)"), juradoVp.lancar("NEGATIVA (2/N)")]);
  await esperar(() => armadas(C1).length === 1 && armadas(VP).length === 1, "uma armada em cada cancha"); await Promise.all([juradoC1.vazia(), juradoVp.vazia()]);
  assert.deepEqual([armadas(C1)[0].resultado_binario, armadas(VP)[0].resultado_binario], ["POSITIVA", "NEGATIVA"]);
  await cabine.getByRole("region", { name: "Último lançamento" }).getByText("POSITIVA", { exact: true }).waitFor();
  await Promise.all([transmissao, telao].map(pagina => pagina.getByRole("status").getByText("POSITIVA", { exact: true }).waitFor({ timeout: 20_000 }))); await capturar(transmissao, "1-transmissao-c1");
  await transmissaoVp.getByRole("status").getByText("NEGATIVA", { exact: true }).waitFor({ timeout: 20_000 }); await capturar(transmissaoVp, "1-transmissao-vp");

  // 2. O tablet da C1 perde a rede de verdade e o jurado segue: oito armadas, um refugo desfeito e um F5 no meio, já na terceira equipe.
  await juradoC1.contexto.setOffline(true);
  const semRede = ["NEGATIVA (2/N)", "REPETIÇÃO (3/R)", "POSITIVA (1/P)", "POSITIVA (1/P)", "POSITIVA (1/P)"]; let guardadas = 0;
  for (const nome of semRede) { await juradoC1.lancar(nome); await juradoC1.guardadas(guardadas += 1); }
  await juradoC1.equipe(dois); await juradoC1.lancar("REPETIÇÃO (3/R)"); await juradoC1.guardadas(guardadas += 1);
  await juradoC1.botao("Desfazer última armada").click(); await juradoC1.pagina.getByText("Desfazer guardado neste aparelho", { exact: false }).waitFor();
  await juradoC1.pagina.reload(); await juradoC1.pagina.getByText("Retrato local recuperado nesta aba", { exact: false }).waitFor(); await juradoC1.guardadas(guardadas); await capturar(juradoC1.pagina, "2-jurado-sem-rede");
  await juradoC1.pagina.getByText("Lançamentos reabertos depois da recarga.", { exact: false }).waitFor(); await juradoC1.equipe(dois);
  for (const nome of ["NEGATIVA (2/N)", "POSITIVA (1/P)", "POSITIVA (1/P)", "NEGATIVA (2/N)"]) { await juradoC1.lancar(nome); await juradoC1.guardadas(guardadas += 1); }
  await juradoC1.equipe(tres); assert.equal(guardadas, 10);

  // Enquanto isso a Vaca Parada não para, e quem olha a C1 continua vendo o último fato confirmado, sem adiantar nada.
  for (const nome of ["POSITIVA (1/P)", "POSITIVA (1/P)", "POSITIVA (1/P)", "NEGATIVA (2/N)"]) { await juradoVp.lancar(nome); await juradoVp.vazia(); }
  await juradoVp.equipe(criancas[1]); await naBretePublica(transmissaoVp, criancas[1]);
  assert.equal(armadas(C1).length, 1); assert.equal(armadas(VP).length, 5);
  await breteNarrador.getByText(`${um} · Laçador 1 de 2`, { exact: false }).waitFor(); await naBretePublica(transmissao, um); await capturar(cabine, "3-narrador-esperando");
  // Recarregar a transmissão no meio da queda não inventa resultado nem perde a equipe da brete.
  await transmissao.reload(); await naBretePublica(transmissao, um);

  // 3. A rede volta: tudo sobe uma vez só, e o narrador e as telas públicas chegam sozinhos à terceira equipe.
  await juradoC1.contexto.setOffline(false); await juradoC1.vazia(); await juradoC1.equipe(tres);
  const gravadas = armadas(C1); assert.equal(gravadas.length, 11); assert.equal(new Set(gravadas.map(({ id }) => id)).size, 11); assert.equal(gravadas.filter(({ is_superseded }) => is_superseded === 1).length, 1);
  const validas = gravadas.filter(({ is_superseded, resultado_binario }) => is_superseded === 0 && resultado_binario !== "REPETICAO"); assert.equal(validas.length, 9);
  const porTentativa = validas.map(({ inscricao_id, competidor_id, numero_tentativa }) => `${inscricao_id}:${competidor_id}:${numero_tentativa}`); assert.equal(new Set(porTentativa).size, 9, "a mesma armada foi contada duas vezes");
  const positivas = codigo => { const { inscricao_id } = ordem(C1).find(item => item.codigo === codigo); return validas.filter(item => item.inscricao_id === inscricao_id && item.resultado_binario === "POSITIVA").length; }; assert.deepEqual([positivas(um), positivas(dois), positivas(tres)], [3, 3, 0]);
  await breteNarrador.getByText(`${tres} · Laçador 1 de 2`, { exact: false }).waitFor({ timeout: 20_000 }); await Promise.all([naBretePublica(transmissao, tres), naBretePublica(telao, tres)]); await capturar(telao, "4-telao-depois"); await capturar(cabine, "4-narrador-depois");

  // 4. As duas voltas terminam juntas e a nuvem recebe exatamente o que as canchas gravaram.
  const terminarC1 = async () => { for (const nome of ["NEGATIVA (2/N)", "POSITIVA (1/P)", "POSITIVA (1/P)"]) { const antes = armadas(C1).length; await juradoC1.lancar(nome); await esperar(() => armadas(C1).length === antes + 1, "armada da C1 no Hub"); await juradoC1.vazia(); } };
  const terminarVp = async () => { while (ordem(VP).some(({ status }) => status === "NA_BRETE")) { const antes = armadas(VP).length; await juradoVp.lancar(antes % 3 === 0 ? "NEGATIVA (2/N)" : "POSITIVA (1/P)"); await esperar(() => armadas(VP).length === antes + 1, "armada da Vaca Parada no Hub"); await juradoVp.vazia(); } };
  await Promise.all([terminarC1(), terminarVp()]);
  await Promise.all([transmissao, transmissaoVp].map(pagina => pagina.getByText("Volta encerrada na cancha. Aguardando homologação").waitFor({ timeout: 30_000 }))); await telao.getByRole("heading", { name: "Volta encerrada na cancha" }).waitFor({ timeout: 20_000 }); await capturar(transmissao, "5-transmissao-fim");
  assert.equal(armadas(VP).filter(({ is_superseded }) => is_superseded === 0).length, 15);
  for (const cancha of [C1, VP]) { await esperar(() => armadas(cancha, "nuvem").length === armadas(cancha).length, "as armadas chegarem à nuvem", 45_000); assert.deepEqual(armadas(cancha, "nuvem"), armadas(cancha)); }

  // 5. Tela pública não recebe dado pessoal, nome protegido nem coisa da outra cancha: vale para cada resposta e cada mensagem ao vivo.
  const segredos = consultar("hub", "select cpf, telefone_whatsapp as telefone, data_nascimento as nascimento, responsavel_legal_cpf as responsavel, responsavel_legal_nome as nome_responsavel from competidores").flatMap(item => Object.values(item)).filter(Boolean); assert.ok(segredos.length > 60);
  let conferidos = 0;
  for (const [cancha, textos, alheios] of [["C1", await Promise.all(publico.C1), [VP, VACA, ...criancas, "Prendinha"]], ["VP", await Promise.all(publico.VP), [C1, DUPLA, um, dois, tres, "Protegido"]]]) {
    assert.ok(textos.length > 10, `poucas mensagens públicas em ${cancha}`); assert.ok(textos.some(texto => texto.includes(cancha === "C1" ? "Protegido S. C." : "Prendinha S. R.")), `nome mascarado ausente em ${cancha}`); conferidos += textos.length;
    for (const texto of textos) {
      for (const campo of [...PRIVADOS, "responsavel_legal_nome"]) assert.ok(!texto.includes(`"${campo}"`), `campo ${campo} em tela pública`);
      assert.ok(!segredos.some(valor => texto.includes(valor)), "dado pessoal em tela pública"); assert.ok(!texto.includes(PROTEGIDO) && !texto.includes(CRIANCA), "nome protegido em tela pública");
      for (const alheio of alheios) assert.ok(!texto.includes(alheio), `a tela pública da ${cancha} recebeu dado da outra cancha: ${alheio}`);
    }
  }
  assert.deepEqual(ambiente.errosPagina, []);
  console.log(`Operação simultânea: duas canchas, dois jurados, narrador, telão e transmissões juntos; dez armadas sem rede com F5 e um desfazer, 11 gravadas sem repetição, nuvem idêntica; ${conferidos} mensagens públicas sem dado pessoal nem vazamento entre canchas.`);
} catch (erro) { await ambiente.falhou(); throw erro; } finally { await ambiente.fechar(); }
