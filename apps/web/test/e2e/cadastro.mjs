import assert from "node:assert/strict";
import { C1, RODEIO, SLUG as DEMONSTRACAO, montarAmbiente } from "./ambiente.mjs";

// Painel de antes do rodeio com nuvem, Hub e web reais: do rodeio em branco à página pública no ar, com quem pode e quem não pode mexer em cada coisa.
const ambiente = await montarAmbiente("cadastro", { preparar: db => {
  // Na demonstração só o patrão tem senha. O diretor e o juiz chefe entram com a mesma, para conferir o que cada função alcança.
  db.exec("update usuarios set password_hash = (select password_hash from usuarios where role = 'PATRAO') where role in ('DIRETOR_CAMPEIRO', 'JUIZ_CHEFE')");
} });
try {
  const { origemNuvem, origemWeb, consultar, capturar, semRolagemLateral, esperar } = ambiente, endereco = `${origemWeb}/painel/cadastro`, SENHA = "campeira123";
  const recebido = [], contar = (sql, ...valores) => consultar("nuvem", `select count(*) as total from ${sql}`, ...valores)[0].total;
  const daquiA = dias => { const data = new Date(Date.now() + dias * 86_400_000).toISOString().slice(0, 10); return data.split("-").reverse().join("/"); };
  const novaPagina = async opcoes => { const pagina = await (await ambiente.novoAparelho({ viewport: { width: 1280, height: 900 }, ...opcoes })).newPage(); pagina.on("response", resposta => { if (resposta.url().startsWith(origemNuvem) && resposta.status() !== 204) recebido.push(resposta.text().catch(() => "")); }); return pagina; };
  /** O serviço aceita poucas entradas por minuto: esperar faz parte. */
  async function entrar(pagina, email, senha, botao = "Entrar") {
    for (let tentativa = 0; ; tentativa += 1) {
      const resposta = pagina.waitForResponse(item => item.url() === `${origemNuvem}/api/v1/auth/login` && item.request().method() === "POST");
      await pagina.getByLabel("E-mail").fill(email); await pagina.getByLabel("Senha").fill(senha); await pagina.getByRole("button", { name: botao, exact: true }).click();
      const recebida = await resposta;
      if (recebida.status() !== 429) return recebida.ok() ? (await recebida.json()).token : null;
      assert.ok(tentativa < 8, "o limite de entradas não liberou"); await pagina.waitForTimeout(10_000);
    }
  }
  const mesa = await novaPagina({ permissions: ["clipboard-read", "clipboard-write"] });
  const recado = (texto, pagina = mesa) => pagina.getByRole("status").getByText(texto, { exact: false }).waitFor();
  const abas = (pagina = mesa) => pagina.getByRole("navigation", { name: "Áreas do cadastro" }), aba = nome => abas().getByRole("button", { name: nome, exact: true }).click();
  const campo = (nome, escopo = mesa) => escopo.getByLabel(nome, { exact: true }), botao = (nome, escopo = mesa) => escopo.getByRole("button", { name: nome, exact: true });

  // Com internet lenta, a página aparece antes do programa que a faz funcionar. Até ele chegar não há onde digitar: o que alguém escrevesse ali se perderia, sem aviso.
  const semPrograma = await novaPagina({ javaScriptEnabled: false });
  for (const caminho of ["/painel", "/painel/cadastro", "/painel/ctg", "/painel/computadores", "/painel/pre-voo", `/painel/rodeio?rodeio=${RODEIO}`, "/plataforma", "/acesso", `/secretaria?rodeio=${RODEIO}`, `/jurado/${C1}?rodeio=${RODEIO}`, `/jurado/${C1}/operacao?rodeio=${RODEIO}`, `/narrador/${C1}?rodeio=${RODEIO}`, `/r/${DEMONSTRACAO}`]) {
    assert.equal((await semPrograma.goto(`${origemWeb}${caminho}`)).status(), 200, caminho); assert.equal(await semPrograma.locator("form, input, select, textarea").count(), 0, `campo morto em ${caminho}`);
  }
  const lenta = await novaPagina(); await lenta.route(/\.js(\?|$)/, async rota => { await new Promise(resolve => setTimeout(resolve, 1_500)); await rota.continue(); }); await lenta.goto(endereco, { waitUntil: "commit" });
  await entrar(lenta, "patrao@sentinela.com.br", SENHA); await lenta.getByRole("heading", { name: "Rodeios da entidade" }).waitFor(); await lenta.close();

  // A raiz leva às três portas do painel; um link com o rodeio marcado continua marcado.
  await mesa.goto(origemWeb); await mesa.waitForURL(`${origemWeb}/painel`); await mesa.getByRole("heading", { name: "O que você vai fazer?" }).waitFor(); await capturar(mesa, "1-portas");
  await mesa.goto(`${origemWeb}/painel?rodeio=${RODEIO}`); assert.equal(await mesa.getByRole("link", { name: /^Pré-voo no parque/ }).getAttribute("href"), `/painel/pre-voo?rodeio=${RODEIO}`);
  await mesa.goto(`${origemWeb}/painel?rodeio=nada`); await mesa.waitForURL(`${origemWeb}/painel`); await mesa.getByRole("link", { name: /^Preparar o rodeio/ }).click(); await mesa.waitForURL(endereco);

  // Quem não prepara rodeio não entra, mesmo com a senha certa.
  await entrar(mesa, "juiz-chefe@sentinela.com.br", SENHA); await mesa.getByRole("alert").getByText("Este acesso não prepara o rodeio.", { exact: false }).waitFor(); await capturar(mesa, "2-recusa");
  await entrar(mesa, "patrao@sentinela.com.br", SENHA); await mesa.getByRole("heading", { name: "Rodeios da entidade" }).waitFor(); await capturar(mesa, "3-lista"); await semRolagemLateral(mesa, "lista");

  // Rodeio novo: o que falta aparece de uma vez, com o foco no primeiro campo.
  await botao("Novo rodeio").click(); await botao("Criar o rodeio").click(); await mesa.getByRole("alert").getByText(/^Faltam corrigir \d campos\.$/).waitFor();
  assert.equal(await mesa.evaluate(() => document.activeElement?.getAttribute("name")), "nome"); await capturar(mesa, "4-novo-faltas");
  const NOME = "1º Rodeio da Querência de Teste", SLUG = "1-rodeio-da-querencia-de-teste";
  await campo("Nome do rodeio").fill(NOME); assert.equal(await campo("Endereço na internet").inputValue(), SLUG);
  await campo("Parque").fill("Parque da Querência"); await campo("Cidade").fill("São Borja"); await campo("Primeiro dia").fill(daquiA(20)); await campo("Último dia").fill(daquiA(18));
  await botao("Criar o rodeio").click(); await mesa.locator('[data-erro="data_fim"]').waitFor(); await campo("Último dia").fill(daquiA(22)); await capturar(mesa, "5-novo-pronto");
  await botao("Criar o rodeio").click(); await recado(`${NOME} criado.`); await mesa.getByRole("heading", { name: "Preparação" }).waitFor();
  const novo = new URL(mesa.url()).searchParams.get("rodeio"); assert.equal(consultar("nuvem", "select status from rodeios where id = ?", novo)[0].status, "RASCUNHO");
  const passo = nome => mesa.getByRole("listitem").filter({ has: mesa.getByRole("heading", { name: nome }) });
  await passo(/^Canchas/).getByText("Falta", { exact: true }).waitFor(); await mesa.getByText("Cadastre pelo menos uma cancha.").waitFor(); assert.equal(await mesa.getByRole("button", { name: "Abrir as inscrições…" }).count(), 0); await capturar(mesa, "6-preparacao-vazia");

  // Canchas: a resposta se perde depois de gravar, o pedido volta sozinho e a cancha não sai em dobro. Código repetido é recusado com o código escrito, sem perder o que foi digitado.
  await botao("Abrir Canchas").click(); const enviados = [], rotaCanchas = `${origemNuvem}/api/v1/rodeios/${novo}/canchas`;
  await mesa.route(rotaCanchas, async rota => { if (rota.request().method() !== "POST") return rota.continue(); enviados.push(rota.request().postDataJSON()); if (enviados.length === 1) { await rota.fetch(); await rota.abort("failed"); } else await rota.continue(); });
  await campo("Nome").fill("Cancha da Figueira"); await campo("Código").fill("c1"); await botao("Incluir a cancha").click(); await recado("Cancha da Figueira incluída."); await mesa.unroute(rotaCanchas);
  assert.equal(enviados.length, 2); assert.deepEqual(enviados[0], enviados[1]); assert.equal(contar("canchas where rodeio_id = ?", novo), 1);
  await campo("Nome").fill("Raia da vaca parada"); await campo("Código").fill("C1"); await botao("Incluir a cancha").click(); await mesa.getByRole("alert").getByText("Já existe uma cancha com o código C1.").waitFor(); assert.equal(await campo("Nome").inputValue(), "Raia da vaca parada"); await capturar(mesa, "7-cancha-repetida");
  await campo("Código").fill("VP"); await botao("Incluir a cancha").click(); await recado("Raia da vaca parada incluída.");
  await botao("Desativar Raia da vaca parada").click(); await botao("Desativar a cancha").click(); await recado("desativada"); await mesa.getByText("Desativada", { exact: true }).waitFor(); await botao("Reativar Raia da vaca parada").click(); await botao("Reativar a cancha").click(); await recado("reativada"); await capturar(mesa, "8-canchas");

  // Prova pelo modelo do regulamento: chega sem preço, e vender de graça exige confirmação.
  await aba("Provas"); await botao("Incluir prova").click(); await mesa.getByRole("group", { name: "Tipo de prova" }).waitFor(); await capturar(mesa, "9-modelos");
  await botao("Usar o modelo Laço Dupla").click(); await mesa.getByRole("complementary", { name: "O que diz o regulamento" }).waitFor(); await mesa.getByText(/A inscrição fica sem cobrança/).waitFor(); assert.equal(await botao("Incluir a prova").isDisabled(), true);
  await campo("Pela internet, em reais").fill("250,00"); await campo("Na secretaria, em reais").fill("300"); await mesa.getByText(/A inscrição fica sem cobrança/).waitFor({ state: "detached" });
  await campo("Cancha").selectOption({ label: "Cancha da Figueira" }); await capturar(mesa, "10-prova-modelo"); await semRolagemLateral(mesa, "formulário da prova");
  await botao("Incluir a prova").click(); await recado("Laço Dupla incluída.");
  const [dupla] = consultar("nuvem", "select valor_online_centavos as online, valor_balcao_centavos as balcao, tamanho_equipe as tamanho from modalidades where rodeio_id = ?", novo); assert.deepEqual(dupla, { online: 25000, balcao: 30000, tamanho: 2 });

  // Prova em branco, com eliminação direta, regra própria na segunda volta, recompra e categoria só de mulheres.
  await botao("Incluir prova").click(); await botao("Outra prova, em branco").click(); await botao("Incluir a prova").click(); await mesa.getByRole("alert").getByText(/^Faltam corrigir/).waitFor(); await capturar(mesa, "11-prova-faltas");
  await campo("Nome da prova").fill("Eliminatória das Prendas"); await campo("Tamanho da equipe").selectOption("1"); await mesa.getByRole("radio", { name: /^Eliminação direta/ }).check();
  await campo("Voltas classificatórias").fill("3"); await campo("Armadas por volta").fill("2"); await campo("Positivas na volta para seguir").fill("1");
  await botao("Incluir regra própria para uma volta").click(); await campo("Volta").fill("2"); await campo("Positivas para seguir").fill("2");
  await campo("Descanso, em equipes").fill("3"); await botao("Incluir categoria").click(); await campo("Nome da categoria").fill("Prenda"); await campo("Idade mínima").fill("16"); await campo("Quem").selectOption("F");
  await campo("Pela internet, em reais").fill("120"); await campo("Na secretaria, em reais").fill("150"); await mesa.getByRole("checkbox", { name: "Permitir recompra" }).check(); await campo("Valor da recompra, em reais").fill("80"); await campo("1º lugar, em reais").fill("1.500,00"); await capturar(mesa, "12-prova-eliminacao");
  await botao("Incluir a prova").click(); await recado("Eliminatória das Prendas incluída."); await mesa.getByText("Recompra de R$ 80,00", { exact: false }).waitFor(); await mesa.getByText(/Prenda: .*só mulheres/).waitFor(); await capturar(mesa, "13-provas");
  await botao("Excluir Laço Dupla").click(); await campo("Motivo").fill("Cadastrada só para conferir"); await mesa.getByRole("button", { name: "Voltar", exact: true }).click();

  // Mudança não salva segura a pessoa: pelos botões da tela e pelo voltar do navegador.
  await aba("Dados"); await campo("Parque").fill("Parque Novo da Querência"); const saida = mesa.getByRole("dialog", { name: "Há mudanças que não foram salvas" });
  await aba("Canchas"); await saida.waitFor(); await capturar(mesa, "14-mudancas"); await botao("Continuar editando").click(); await saida.waitFor({ state: "detached" }); assert.equal(await campo("Parque").inputValue(), "Parque Novo da Querência");
  await mesa.goBack(); await saida.waitFor(); await botao("Continuar editando").click(); assert.match(mesa.url(), /area=dados/);
  // Outra pessoa grava no meio do caminho: a tela avisa e o serviço não deixa sobrescrever.
  const { token } = await (await fetch(`${origemNuvem}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "diretor@sentinela.com.br", senha: SENHA }) })).json();
  const { rodeio: atual } = await ambiente.naNuvem(`/rodeios/${novo}/configuracao`, { token }), { id: _id, regulamento_base: _r, modelo_cobranca: _m, piso_minimo_centavos: _p, status: _s, updated_at: versao_esperada, ...rodeio } = atual;
  await ambiente.naNuvem(`/rodeios/${novo}/configuracao`, { token, dados: { client_mutation_id: (await import("uuid")).v7(), rodeio: { ...rodeio, cidade: "Itaqui" }, versao_esperada } });
  await mesa.getByRole("alert").getByText("Outra pessoa alterou este cadastro", { exact: false }).waitFor({ timeout: 25_000 }); await botao("Salvar os dados").click(); await mesa.locator(".formulario > .alerta").waitFor(); await capturar(mesa, "15-divergencia");
  assert.equal(consultar("nuvem", "select cidade from rodeios where id = ?", novo)[0].cidade, "Itaqui");
  await botao("Carregar o que está gravado e perder o que digitei").click(); assert.equal(await campo("Cidade").inputValue(), "Itaqui"); await campo("Parque").fill("Parque Novo da Querência"); await botao("Salvar os dados").click(); await recado("Dados do rodeio salvos.");
  await campo("Cidade").fill("Santiago"); await aba("Patrocinadores"); await botao("Sair sem salvar").click(); await mesa.getByRole("heading", { name: "Patrocinadores" }).waitFor();

  // Patrocinador: a imagem é reduzida no aparelho antes de sair.
  await botao("Incluir patrocinador").click(); await campo("Nome da empresa").fill("Selaria Missioneira"); await campo("Cota").selectOption("OURO"); await campo("Valor da cota, em reais").fill("2.000"); await campo("Peso no rodízio, de 1 a 10").fill("3");
  await campo("Logo").setInputFiles({ name: "contrato.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4") }); await mesa.getByText("Escolha um arquivo de imagem PNG, JPG, WebP ou SVG.").waitFor();
  const arte = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect x="100" y="100" width="1400" height="700" rx="80" fill="#7a3b12"/><text x="800" y="520" font-size="180" font-family="Arial" font-weight="700" text-anchor="middle" fill="#fff">SELARIA</text></svg>');
  await campo("Logo").setInputFiles({ name: "logo.svg", mimeType: "image/svg+xml", buffer: arte }); await mesa.getByRole("img", { name: "Logo que vai aparecer" }).waitFor();
  await campo("Banner do telão").setInputFiles({ name: "banner.png", mimeType: "image/png", buffer: await mesa.screenshot() }); await mesa.getByRole("img", { name: "Banner do telão que vai aparecer" }).waitFor(); await capturar(mesa, "16-patrocinador");
  await botao("Incluir o patrocinador").click(); await recado("Selaria Missioneira incluído."); await mesa.getByText("Aparece em: telão, transmissão e página do rodeio.", { exact: false }).waitFor(); await capturar(mesa, "17-patrocinadores");
  const [marca] = consultar("nuvem", "select substr(logo_url, 1, 11) as tipo, length(logo_url) as logo, length(banner_telao_url) as banner from patrocinadores_midia where rodeio_id = ?", novo); assert.equal(marca.tipo, "data:image/"); assert.ok(marca.logo < 120_000 && marca.banner < 260_000 && marca.banner > 1000, JSON.stringify(marca));
  await botao("Alterar Selaria Missioneira").click(); await botao("Retirar logo").click(); await botao("Salvar o patrocinador").click(); await recado("Selaria Missioneira salvo."); assert.deepEqual(consultar("nuvem", "select logo_url = '' as sem_logo, banner_telao_url is null as sem_banner from patrocinadores_midia where rodeio_id = ?", novo), [{ sem_logo: 1, sem_banner: 0 }]);

  // Equipe: tesoureira nova, com PIN sorteado e mostrado uma vez, e senha para entrar pela internet. A própria função ninguém muda.
  await aba("Equipe"); await botao("Incluir pessoa").click(); await campo("Nome").fill("Tereza Tesoureira de Teste"); await campo("E-mail (opcional)").fill("tereza@exemplo.com.br"); await botao("Incluir na equipe").click(); await mesa.getByText("Escolha uma das opções.").waitFor();
  await mesa.getByRole("radio", { name: /^Tesoureiro/ }).check(); await capturar(mesa, "18-equipe-nova"); await botao("Incluir na equipe").click(); await recado("Falta definir o PIN");
  await campo("PIN novo").fill("123456"); await botao("Gravar o PIN").click(); await mesa.getByText("Este PIN é fácil de adivinhar. Escolha outro.").waitFor(); await botao("Sortear um PIN").click(); const pin = await campo("PIN novo").inputValue(); assert.match(pin, /^\d{6}$/); await botao("Gravar o PIN").click();
  const entrega = mesa.getByRole("group", { name: "PIN de Tereza Tesoureira de Teste" }); assert.equal((await entrega.locator(".pin-novo").innerText()).replace(/\s/g, ""), pin); await mesa.getByRole("listitem").filter({ hasText: "Tereza Tesoureira de Teste" }).getByText("Com PIN", { exact: true }).waitFor(); await capturar(mesa, "19-pin"); await botao("Já entreguei").click(); await entrega.waitFor({ state: "detached" }); assert.equal((await mesa.locator("body").innerText()).includes(pin), false);
  assert.equal(await botao("Senha de Juiz C1").count(), 0, "jurado não entra pela internet"); await botao("Senha de Tereza Tesoureira de Teste").click(); await campo("Senha nova").fill("curta"); await botao("Gravar a senha").click(); await mesa.locator('[data-erro="senha"]').waitFor(); await campo("Senha nova").fill("querencia-amada"); await botao("Gravar a senha").click(); await recado("Senha de Tereza Tesoureira de Teste gravada."); await capturar(mesa, "20-equipe");
  const [tereza] = consultar("nuvem", "select id, pin_cancha_hash as pin, password_hash as senha, role as papel from usuarios where email = 'tereza@exemplo.com.br'"); assert.equal(tereza.papel, "TESOUREIRO"); assert.match(tereza.pin, /^\$2/); assert.match(tereza.senha, /^\$2/);
  assert.equal(contar("audit_logs where instr(coalesce(valor_novo_json, '') || coalesce(valor_anterior_json, '') || motivo, ?) or instr(coalesce(valor_novo_json, '') || motivo, 'querencia-amada')", pin), 0, "PIN ou senha na auditoria");
  await mesa.getByRole("listitem").filter({ hasText: "(você)" }).getByRole("button", { name: /^Alterar/ }).click(); await mesa.getByText("Sua função e seu acesso só podem ser mudados por outro patrão.", { exact: false }).waitFor(); assert.equal(await mesa.getByRole("radio").count(), 0); await botao("Voltar sem salvar").click();

  // CTG que não estava na lista passa a ser achado.
  await aba("CTGs"); await campo("Nome ou cidade").fill("querencia de teste"); await mesa.getByText("Nada encontrado com", { exact: false }).waitFor(); await campo("Nome").fill("CTG Querência de Teste"); await campo("Cidade").fill("São Borja"); await botao("Incluir").click(); await recado("CTG Querência de Teste, de São Borja");
  await campo("Nome ou cidade").fill("querencia de teste"); await mesa.getByRole("listitem").getByText("CTG Querência de Teste").waitFor(); await capturar(mesa, "21-ctgs");

  // Links e cartaz: antes de abrir, o cartaz avisa que ainda não vale. Impresso, é uma folha só, sem o resto da tela.
  await aba("Links e cartaz"); const cartaz = mesa.getByRole("region", { name: "Cartaz do rodeio" }); await cartaz.getByText("Rascunho:", { exact: false }).waitFor(); await capturar(mesa, "22-links"); await semRolagemLateral(mesa, "links");
  await botao("Copiar o endereço: Jurado, Cancha da Figueira").click(); await recado("Endereço copiado: Jurado, Cancha da Figueira."); const [figueira] = consultar("nuvem", "select id from canchas where rodeio_id = ? and codigo = 'C1'", novo);
  assert.equal(await mesa.evaluate(() => navigator.clipboard.readText()), `${origemWeb}/jurado/${figueira.id}/operacao?rodeio=${novo}`); await botao("QR Code: Telão, Cancha da Figueira").click(); await mesa.getByRole("img", { name: "QR Code: Telão, Cancha da Figueira" }).waitFor();
  const publico = await novaPagina({ viewport: { width: 390, height: 844 } }); await publico.goto(`${origemWeb}/r/${SLUG}`); await publico.getByRole("heading", { name: "Rodeio não encontrado" }).waitFor();

  // Abrir as inscrições mostra o que ainda falta e põe a página no ar.
  await aba("Preparação"); await capturar(mesa, "23-preparacao"); await botao("Abrir as inscrições…").click(); const abertura = mesa.getByRole("group", { name: "Confirmar a abertura" }); await abertura.waitFor(); await capturar(mesa, "24-abrir"); await botao("Abrir agora", abertura).click(); await recado("Inscrições abertas."); await mesa.getByRole("region", { name: "Página do rodeio" }).waitFor(); await capturar(mesa, "25-aberto");
  await publico.reload(); await publico.getByRole("heading", { name: NOME, level: 1 }).waitFor(); await publico.getByRole("radio", { name: /Laço Dupla/ }).waitFor(); await capturar(publico, "26-pagina-publica");
  await aba("Links e cartaz"); await cartaz.waitFor(); await cartaz.getByText("Rascunho:", { exact: false }).waitFor({ state: "detached" });
  await mesa.emulateMedia({ media: "print" }); assert.equal(await abas().isVisible(), false); assert.equal(await mesa.getByRole("heading", { name: "Links do dia" }).isVisible(), false); assert.equal(await cartaz.isVisible(), true);
  const folhas = (await mesa.pdf({ preferCSSPageSize: true })).toString("latin1").match(/\/Type\s*\/Page[^s]/g); assert.equal(folhas?.length, 1, "o cartaz passou de uma folha"); await mesa.setViewportSize({ width: 794, height: 1123 }); await capturar(mesa, "27-cartaz-impresso"); await mesa.emulateMedia({ media: "screen" }); await mesa.setViewportSize({ width: 1280, height: 900 });
  // Com as inscrições abertas, o endereço trava e trocar a data pede motivo.
  await aba("Dados"); assert.equal(await campo("Endereço na internet").getAttribute("readonly"), ""); await campo("Último dia").fill(daquiA(23)); await botao("Salvar os dados").click(); await mesa.locator('[data-erro="motivo"]').waitFor(); await campo("Motivo da mudança de data, lugar ou cartão").fill("Parque liberou mais um dia de prova"); await botao("Salvar os dados").click(); await recado("Dados do rodeio salvos.");

  // Contabilidade: o link com a chave entra e não volta mais, nem na auditoria.
  await aba("Fechamento"); const erp = mesa.getByRole("region", { name: "Endereço da contabilidade" }); await botao("Informar o endereço", erp).click(); await erp.getByLabel("Endereço que recebe o fechamento").fill("http://contador.exemplo.com.br/x"); await campo("Motivo", erp).fill("Contador novo desde março"); await botao("Gravar o endereço", erp).click(); await erp.getByRole("alert").waitFor(); await capturar(mesa, "28-erp-recusa");
  await erp.getByLabel("Endereço que recebe o fechamento").fill("https://contador.exemplo.com.br/entrada?chave=segredo-do-contador"); await botao("Gravar o endereço", erp).click(); await recado("Fechamento configurado para contador.exemplo.com.br."); await capturar(mesa, "29-erp");
  await aba("Auditoria"); await mesa.getByText("Parque liberou mais um dia de prova", { exact: false }).waitFor(); await capturar(mesa, "30-auditoria");

  // A tesoureira só vê o fechamento; o diretor prepara tudo, menos a equipe e o dinheiro.
  const tesouraria = await novaPagina(); await tesouraria.goto(`${endereco}?rodeio=${novo}&area=dados`); assert.ok(await entrar(tesouraria, "tereza@exemplo.com.br", "querencia-amada")); await tesouraria.getByRole("heading", { name: "Fechamento financeiro" }).waitFor(); assert.deepEqual(await abas(tesouraria).getByRole("button").allTextContents(), ["Fechamento"]); assert.equal(await tesouraria.getByRole("region", { name: "Endereço da contabilidade" }).count(), 0); await capturar(tesouraria, "31-tesouraria");
  const direcao = await novaPagina({ viewport: { width: 390, height: 844 } }); await direcao.goto(`${endereco}?rodeio=${novo}&area=equipe`); assert.ok(await entrar(direcao, "diretor@sentinela.com.br", SENHA)); await direcao.getByText("Quem altera a equipe:", { exact: false }).waitFor(); assert.equal(await direcao.getByRole("button", { name: "Incluir pessoa" }).count(), 0); assert.equal((await abas(direcao).getByRole("button").allTextContents()).includes("Fechamento"), false); await capturar(direcao, "32-celular-equipe");
  // No celular cabe tudo, em todas as áreas.
  for (const [nome, titulo] of [["Preparação", "Preparação"], ["Dados", "Dados do rodeio"], ["Canchas", "Canchas"], ["Provas", "Provas"], ["Patrocinadores", "Patrocinadores"], ["Equipe", "Equipe"], ["Links e cartaz", "Links do dia"], ["CTGs", "CTGs e piquetes"]]) { await abas(direcao).getByRole("button", { name: nome, exact: true }).click(); await direcao.getByRole("heading", { name: titulo, exact: true }).waitFor(); await direcao.getByText("Carregando…").first().waitFor({ state: "detached" }); await capturar(direcao, `33-celular-${nome.toLowerCase().normalize("NFD").replace(/[^a-z ]/g, "").replaceAll(" ", "-")}`); await semRolagemLateral(direcao, `celular: ${nome}`); }
  await abas(direcao).getByRole("button", { name: "Provas", exact: true }).click(); await direcao.getByRole("button", { name: "Alterar Eliminatória das Prendas" }).click(); await direcao.getByRole("heading", { name: "Eliminatória das Prendas", level: 2 }).waitFor(); await capturar(direcao, "34-celular-prova"); await semRolagemLateral(direcao, "celular: prova");

  // Computador do parque: antes de iniciar a operação aponta para o pré-voo; depois dá o comando que carrega o rodeio, e a tela reconhece sozinha quem assumiu.
  await botao("Outro rodeio").click(); await mesa.getByRole("button", { name: /^Abrir 38º Rodeio/ }).click(); await aba("Computador do parque"); assert.equal(await mesa.getByRole("link", { name: "Ir para o pré-voo" }).getAttribute("href"), `/painel/pre-voo?rodeio=${RODEIO}`); await capturar(mesa, "35-computador-antes");
  await ambiente.iniciarOperacao(token); const carga = mesa.getByRole("region", { name: "Carregar o rodeio no computador" }); await carga.waitFor({ timeout: 25_000 }); await carga.getByText(`pnpm --filter @gestao-campeira/hub-lan carregar ${RODEIO}`, { exact: true }).waitFor(); await capturar(mesa, "35-computador-falta-carregar");
  await assert.rejects(ambiente.rodarNoHub("carregar"), /O Hub não respondeu na porta/); await ambiente.subirHub(); assert.match(await ambiente.rodarNoHub("carregar"), /Rodeio carregado neste computador/);
  await mesa.getByRole("region", { name: "Computador em uso" }).getByText("A nuvem ainda não recebeu nenhum registro.", { exact: false }).waitFor({ timeout: 15_000 }); await carga.waitFor({ state: "detached" }); await assert.rejects(ambiente.rodarNoHub("carregar"), /Este rodeio já existe no Hub/); await capturar(mesa, "35-computador-em-uso");
  // Rodeio que já começou: o cadastro fica só para leitura e aponta para o painel do Hub.
  await aba("Preparação"); await mesa.getByText("O rodeio já começou e quem manda agora é o Hub do parque.", { exact: false }).waitFor();
  await aba("Dados"); await mesa.getByRole("heading", { name: "Dados do rodeio" }).waitFor(); await campo("Parque").waitFor(); assert.equal(await campo("Parque").isDisabled(), true); assert.equal(await botao("Salvar os dados").count(), 0); await capturar(mesa, "35-so-leitura");
  // A equipe vale para os próximos rodeios: continua aberta, com o aviso de que a mudança não chega ao parque.
  await aba("Equipe"); await mesa.getByText("tirar ou devolver um acesso e trocar um PIN chegam lá em instantes", { exact: false }).waitFor(); assert.equal(await mesa.getByText("Aqui o cadastro fica só para leitura", { exact: false }).count(), 0); assert.equal(await botao("Incluir pessoa").isEnabled(), true);
  await aba("Provas"); await mesa.getByRole("button", { name: /^Ver Laço Dupla$/ }).click(); await mesa.getByRole("heading", { name: "Laço Dupla", level: 2 }).waitFor(); assert.equal(await campo("Nome da prova").isDisabled(), true); assert.equal(await mesa.getByRole("button", { name: /^Retirar/ }).count(), 0); await capturar(mesa, "36-prova-leitura");
  assert.equal(await mesa.getByRole("link", { name: "Abrir o painel do rodeio" }).getAttribute("href"), `/painel/rodeio?rodeio=${RODEIO}`);

  // Sessão vencida no meio do trabalho: entra de novo sem sair do lugar; outra pessoa não herda a tela.
  await mesa.route(`${origemNuvem}/api/v1/rodeios`, rota => rota.fulfill({ status: 401, contentType: "application/json", headers: { "access-control-allow-origin": origemWeb }, body: JSON.stringify({ erro: "Sessão expirada." }) }));
  const renovar = mesa.getByRole("dialog", { name: "Sua sessão terminou" }); await renovar.waitFor({ timeout: 25_000 }); await mesa.unroute(`${origemNuvem}/api/v1/rodeios`); await capturar(mesa, "37-renovar");
  await entrar(mesa, "diretor@sentinela.com.br", SENHA, "Continuar"); await renovar.getByText("Este acesso é de outra pessoa.", { exact: false }).waitFor(); await entrar(mesa, "patrao@sentinela.com.br", SENHA, "Continuar"); await renovar.waitFor({ state: "detached" }); await mesa.getByRole("heading", { name: "Laço Dupla", level: 2 }).waitFor();

  // Nada do que o serviço devolveu traz PIN, senha ou a chave da contabilidade.
  const tudo = (await Promise.all(recebido)).join("\n"); await esperar(() => tudo.length > 10_000, "respostas da nuvem"); for (const proibido of [pin, "querencia-amada", "segredo-do-contador", "pin_cancha_hash", "password_hash", "$2a$", "$2b$"]) assert.equal(tudo.includes(proibido), false, `vazou: ${proibido}`);
  assert.deepEqual(ambiente.errosPagina, []);
  console.log("Painel de antes do rodeio validado com nuvem, Hub e web reais.");
} catch (erro) { await ambiente.falhou(); throw erro; } finally { await ambiente.fechar(); }
