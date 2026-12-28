import assert from "node:assert/strict";
import { v7 } from "uuid";
import { C1, DUELO, INDIVIDUAL, PINS, RODEIO, VP, montarAmbiente } from "./ambiente.mjs";

// Painel do rodeio com nuvem, Hub e web reais: do sorteio ao encerramento, passando por W.O., divergência, revisão, finais, racha, premiação e pagamento.
const ambiente = await montarAmbiente("painel", { preparar: db => {
  const regras = JSON.parse(db.prepare("select config_regras_json as regras from modalidades where id = ?").get(INDIVIDUAL).regras);
  Object.assign(regras, { armadas_por_volta: 2, voltas_classificatorias: 1, forcas: [{ nome: "A", min_armadas: 2, max_armadas: 2 }, { nome: "B", min_armadas: 1, max_armadas: 1 }] });
  db.prepare("update modalidades set intervalo_minimo_descanso = 0, config_regras_json = ? where id = ?").run(JSON.stringify(regras), INDIVIDUAL);
  // A demonstração traz quatro equipes nesta prova; a quinta entra aqui para caber cada situação da conferência.
  const copiar = (tabela, linha) => { const colunas = Object.keys(linha); db.prepare(`insert into ${tabela} (${colunas.join(", ")}) values (${colunas.map(() => "?").join(", ")})`).run(...Object.values(linha)); };
  const [modelo] = db.prepare("select * from inscricoes where modalidade_id = ? limit 1").all(INDIVIDUAL), quinta = v7(); copiar("inscricoes", { ...modelo, id: quinta, client_mutation_id: v7(), codigo_formacao: "ON-0099", nome_equipe: "Quinta" });
  const [livre] = db.prepare("select competidor_id as id from inscricao_membros where inscricao_id in (select id from inscricoes where modalidade_id = ?) limit 1").all(DUELO); copiar("inscricao_membros", { id: v7(), inscricao_id: quinta, competidor_id: livre.id, ordem_na_equipe: 1 });
  db.prepare("update inscricoes set status_pagamento = 'PAGO' where modalidade_id = ?").run(INDIVIDUAL);
} });
try {
  const { origemHub, origemWeb, consultar, capturar, semRolagemLateral, esperar, noHub } = ambiente;
  await ambiente.iniciarRodeio();
  const painelEm = `${origemWeb}/painel/rodeio?rodeio=${RODEIO}`, PROVA = "Tiro de Laço Individual";
  /** Entra pelo PIN e devolve a sessão que o Hub emitiu. O Hub aceita poucas entradas por minuto: esperar faz parte. */
  async function entrar(pagina, pin, botao, campo) {
    for (let tentativa = 0; ; tentativa += 1) {
      const resposta = pagina.waitForResponse(item => item.url() === `${origemHub}/api/v1/auth/login-pin` && item.request().method() === "POST");
      await pagina.getByLabel(campo).fill(pin); await pagina.getByRole("button", { name: botao }).click();
      const recebida = await resposta;
      if (recebida.status() !== 429) return recebida.ok() ? (await recebida.json()).token : null;
      assert.ok(tentativa < 8, "o limite de entradas não liberou"); await pagina.waitForTimeout(10_000);
    }
  }
  const abrirPainel = (pagina, pin) => entrar(pagina, pin, /^(Abrir o painel|Continuar)$/, "Seu PIN");
  const mesa = await (await ambiente.novoAparelho({ viewport: { width: 1280, height: 900 } })).newPage();
  const recado = (pagina, texto) => pagina.getByRole("status").getByText(texto, { exact: false }).waitFor();
  const assinar = async (escopo, botao, motivo, pin) => { await escopo.getByLabel("Motivo", { exact: true }).fill(motivo); if (pin) await escopo.getByLabel("Seu PIN").fill(pin); await escopo.getByRole("button", { name: botao, exact: true }).click(); };

  // Quem não é da comissão não entra.
  await mesa.goto(painelEm); await abrirPainel(mesa, PINS.SECRETARIA); await mesa.getByRole("alert").getByText("Este PIN não tem acesso ao painel.", { exact: false }).waitFor();
  const diretor = await abrirPainel(mesa, PINS.DIRETOR), juiz = await ambiente.entrarNoHub(PINS.JUIZ);
  const prova = mesa.getByRole("listitem").filter({ has: mesa.getByRole("heading", { name: PROVA, level: 3 }) });
  await prova.getByText("5 equipes. Falta sortear a ordem de chamada.").waitFor(); await capturar(mesa, "1-provas"); await semRolagemLateral(mesa, "provas");

  // Porteira com motivo, sem PIN; motivo curto não passa.
  await mesa.getByRole("button", { name: `Fechar a porteira de ${PROVA}` }).click(); const porteira = prova.locator(".porteira-prova");
  await porteira.getByLabel("Motivo", { exact: true }).fill("curto"); assert.equal(await porteira.getByRole("button", { name: "Fechar a porteira", exact: true }).isDisabled(), true);
  await assinar(porteira, "Fechar a porteira", "Prazo de inscrição encerrado"); await recado(mesa, "porteira fechada"); await prova.getByText("Porteira fechada").waitFor();

  // Sorteio só com confirmação.
  await mesa.getByRole("button", { name: `Sortear a ordem de ${PROVA}` }).click();
  const sorteio = mesa.getByRole("group", { name: `Confirmar o sorteio de ${PROVA}` }); await sorteio.getByText("não pode ser refeito", { exact: false }).waitFor(); await capturar(mesa, "2-sorteio");
  await sorteio.getByLabel("Cancha").selectOption(C1); await sorteio.getByRole("button", { name: "Sortear agora" }).click(); await recado(mesa, "ordem sorteada com 5 equipes");
  await mesa.getByRole("region", { name: "Canchas" }).getByText("0 de 5 equipes").waitFor();

  const ordem = () => consultar("hub", "select o.inscricao_id, o.volta_id, o.competidor_atual_id, o.status, o.posicao, i.codigo_formacao as codigo, v.status as volta from ordem_chamada o join inscricoes i on i.id = o.inscricao_id join voltas_baterias v on v.id = o.volta_id where i.modalidade_id = ? and v.status = 'EM_ANDAMENTO' order by o.posicao", INDIVIDUAL);
  const alvoDe = ({ volta_id, inscricao_id }) => ({ volta_id, inscricao_id }), daNarracao = () => ({ client_mutation_id: v7(), device_id: "narrador-e2e" });
  // Quando uma equipe termina, a seguinte já entra na brete.
  const chamar = async () => { const agora = ordem().find(({ status }) => status === "NA_BRETE"); if (agora) return agora; const alvo = ordem().find(({ status }) => status === "AGUARDANDO"); await noHub(`/canchas/${C1}/chamar-proximo`, { token: diretor, dados: { ...daNarracao(), esperada: alvoDe(alvo) } }); return ordem().find(({ inscricao_id }) => inscricao_id === alvo.inscricao_id); };
  const lancar = (item, numero_tentativa, resultado_binario) => noHub(`/canchas/${C1}/julgamentos`, { token: juiz, dados: { client_mutation_id: v7(), volta_id: item.volta_id, inscricao_id: item.inscricao_id, competidor_id: item.competidor_atual_id, numero_tentativa, resultado_binario, device_id: "tablet-e2e", occurred_at: new Date().toISOString() } });
  const jogar = async (...resultados) => { const item = await chamar(); for (const [indice, resultado] of resultados.entries()) await lancar(item, indice + 1, resultado); return item; };
  const pular = async item => noHub(`/canchas/${C1}/pular`, { token: diretor, dados: { ...daNarracao(), ...alvoDe(item), motivo: "Não se apresentou na brete" } });

  // Duas equipes para a Força A, uma para a B, uma pulada e uma com lançamentos que não batem.
  const [a1, a2, b1] = [await jogar("POSITIVA", "POSITIVA"), await jogar("POSITIVA", "POSITIVA"), await jogar("POSITIVA", "NEGATIVA")];
  const pulada = await chamar(); await pular(pulada);
  const divergente = await jogar("NEGATIVA", "POSITIVA"); assert.equal((await lancar(divergente, 2, "NEGATIVA")).conflito, true);
  await prova.getByText("A comissão precisa decidir: 1 armada com resultado divergente e 1 equipe pulada.", { exact: false }).waitFor(); await capturar(mesa, "3-decisoes");
  await prova.getByRole("button", { name: /^Conferir/ }).click();
  await mesa.getByText("A homologação esportiva é soberana da Comissão Julgadora.", { exact: false }).waitFor();
  const puladas = mesa.getByRole("region", { name: "Equipes puladas" }); await puladas.getByText("Não se apresentou na brete", { exact: false }).waitFor(); await capturar(mesa, "4-conferencia"); await semRolagemLateral(mesa, "conferência");
  assert.equal(await mesa.getByRole("button", { name: "Homologar a volta" }).count(), 0);

  // Chamar de novo devolve a equipe à cancha; se ela não vier outra vez, a comissão assina o W.O. PIN errado não grava nada.
  await puladas.getByRole("button", { name: `Chamar de novo ${pulada.codigo}` }).click(); await assinar(puladas, "Chamar de novo", "Equipe se apresentou ao narrador"); await recado(mesa, "foi direto para a brete");
  await pular(pulada); await puladas.getByRole("button", { name: `Assinar W.O. de ${pulada.codigo}` }).click();
  await assinar(puladas, "Assinar o W.O.", "Chamada três vezes, não se apresentou", "999999"); await puladas.getByRole("alert").getByText("PIN inválido", { exact: false }).waitFor();
  assert.equal(await puladas.getByLabel("Seu PIN").inputValue(), ""); assert.equal(await puladas.getByLabel("Motivo", { exact: true }).inputValue(), "Chamada três vezes, não se apresentou"); await capturar(mesa, "5-wo");
  await puladas.getByLabel("Seu PIN").fill(PINS.DIRETOR); await puladas.getByRole("button", { name: "Assinar o W.O." }).click(); await recado(mesa, `W.O. de ${pulada.codigo} assinado`); await puladas.waitFor({ state: "detached" });

  // Recarregar pede o PIN outra vez e volta ao mesmo lugar. Quem segue é o juiz chefe.
  await mesa.reload(); await abrirPainel(mesa, PINS.JUIZ_CHEFE); await mesa.getByRole("heading", { name: `${PROVA}: 1ª volta classificatória` }).waitFor();
  assert.deepEqual(await mesa.getByRole("navigation", { name: "Áreas do painel" }).getByRole("button").allTextContents(), ["Provas", "Jurados", "Prêmios"]);
  const [laçador] = consultar("hub", "select nome from competidores where id = ?", divergente.competidor_atual_id);
  await mesa.getByRole("region", { name: "Resultados divergentes" }).getByRole("button", { name: `Decidir a armada 2 de ${laçador.nome}` }).click();
  const revisao = mesa.locator(".linha-revisao"); await revisao.getByText("Chegou diferente:", { exact: false }).waitFor(); await capturar(mesa, "6-divergencia");
  await revisao.getByLabel("POSITIVA", { exact: true }).check(); await assinar(revisao, "Assinar a decisão", "Vídeo da armada confirma a positiva", PINS.JUIZ_CHEFE); await recado(mesa, "vale POSITIVA");

  // Revisão de armada comum: repetir o mesmo resultado não é revisão; corrigir muda a contagem, e corrigir de volta também fica registrado.
  const [nomeB] = consultar("hub", "select nome from competidores where id = ?", b1.competidor_atual_id), linhaB = mesa.getByRole("row").filter({ has: mesa.getByRole("rowheader").getByText(b1.codigo, { exact: true }) });
  const revisar = async (de, para) => { await mesa.getByRole("button", { name: `Revisar armada 2 de ${nomeB.nome}, ${de}` }).click(); await revisao.getByLabel(para, { exact: true }).check(); await assinar(revisao, "Assinar a revisão", "Comissão conferiu o vídeo da armada", PINS.JUIZ_CHEFE); await recado(mesa, `vale ${para}`); };
  await mesa.getByRole("button", { name: `Revisar armada 2 de ${nomeB.nome}, NEGATIVA` }).click(); await revisao.getByLabel("NEGATIVA", { exact: true }).check(); await revisao.getByText("A armada já está com este resultado.").waitFor(); await revisao.getByRole("button", { name: "Voltar" }).click();
  await revisar("NEGATIVA", "POSITIVA"); await linhaB.getByRole("cell", { name: "Força A" }).waitFor();

  // Conferência marcada e resultado mudando em seguida: a marca cai e a tela avisa.
  const homologar = mesa.getByRole("region", { name: "Homologação" }); await homologar.getByText("Final da Força A com 3 equipes.").waitFor();
  await homologar.getByLabel("Conferi os resultados desta volta").check(); await revisar("POSITIVA", "NEGATIVA");
  await homologar.getByText("Os resultados mudaram depois da sua conferência.", { exact: false }).waitFor(); assert.equal(await homologar.getByLabel("Conferi os resultados desta volta").isChecked(), false);
  await homologar.getByText("Final da Força A com 2 equipes.").waitFor(); await homologar.getByText("Final da Força B com 2 equipes.").waitFor();
  await homologar.getByLabel("Conferi os resultados desta volta").check(); await homologar.getByText("Confirme as equipes que ficam fora das finais.").waitFor(); await homologar.getByLabel("Confirmo que esta equipe fica fora das finais").check(); await capturar(mesa, "7-homologar");

  // A resposta se perde depois de o Hub gravar: o mesmo pedido volta sozinho e a volta não é homologada duas vezes.
  const enviados = [], rotaHomologar = /\/voltas\/[^/]+\/homologar$/;
  await mesa.route(rotaHomologar, async rota => { if (rota.request().method() !== "POST") return rota.continue(); enviados.push(rota.request().postDataJSON()); if (enviados.length === 1) { await rota.fetch(); await rota.abort("failed"); } else await rota.continue(); });
  await assinar(homologar, "Homologar a volta", "Resultados conferidos pela comissão", PINS.JUIZ_CHEFE); await recado(mesa, "Finais prontas para o sorteio: Força A, Força B."); await mesa.unroute(rotaHomologar);
  assert.equal(enviados.length, 2); assert.deepEqual(enviados[0], enviados[1]);
  assert.equal(consultar("hub", "select count(*) as total from homologacao_pin where acao = 'HOMOLOGAR_VOLTA'")[0].total, 1);
  await prova.getByText("Quem decide: diretor campeiro.").first().waitFor(); assert.equal(await mesa.getByRole("button", { name: `Sortear a ordem de ${PROVA}` }).count(), 0); await capturar(mesa, "8-finais");

  // Um jurado sai no meio do rodeio: o tablet dele deixa a cancha na hora, o PIN para de valer e só volta quando a comissão devolve.
  const barraDeAreas = mesa.getByRole("navigation", { name: "Áreas do painel" });
  const tablet = await (await ambiente.novoAparelho()).newPage(); await tablet.goto(`${origemWeb}/jurado/${VP}/operacao?rodeio=${RODEIO}`);
  const entrarNoTablet = () => entrar(tablet, PINS.JUIZ_VP, "Consultar cancha", "PIN do jurado"), antigo = await entrarNoTablet(); await tablet.getByRole("heading", { name: "Fila deste aparelho" }).waitFor();
  const [dispensado] = consultar("hub", "select id, nome from usuarios where id = ?", JSON.parse(Buffer.from(antigo.split(".")[1], "base64url").toString()).sub);
  await barraDeAreas.getByRole("button", { name: "Jurados" }).click(); const jurado = mesa.getByRole("listitem").filter({ has: mesa.getByRole("heading", { name: dispensado.nome, level: 3 }) });
  await jurado.getByText("Com acesso").waitFor(); await jurado.getByRole("button", { name: `Tirar o acesso de ${dispensado.nome}` }).click(); await capturar(mesa, "8a-tirar-acesso"); await semRolagemLateral(mesa, "jurados");
  await assinar(jurado, "Tirar o acesso agora", "Deixou a cancha e não volta hoje", "999999"); await jurado.getByRole("alert").getByText("PIN inválido", { exact: false }).waitFor(); assert.equal(consultar("hub", "select ativo from usuarios where id = ?", dispensado.id)[0].ativo, 1);
  await jurado.getByLabel("Seu PIN").fill(PINS.JUIZ_CHEFE); await jurado.getByRole("button", { name: "Tirar o acesso agora" }).click(); await recado(mesa, `${dispensado.nome} está sem acesso`);
  await tablet.getByText("A sessão foi recusada pelo Hub.", { exact: false }).waitFor({ timeout: 5000 }); assert.equal(await entrarNoTablet(), null); await capturar(tablet, "8b-tablet-sem-acesso");
  await jurado.getByText("Deixou a cancha e não volta hoje", { exact: false }).waitFor(); await capturar(mesa, "8c-sem-acesso");
  await esperar(() => consultar("nuvem", "select ativo from usuarios where id = ?", dispensado.id)[0].ativo === 0, "a nuvem receber o corte");
  await jurado.getByRole("button", { name: `Devolver o acesso de ${dispensado.nome}` }).click(); await assinar(jurado, "Devolver o acesso", "Voltou a trabalhar na cancha", PINS.JUIZ_CHEFE); await recado(mesa, `${dispensado.nome} já pode entrar de novo`); await jurado.getByText("Com acesso").waitFor();
  const novo = await entrarNoTablet(); assert.ok(novo && novo !== antigo); await tablet.getByRole("heading", { name: "Fila deste aparelho" }).waitFor(); await tablet.close();
  await barraDeAreas.getByRole("button", { name: "Provas" }).click(); await prova.waitFor();

  // Final da Força A: as duas equipes racham. O pote é digitado por quem assina.
  await mesa.getByRole("button", { name: "Sair" }).click(); await abrirPainel(mesa, PINS.DIRETOR);
  await prova.getByRole("button", { name: `Acordo de racha: ${PROVA}, Final da Força A` }).click();
  await mesa.getByLabel("Valor total a dividir").fill("1000,01"); const racha = mesa.getByRole("region", { name: "Acordo de racha" });
  await racha.getByRole("cell", { name: "R$ 500,01" }).waitFor(); await racha.getByRole("cell", { name: "R$ 500,00" }).waitFor(); await racha.getByLabel(/Todas as finalistas aceitaram/).check(); await capturar(mesa, "9-racha");
  await assinar(racha, "Assinar o acordo", "Acordo entre as finalistas, feito na cancha", PINS.DIRETOR); await recado(mesa, "acordo assinado");

  // Final da Força B: sorteio, disputa, campeã e premiação.
  const finalB = prova.getByRole("listitem").filter({ has: mesa.getByRole("heading", { name: /^Final da Força B/ }) });
  await finalB.getByRole("button", { name: `Sortear a ordem de ${PROVA}` }).click(); await mesa.getByRole("button", { name: "Sortear agora" }).click(); await recado(mesa, "ordem sorteada com 2 equipes");
  const primeira = await chamar(), campea = primeira, vice = ordem().find(({ inscricao_id }) => inscricao_id !== campea.inscricao_id);
  await jogar("POSITIVA", "POSITIVA"); await jogar("NEGATIVA", "NEGATIVA");
  await finalB.getByText("Todas as armadas foram lançadas. Falta conferir e homologar.").waitFor(); await finalB.getByRole("button", { name: /^Conferir/ }).click();
  await homologar.getByText(`Campeã:`, { exact: false }).getByText(campea.codigo, { exact: false }).waitFor(); await homologar.getByLabel("Conferi os resultados desta volta").check(); await capturar(mesa, "10-campea");
  await assinar(homologar, "Homologar a volta", "Final conferida pela comissão", PINS.DIRETOR); await recado(mesa, `Campeã: ${campea.codigo}`);
  await finalB.getByRole("button", { name: /^Assinar a premiação/ }).click();
  const premiacao = mesa.getByRole("region", { name: "Premiação" }); await premiacao.getByLabel(`Colocação de ${vice.codigo}`).selectOption("1"); await premiacao.getByText(`${vice.codigo}: o primeiro lugar é da equipe campeã.`).waitFor();
  assert.equal(await premiacao.getByRole("button", { name: "Assinar a premiação" }).isDisabled(), true);
  // A colocação sugere o valor do cadastro, e quem assina pode trocar.
  await premiacao.getByLabel(`Colocação de ${campea.codigo}`).selectOption("1"); assert.equal(await premiacao.getByLabel(`Prêmio de ${campea.codigo} em reais`).inputValue(), "500,00");
  await premiacao.getByLabel(`Colocação de ${vice.codigo}`).selectOption("2"); await premiacao.getByLabel(`Prêmio de ${vice.codigo} em reais`).fill("0"); await premiacao.getByText("2 equipes, total de R$ 500,00.").waitFor(); await capturar(mesa, "11-premiacao");
  await assinar(premiacao, "Assinar a premiação", "Premiação conferida com a tesouraria", PINS.DIRETOR); await recado(mesa, "premiação assinada para 2 equipes");
  const areas = mesa.getByRole("navigation", { name: "Áreas do painel" }); await areas.getByRole("button", { name: "Prêmios" }).click(); await mesa.getByText("Falta pagar R$ 1.500,01 em 3 prêmios.", { exact: false }).waitFor(); await capturar(mesa, "12-premios");

  // A secretaria paga com o caixa aberto; o painel mostra o que falta.
  const balcao = await (await ambiente.novoAparelho({ viewport: { width: 1280, height: 900 } })).newPage(); await balcao.goto(`${origemWeb}/secretaria?rodeio=${RODEIO}`); await entrar(balcao, PINS.SECRETARIA, "Abrir o balcão", "PIN da secretaria");
  // O Hub demora a abrir o caixa e a pessoa já foi para outra área: a resposta não a tira de lá.
  await balcao.route("**/api/v1/financeiro/caixa/abrir", async rota => { await new Promise(pronto => setTimeout(pronto, 1500)); await rota.continue(); });
  await balcao.getByLabel("Dinheiro na gaveta para troco").fill("2000"); await balcao.getByRole("button", { name: "Abrir caixa" }).click();
  await balcao.getByRole("button", { name: "Prêmios (3)" }).click(); await balcao.getByRole("button", { name: `Pagar o prêmio de ${campea.codigo}` }).click();
  const pagar = balcao.getByRole("button", { name: "Registrar pagamento de R$ 500,00" }); assert.equal(await pagar.isDisabled(), true); await balcao.getByLabel("Dinheiro da gaveta").check(); await capturar(balcao, "13-pagar-premio"); await pagar.click();
  await balcao.getByRole("button", { name: "Prêmios (2)" }).waitFor(); await balcao.getByText("Pago", { exact: true }).waitFor(); await capturar(balcao, "14-premio-pago");
  assert.deepEqual(consultar("hub", "select valor_bruto_centavos as valor, metodo from transacoes_financeiras where tipo = 'PREMIO_PAGO'"), [{ valor: 50000, metodo: "DINHEIRO" }]);
  await mesa.getByText("Falta pagar R$ 1.000,01 em 2 prêmios.", { exact: false }).waitFor();

  // Auditoria: a decisão aparece com o motivo e quem assinou.
  await areas.getByRole("button", { name: "Auditoria" }).click(); await mesa.getByRole("heading", { name: "Premiação assinada" }).waitFor();
  const wo = mesa.getByRole("listitem").filter({ has: mesa.getByRole("heading", { name: "W.O. assinado pela comissão" }) }); await wo.getByText("Chamada três vezes, não se apresentou", { exact: false }).waitFor(); await wo.getByText("Assinado com PIN").waitFor(); await capturar(mesa, "15-auditoria");
  await esperar(async () => { const antigos = mesa.getByRole("button", { name: "Mais antigos" }); if (await antigos.isVisible()) await antigos.click(); return await mesa.getByRole("heading", { name: "Ordem de chamada sorteada" }).count() > 0; }, "o sorteio aparecer na auditoria", 10_000);

  // Sem o Hub, o que está na tela fica marcado como antigo e nada pode ser assinado.
  await areas.getByRole("button", { name: "Provas" }).click(); await ambiente.derrubar("hub"); await mesa.getByRole("alert").getByText("pode estar desatualizado", { exact: false }).waitFor({ timeout: 30_000 }); await capturar(mesa, "16-sem-hub");
  await ambiente.subirHub(); await mesa.getByText("Hub conectado").waitFor({ timeout: 30_000 });

  // Patrão: fechamento, prévia da chuva e encerramento.
  await mesa.getByRole("button", { name: "Sair" }).click(); await abrirPainel(mesa, PINS.PATRAO);
  await areas.getByRole("button", { name: "Fechamento" }).click(); await mesa.getByText("Retrato deste Hub.", { exact: false }).waitFor(); await capturar(mesa, "17-fechamento"); await semRolagemLateral(mesa, "fechamento");
  for (const [botao, nome] of [["Baixar PDF", "fechamento-financeiro.pdf"], ["Baixar CSV para planilha", "fechamento-financeiro.csv"]]) { const arquivo = mesa.waitForEvent("download"); await mesa.getByRole("button", { name: botao }).click(); assert.equal((await arquivo).suggestedFilename(), nome); }
  await areas.getByRole("button", { name: "Encerrar" }).click(); await mesa.getByRole("button", { name: "Ver o que viraria crédito…" }).click(); await mesa.getByText("não poderá ser reaberto", { exact: false }).waitFor(); await capturar(mesa, "18-encerrar-chuva"); await mesa.getByRole("button", { name: "Desistir" }).click();
  const encerramento = mesa.getByRole("region", { name: "Encerrar o rodeio" }); await capturar(mesa, "19-encerrar");
  // Caixa aberto é assunto a resolver ou avisar: quem encerra lê antes de confirmar.
  await encerramento.getByLabel(/quero encerrar o rodeio/i).check(); await assinar(encerramento, "Encerrar o rodeio", "Todas as provas concluídas e premiadas"); await recado(mesa, "Rodeio encerrado."); await mesa.getByText("O rodeio está encerrado.", { exact: false }).waitFor(); await capturar(mesa, "20-encerrado");
  await esperar(() => consultar("nuvem", "select status from rodeios where id = ?", RODEIO)[0].status === "ENCERRADO", "a nuvem receber o encerramento");

  // Celular do diretor: tudo cabe na largura.
  const celular = await (await ambiente.novoAparelho()).newPage(); await celular.goto(painelEm); await abrirPainel(celular, PINS.DIRETOR); await celular.getByRole("heading", { name: PROVA, level: 3 }).waitFor(); await capturar(celular, "21-celular-provas"); await semRolagemLateral(celular, "provas no celular");
  await celular.getByText(/^Voltas já homologadas/).click(); await celular.getByRole("button", { name: `Ver as armadas: ${PROVA}, 1ª volta classificatória` }).click(); await celular.getByText("Os lançamentos ficam só para consulta.", { exact: false }).waitFor(); await capturar(celular, "22-celular-conferencia"); await semRolagemLateral(celular, "conferência no celular");
  assert.equal(await celular.getByRole("button", { name: /^Revisar armada/ }).count(), 0);
  assert.deepEqual([a1, a2].map(({ codigo }) => consultar("hub", "select p.por_acordo_racha as racha from premiacoes_homologadas p join inscricoes i on i.id = p.inscricao_id where i.codigo_formacao = ?", codigo)[0].racha), [1, 1]);
  assert.deepEqual(ambiente.errosPagina, []);
  console.log("Painel do rodeio: sorteio, W.O., divergência, revisão, homologação com resposta perdida, acesso de jurado tirado e devolvido, racha, campeã, premiação, pagamento, auditoria, queda do Hub e encerramento conferidos.");
} catch (erro) { await ambiente.falhou(); throw erro; } finally { await ambiente.fechar(); }
