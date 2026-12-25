import assert from "node:assert/strict";
import { montarAmbiente, PINS, RODEIO, TENANT } from "./ambiente.mjs";
import { LACADORES, ligarGestaoCtg, NA_CONTA, NOVATO, NOVO, PARCEIRO } from "./gestaoctg-local.mjs";

// Quem já tem cadastro no GestãoCTG não digita de novo: o CTG nasce preenchido, o patrão libera os laçadores dos dois lados e o balcão do parque inscreve um deles. Quando ele retira a autorização, a cópia some da nuvem e do parque. Nuvem, Hub e web reais.
const gestaoctg = await ligarGestaoCtg(), { local } = gestaoctg;
let ambiente;
try {
  ambiente = await montarAmbiente("gestaoctg", { nuvem: { GESTAOCTG_URL: gestaoctg.url, GESTAOCTG_SECRET: gestaoctg.segredo } });
  const { origemNuvem, origemWeb, consultar, capturar, semRolagemLateral, esperar } = ambiente, recebido = [], SENHA_ADM = "galpao-de-madeira";
  const novaPagina = async opcoes => { const pagina = await (await ambiente.novoAparelho({ viewport: { width: 1280, height: 900 }, ...opcoes })).newPage(); pagina.on("response", resposta => { if (resposta.url().startsWith(origemNuvem) && resposta.status() !== 204) recebido.push(resposta.text().catch(() => "")); }); return pagina; };
  const campo = (nome, escopo) => escopo.getByLabel(nome, { exact: true }), botao = (nome, escopo) => escopo.getByRole("button", { name: nome, exact: true });
  const recado = (texto, pagina) => pagina.getByRole("status").getByText(texto, { exact: false }).waitFor();
  const quadro = qual => consultar(qual, "select nome, cpf, data_nascimento, genero from lacadores_entidade where tenant_id = ? order by nome", TENANT);
  const emOrdem = pessoas => pessoas.filter(({ cpf }) => cpf).toSorted((a, b) => a.nome < b.nome ? -1 : 1), [percival, dorvalina] = LACADORES, FALTA_LA = "O patrão deste CTG ainda não autorizou o Gestão Campeira no GestãoCTG.";
  gestaoctg.autorizar(NOVO, false); gestaoctg.autorizar(PARCEIRO, false);

  const adm = await novaPagina(); await adm.goto(await ambiente.liberarAdministracao("Ana da Administração", "adm@exemplo.com.br"));
  await campo("Senha nova", adm).fill(SENHA_ADM); await botao("Gravar a senha e entrar", adm).click(); await adm.getByRole("heading", { name: "CTGs no sistema" }).waitFor();

  // CTG novo: com o outro sistema fora do ar a tela diz o que houve e o formulário continua livre. Depois, o CNPJ traz o cadastro.
  await botao("Novo CTG", adm).click(); const busca = adm.getByRole("search", { name: "Procurar no GestãoCTG" }), achados = adm.getByRole("list", { name: "CTGs encontrados" }), procurado = "CNPJ do CTG ou e-mail do patrão";
  await botao("Procurar", busca).click(); await recado("Digite o CNPJ do CTG ou o e-mail do patrão.", adm);
  await campo(procurado, busca).fill("11.222.333/0001-82"); await botao("Procurar", busca).click(); await recado("Confira o CNPJ ou o e-mail digitado.", adm);
  await campo(procurado, busca).fill(NOVO.cnpj);
  if (local) { local.fora = true; await botao("Procurar", busca).click(); await recado("O GestãoCTG não conseguiu responder (HTTP 502).", adm); await capturar(adm, "1-fora-do-ar"); assert.equal(await campo("Nome do CTG", adm).isEnabled(), true); local.fora = false; }
  // Sem a autorização do patrão, o CTG aparece mas os patrões não, e a tela diz por quê em vez de parecer que ele não tem nenhum.
  await botao("Procurar", busca).click(); await botao(`Usar este cadastro: ${NOVO.nome}`, adm).waitFor(); await achados.getByText(FALTA_LA, { exact: false }).waitFor(); assert.equal(await achados.getByText(NOVO.patroes[0].nome, { exact: false }).count(), 0); await capturar(adm, "2-encontrado-sem-autorizacao");
  await botao(`Usar este cadastro: ${NOVO.nome}`, adm).click(); await adm.getByRole("note").getByText(FALTA_LA, { exact: false }).waitFor(); assert.equal(await campo("Nome do patrão", adm).inputValue(), ""); await capturar(adm, "2-preenchido-sem-patrao");
  gestaoctg.autorizar(NOVO, true); await botao("Não ligar", adm).click(); await campo(procurado, busca).fill(NOVO.cnpj); await botao("Procurar", busca).click(); await achados.getByText(NOVO.patroes[0].nome, { exact: false }).waitFor(); assert.equal(await achados.getByText(FALTA_LA, { exact: false }).count(), 0); await capturar(adm, "2-encontrado"); await botao(`Usar este cadastro: ${NOVO.nome}`, adm).click();
  assert.deepEqual(await Promise.all(["Nome do CTG", "Identificador", "CNPJ (opcional)", "Cidade"].map(nome => campo(nome, adm).inputValue())), [NOVO.nome, "ctg-porteira-do-rincao", NOVO.cnpj, NOVO.cidade]);
  // Com dois patrões do lado de lá, quem cadastra escolhe qual recebe o convite.
  await adm.getByRole("group", { name: "Patrões no GestãoCTG" }).getByRole("button", { name: NOVO.patroes[1].nome }).click(); assert.equal(await campo("E-mail do patrão", adm).inputValue(), NOVO.patroes[1].email);
  await capturar(adm, "3-preenchido"); await adm.setViewportSize({ width: 390, height: 844 }); await capturar(adm, "4-celular-preenchido"); await semRolagemLateral(adm, "CTG trazido, no celular"); await adm.setViewportSize({ width: 1280, height: 900 });
  await botao("Cadastrar e gerar o convite", adm).click(); const convite = adm.getByRole("group", { name: `Link de ${NOVO.patroes[1].nome}` }); await convite.waitFor(); await botao("Já mandei", convite).click();
  const parte = adm.getByRole("region", { name: "GestãoCTG", exact: true }); await parte.getByText("O patrão ainda não pediu os laçadores de lá.", { exact: false }).waitFor(); await capturar(adm, "5-ficha-ligada");
  assert.equal(consultar("nuvem", "select l.ctg_nome from ligacoes_gestaoctg l join tenants t on t.id = l.tenant_id where t.cnpj = '11222333000181'")[0].ctg_nome, NOVO.nome); await botao("← Voltar aos CTGs", adm).click();

  // CTG que já estava aqui: ligar pede motivo, e a busca avisa quando o de lá já é de outro.
  await adm.getByRole("button", { name: /Sentinela das Missões/ }).click(); await botao("Ligar ao GestãoCTG…", parte).click();
  await campo(procurado, parte).fill(NOVO.cnpj); await botao("Procurar", parte).click(); await parte.getByText("Já está ligado a", { exact: false }).waitFor(); assert.equal(await botao(`Escolher: ${NOVO.nome}`, parte).count(), 0);
  await campo(procurado, parte).fill(PARCEIRO.patroes[0].email); await botao("Procurar", parte).click(); await botao(`Escolher: ${PARCEIRO.nome}`, parte).click(); await parte.getByText(FALTA_LA, { exact: false }).waitFor();
  await botao(`Ligar a ${PARCEIRO.nome}`, parte).click(); await parte.locator('[data-erro="motivo"]').waitFor(); await campo("Motivo da ligação", parte).fill("O CTG pediu para aproveitar o cadastro"); await capturar(adm, "6-ligar"); await botao(`Ligar a ${PARCEIRO.nome}`, parte).click();
  await recado(`Ligado a ${PARCEIRO.nome} no GestãoCTG.`, adm); assert.deepEqual(quadro("nuvem"), [], "ligar não pode trazer ninguém: quem decide é o patrão");

  // O patrão, no celular, libera os laçadores. A tela mostra quantos vieram e quem ficou de fora, sem nomes.
  const celular = await novaPagina({ viewport: { width: 390, height: 844 } }); await celular.goto(`${origemWeb}/painel`); await celular.getByRole("link", { name: /^Meu CTG/ }).click();
  const entrada = celular.waitForResponse(item => item.url() === `${origemNuvem}/api/v1/auth/login` && item.request().method() === "POST");
  await campo("E-mail", celular).fill("patrao@sentinela.com.br"); await campo("Senha", celular).fill("campeira123"); await botao("Entrar", celular).click(); const { token } = await (await entrada).json();
  const lacadores = celular.getByRole("region", { name: "Laçadores do GestãoCTG" }); await lacadores.getByText("Só a equipe do balcão deste CTG enxerga", { exact: false }).waitFor(); await capturar(celular, "7-celular-meu-ctg"); await semRolagemLateral(celular, "Meu CTG");
  // Pediu aqui sem ter autorizado lá: nada vem, e a tela explica onde autorizar. Só depois de ele apertar de novo é que o sistema volta a perguntar.
  const falta = lacadores.getByText("Falta a autorização do patrão no GestãoCTG.", { exact: true }), repetir = botao("Já autorizei, buscar de novo", lacadores);
  await botao("Trazer os laçadores", lacadores).click(); await falta.waitFor(); await capturar(celular, "8-celular-falta-autorizar"); await semRolagemLateral(celular, "falta autorizar"); assert.deepEqual(quadro("nuvem"), []);
  await parte.getByText("falta autorizar o Gestão Campeira no GestãoCTG", { exact: false }).waitFor({ timeout: 25_000 });
  await repetir.click(); await repetir.and(celular.locator(":enabled")).waitFor(); await falta.waitFor(); gestaoctg.autorizar(PARCEIRO, true);
  await repetir.click(); await lacadores.getByText("2 laçadores", { exact: true }).waitFor(); await falta.waitFor({ state: "detached" }); await lacadores.getByText("Uma pessoa ficou de fora", { exact: false }).waitFor(); await lacadores.getByText("3 laçadores para preencher à mão", { exact: true }).waitFor(); assert.equal(await lacadores.locator(".alerta").count(), 0, "preencher à mão não é erro"); await capturar(celular, "8-celular-trazidos"); await semRolagemLateral(celular, "laçadores trazidos");
  assert.deepEqual(quadro("nuvem"), emOrdem(LACADORES));
  if (local) {
    // Cair do lado de lá não apaga o que já veio. Quando volta, entra quem é novo.
    local.fora = true; await botao("Atualizar agora", lacadores).click(); await lacadores.getByText("Continua valendo a lista anterior.", { exact: false }).waitFor(); await capturar(celular, "9-celular-falha"); assert.equal(quadro("nuvem").length, 2);
    local.fora = false; local.lacadores = [...LACADORES, ...NA_CONTA, NOVATO]; await botao("Atualizar agora", lacadores).click(); await lacadores.getByText("3 laçadores", { exact: true }).waitFor(); await lacadores.locator(".alerta").waitFor({ state: "detached" });
  }
  const trazidos = emOrdem(local ? [...LACADORES, NOVATO] : LACADORES); assert.deepEqual(quadro("nuvem"), trazidos);

  // No parque, sem internet no caminho: a lista foi junto com o rodeio, e a secretária acha a pessoa pelo nome.
  await ambiente.iniciarRodeio(token); assert.deepEqual(quadro("hub"), trazidos);
  const balcao = await (await ambiente.novoAparelho({ viewport: { width: 1366, height: 768 } })).newPage(), { keyboard: teclado } = balcao;
  await balcao.goto(`${origemWeb}/secretaria?rodeio=${RODEIO}`); await balcao.getByLabel("PIN da secretaria").fill(PINS.SECRETARIA); await teclado.press("Enter"); await balcao.getByLabel("Dinheiro na gaveta para troco").fill("100"); await teclado.press("Enter");
  const prova = balcao.getByRole("combobox", { name: "Modalidade", exact: true }), pessoa = balcao.getByLabel("CPF ou nome do laçador"), recebidas = balcao.getByRole("region", { name: "Últimas recebidas" });
  await balcao.getByLabel("Código Pré-Fila (4 dígitos)").waitFor(); await prova.focus(); await teclado.type("Tiro"); await teclado.press("Enter");
  const opcao = quem => balcao.getByRole("option", { name: new RegExp(quem.nome, "u") });
  await pessoa.fill("dorvalina"); await opcao(dorvalina).getByText("quadro social do CTG", { exact: false }).waitFor(); await capturar(balcao, "10-balcao-achou"); await pessoa.fill("percival"); await opcao(percival).waitFor(); await teclado.press("Enter");
  await balcao.getByText("Do quadro social do CTG", { exact: true }).waitFor(); assert.equal(await campo("Nome completo", balcao).inputValue(), percival.nome); await capturar(balcao, "11-balcao-preenchido");
  assert.equal(await balcao.getByLabel("É menor de 18 anos").count(), 0, "a data de nascimento já veio"); const receber = balcao.getByRole("group", { name: "Pagamento" }); await receber.getByText("R$ 120,00", { exact: true }).waitFor();
  await teclado.press("1"); await teclado.press("F2"); await recebidas.getByText("SEC-0001", { exact: true }).waitFor();
  const cadastrado = qual => consultar(qual, "select nome, cpf, data_nascimento, genero from competidores where cpf = ?", percival.cpf); assert.deepEqual(cadastrado("hub"), [percival]);
  // Já inscrito, ele aparece uma vez só, com o cadastro daqui. E a inscrição sobe para a nuvem.
  await prova.focus(); await teclado.type("Tiro"); await teclado.press("Enter"); await pessoa.fill("percival"); await opcao(percival).waitFor(); assert.equal(await balcao.getByRole("listbox", { name: "Pessoas encontradas" }).getByRole("option").count(), 1); assert.equal(await balcao.getByText("quadro social do CTG", { exact: false }).count(), 0); await capturar(balcao, "12-balcao-ja-cadastrado");
  await esperar(() => cadastrado("nuvem").length === 1, "inscrição de quem veio do quadro social na nuvem");

  // O patrão retira a autorização no GestãoCTG no meio do rodeio: a consulta seguinte é recusada, a cópia some da nuvem e, em seguida, do computador do parque. Quem já foi inscrito fica.
  gestaoctg.autorizar(PARCEIRO, false); await botao("Atualizar agora", lacadores).click(); await falta.waitFor(); await capturar(celular, "13-celular-retirada");
  assert.deepEqual(quadro("nuvem"), []); await esperar(() => quadro("hub").length === 0, "cópia do quadro social apagada do computador do parque");
  assert.deepEqual([cadastrado("nuvem").length, cadastrado("hub").length], [1, 1]); await pessoa.fill("dorvalina"); await balcao.getByText("Ninguém com esse nome.", { exact: false }).waitFor(); await capturar(balcao, "13-balcao-sem-quadro"); await pessoa.fill("");
  // Autorizou de novo: volta a vir, e é só com o pedido dele.
  gestaoctg.autorizar(PARCEIRO, true); await repetir.click(); await botao("Atualizar agora", lacadores).waitFor(); assert.deepEqual(quadro("nuvem"), trazidos);

  // Parar daqui também apaga a cópia da nuvem.
  await botao("Parar de trazer…", lacadores).click(); await botao("Parar e apagar daqui", lacadores).click(); await lacadores.locator('[data-erro="motivo"]').waitFor(); await campo("Motivo", lacadores).fill("A patronagem decidiu digitar no balcão"); await capturar(celular, "14-celular-parar"); await semRolagemLateral(celular, "parar de trazer");
  await botao("Parar e apagar daqui", lacadores).click(); await recado("Laçadores do GestãoCTG apagados deste sistema.", celular); await botao("Trazer os laçadores", lacadores).waitFor();
  assert.deepEqual([quadro("nuvem").length, quadro("hub").length, cadastrado("nuvem").length], [0, 0, 1]);

  // A administração desfaz a ligação, com motivo, e o histórico conta tudo sem guardar nome nem CPF de laçador.
  await parte.getByText("O patrão ainda não pediu os laçadores de lá.", { exact: false }).waitFor({ timeout: 25_000 }); await botao("Desligar do GestãoCTG…", parte).click(); await campo("Motivo do desligamento", parte).fill("Teste encerrado"); await botao("Desligar", parte).click(); await recado("Desligado do GestãoCTG.", adm); await botao("Ligar ao GestãoCTG…", parte).waitFor();
  const historico = adm.getByRole("region", { name: "Histórico" }); await historico.getByText("A patronagem decidiu digitar no balcão", { exact: false }).waitFor(); await capturar(adm, "15-historico");
  const auditoria = JSON.stringify(consultar("nuvem", "select * from auditoria_entidades")), naTela = (await Promise.all(recebido)).join("\n"); assert.ok(naTela.length > 3_000);
  for (const { nome, cpf } of [...trazidos, ...NA_CONTA]) for (const dado of [nome, cpf]) { assert.equal(auditoria.includes(dado), false, "laçador na auditoria"); assert.equal(naTela.includes(dado), false, "a nuvem mostrou laçador a um navegador"); }
  assert.equal(naTela.includes(gestaoctg.segredo), false, "a senha da ligação chegou ao navegador");
  for (const { nome, cpf } of NA_CONTA) for (const qual of ["nuvem", "hub"]) for (const tabela of ["lacadores_entidade", "competidores"]) assert.equal(consultar(qual, `select 1 from ${tabela} where cpf = ? or nome = ?`, cpf, nome).length, 0, `${nome} em ${tabela} (${qual})`);
  assert.deepEqual(ambiente.errosPagina, []);
  console.log(`Ligação com o GestãoCTG validada do cadastro ao balcão, com ${local ? "servidor local que segue o protocolo" : "o GestãoCTG de verdade"}.`);
} catch (erro) { await ambiente?.falhou(); throw erro; } finally { await ambiente?.fechar(); await gestaoctg.fechar(); }
