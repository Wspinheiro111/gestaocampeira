import assert from "node:assert/strict";
import { montarAmbiente } from "./ambiente.mjs";

// Do servidor vazio ao patrão montando o primeiro rodeio, com nuvem e web reais: a administração nasce por comando, cadastra o CTG, convida o patrão, e cada um só alcança o que é seu.
const ambiente = await montarAmbiente("plataforma");
try {
  const { origemNuvem, origemWeb, consultar, capturar, semRolagemLateral, esperar } = ambiente, recebido = [];
  const SENHA_ADM = "galpao-de-madeira", SENHA_PATRAO = "fogo-de-chao-aceso", SENHA_NOVA = "cuia-e-bomba-nova", SENHA_TESOURARIA = "livro-caixa-em-dia";
  const novaPagina = async opcoes => { const pagina = await (await ambiente.novoAparelho({ viewport: { width: 1280, height: 900 }, ...opcoes })).newPage(); pagina.on("response", resposta => { if (resposta.url().startsWith(origemNuvem) && resposta.status() !== 204) recebido.push(resposta.text().catch(() => "")); }); return pagina; };
  const campo = (nome, escopo) => escopo.getByLabel(nome, { exact: true }), botao = (nome, escopo) => escopo.getByRole("button", { name: nome, exact: true });
  const recado = (texto, pagina) => pagina.getByRole("status").getByText(texto, { exact: false }).waitFor();
  const daquiA = dias => new Date(Date.now() + dias * 86_400_000).toISOString().slice(0, 10).split("-").reverse().join("/");
  /** O serviço aceita poucas entradas por minuto: esperar faz parte. */
  async function entrar(pagina, email, senha, nome = "Entrar") {
    for (let tentativa = 0; ; tentativa += 1) {
      const resposta = pagina.waitForResponse(item => item.url() === `${origemNuvem}/api/v1/auth/login` && item.request().method() === "POST");
      await campo("E-mail", pagina).fill(email); await campo("Senha", pagina).fill(senha); await botao(nome, pagina).click();
      const recebida = await resposta;
      if (recebida.status() !== 429) return recebida.ok() ? (await recebida.json()).token : null;
      assert.ok(tentativa < 8, "o limite de entradas não liberou"); await pagina.waitForTimeout(10_000);
    }
  }
  /** Grava a senha e chega ao painel. Com muita gente entrando no mesmo minuto a senha vale do mesmo jeito, e a tela leva à entrada. */
  async function criarSenha(pagina, email, senha, destino, titulo) {
    await campo("Senha nova", pagina).fill(senha); await botao("Gravar a senha e entrar", pagina).click();
    const chegou = pagina.getByRole("heading", { name: titulo }), gravada = pagina.getByRole("heading", { name: "Senha gravada" }); await chegou.or(gravada).waitFor();
    if (await gravada.isVisible()) { await pagina.getByText("A sua senha já vale. Só não deu para entrar agora", { exact: false }).waitFor(); await pagina.getByRole("link", { name: "Entrar no sistema" }).click(); assert.ok(await entrar(pagina, email, senha)); await chegou.waitFor(); }
    assert.equal(pagina.url(), `${origemWeb}${destino}`);
  }
  const linkNaTela = async escopo => { const endereco = await escopo.locator(".endereco").innerText(); assert.match(endereco, /^http:\/\/localhost:\d+\/acesso#[\w.-]+$/); return endereco; };

  // A primeira conta da administração sai de um comando no servidor, nunca de uma tela aberta.
  const primeira = await ambiente.liberarAdministracao("Ana da Administração", "adm@exemplo.com.br"), acessoAdm = await ambiente.liberarAdministracao("Ana da Administração", "adm@exemplo.com.br");
  const adm = await novaPagina({ permissions: ["clipboard-read", "clipboard-write"] });
  await adm.goto(`${origemWeb}/acesso`); await adm.getByRole("alert").getByText("Abra o link inteiro", { exact: false }).waitFor();
  await adm.goto(primeira); await adm.getByRole("alert").getByText("Este link foi trocado por outro.", { exact: false }).waitFor(); await capturar(adm, "1-link-trocado");
  await adm.goto(`${acessoAdm.slice(0, -1)}${acessoAdm.endsWith("0") ? "1" : "0"}`); await adm.getByRole("alert").getByText("Este link não vale.", { exact: false }).waitFor();
  await adm.goto(acessoAdm); await adm.getByRole("heading", { name: "Seu acesso ao GestãoCampeira" }).waitFor(); await adm.getByText("Ana da Administração", { exact: true }).waitFor(); await capturar(adm, "2-criar-senha");
  await campo("Senha nova", adm).fill("curta"); await botao("Gravar a senha e entrar", adm).click(); await adm.getByText("Use pelo menos 10 caracteres.").waitFor(); assert.equal(consultar("nuvem", "select password_hash as senha from usuarios where email = 'adm@exemplo.com.br'")[0].senha, null);
  await campo("Senha nova", adm).fill(SENHA_ADM); await botao("Gravar a senha e entrar", adm).click(); await adm.waitForURL(`${origemWeb}/plataforma`); await adm.getByRole("heading", { name: "CTGs no sistema" }).waitFor();
  await capturar(adm, "3-lista"); await semRolagemLateral(adm, "lista"); assert.equal(await adm.getByText("Administração da plataforma").count(), 0, "a entidade reservada não é um CTG");

  // CTG novo: o que falta aparece de uma vez, do CTG e do patrão. A resposta se perde depois de gravar e o CTG não sai em dobro.
  const NOME = "CTG Querência de Teste", total = consultar("nuvem", "select count(*) as n from tenants")[0].n;
  await botao("Novo CTG", adm).click(); await botao("Cadastrar e gerar o convite", adm).click(); await adm.getByRole("alert").getByText(/^Faltam corrigir \d campos\.$/).waitFor();
  assert.equal(await adm.evaluate(() => document.activeElement?.getAttribute("name")), "entidade.nome_entidade"); await capturar(adm, "4-novo-faltas");
  await campo("Nome do CTG", adm).fill(NOME); assert.equal(await campo("Identificador", adm).inputValue(), "ctg-querencia-de-teste");
  await campo("CNPJ (opcional)", adm).fill("11.222.333/0001-82"); await campo("Cidade", adm).fill("Vacaria"); await campo("Taxa por inscrição, em %", adm).fill("4,5"); await adm.getByText("a plataforma fica com R$ 4,50", { exact: false }).waitFor();
  await campo("Nome do patrão", adm).fill("Bento Teixeira"); await campo("E-mail do patrão", adm).fill("bento@exemplo.com.br"); await botao("Cadastrar e gerar o convite", adm).click(); await adm.locator('[data-erro="entidade.cnpj"]').waitFor(); await campo("CNPJ (opcional)", adm).fill("11.222.333/0001-81"); await capturar(adm, "5-novo-pronto");
  const enviados = [], rota = `${origemNuvem}/api/v1/plataforma/entidades`;
  await adm.route(rota, async item => { if (item.request().method() !== "POST") return item.continue(); enviados.push(item.request().postDataJSON()); if (enviados.length === 1) { await item.fetch(); await item.abort("failed"); } else await item.continue(); });
  await botao("Cadastrar e gerar o convite", adm).click(); const convite = adm.getByRole("group", { name: "Link de Bento Teixeira" }); await convite.waitFor({ timeout: 30_000 }); await adm.unroute(rota);
  assert.equal(enviados.length, 2); assert.deepEqual(enviados[0], enviados[1]); assert.equal(consultar("nuvem", "select count(*) as n from tenants")[0].n, total + 1); await capturar(adm, "6-convite");
  const linkPatrao = await linkNaTela(convite); await botao("Copiar a mensagem", convite).click(); await convite.getByText("Mensagem copiada", { exact: false }).waitFor();
  const copiada = await adm.evaluate(() => navigator.clipboard.readText()); assert.ok(copiada.startsWith("Bento Teixeira, ") && copiada.endsWith(`\n${linkPatrao}`), copiada);
  assert.equal(new URL(await convite.getByRole("link", { name: "Mandar pelo WhatsApp" }).getAttribute("href")).searchParams.get("text"), copiada);
  await botao("Já mandei", convite).click(); await adm.getByRole("heading", { name: NOME, level: 2 }).waitFor(); await adm.getByText("Convite aberto até", { exact: false }).waitFor(); await adm.getByText("Nenhum rodeio ainda.", { exact: false }).waitFor(); await capturar(adm, "7-detalhe");
  const ctg = new URL(adm.url()).searchParams.get("ctg"); assert.equal(await adm.getByText(linkPatrao).count(), 0, "o link não pode aparecer de novo");

  // O patrão abre o convite no celular. A primeira resposta se perde: repetir com a mesma senha grava uma vez e entra.
  const celular = await novaPagina({ viewport: { width: 390, height: 844 } }); await celular.goto(linkPatrao); await celular.getByText(NOME, { exact: true }).waitFor(); assert.equal(await campo("Seu e-mail de entrada", celular).inputValue(), "bento@exemplo.com.br"); await capturar(celular, "8-celular-convite"); await semRolagemLateral(celular, "convite no celular");
  let perdidas = 0; await celular.route(`${origemNuvem}/api/v1/acesso/usar`, async item => { if (item.request().method() === "POST" && perdidas === 0) { perdidas += 1; await item.fetch(); await item.abort("failed"); } else await item.continue(); });
  await campo("Senha nova", celular).fill(SENHA_PATRAO); await botao("Gravar a senha e entrar", celular).click(); await celular.getByRole("alert").getByText("repetir é seguro", { exact: false }).waitFor(); await capturar(celular, "9-celular-sem-resposta");
  await botao("Gravar a senha e entrar", celular).click(); await celular.waitForURL(`${origemWeb}/painel/cadastro`); await celular.getByRole("heading", { name: "Rodeios da entidade" }).waitFor(); await capturar(celular, "10-celular-painel"); await semRolagemLateral(celular, "painel do patrão");
  assert.equal(await celular.getByText("38º Rodeio", { exact: false }).count(), 0, "o CTG novo não pode ver rodeio de outro");
  const outraVez = await novaPagina(); await outraVez.goto(linkPatrao); await outraVez.getByRole("alert").getByText("Este link já foi usado.", { exact: false }).waitFor();

  // Ele monta o primeiro rodeio, e o acordo combinado vai junto.
  await botao("Novo rodeio", celular).click(); await campo("Nome do rodeio", celular).fill("1º Rodeio da Querência"); await campo("Parque", celular).fill("Parque da Querência"); await campo("Cidade", celular).fill("Vacaria"); await campo("Primeiro dia", celular).fill(daquiA(30)); await campo("Último dia", celular).fill(daquiA(32));
  await botao("Criar o rodeio", celular).click(); await recado("1º Rodeio da Querência criado.", celular);
  const [rodeio] = consultar("nuvem", "select id, tenant_id as dono, modelo_cobranca as modelo, piso_minimo_centavos as piso from rodeios where nome = '1º Rodeio da Querência'"); assert.deepEqual({ ...rodeio, id: "" }, { id: "", dono: ctg, modelo: "SPLIT_COM_PISO", piso: 40000 });

  // A tesoureira recebe o link do patrão e cria a própria senha.
  await celular.getByRole("navigation", { name: "Áreas do cadastro" }).getByRole("button", { name: "Equipe", exact: true }).click(); await botao("Incluir pessoa", celular).click(); await campo("Nome", celular).fill("Clara Nunes"); await campo("E-mail (opcional)", celular).fill("clara@exemplo.com.br"); await celular.getByRole("radio", { name: /^Tesoureiro/ }).check(); await botao("Incluir na equipe", celular).click();
  await celular.getByRole("form", { name: "PIN de Clara Nunes" }).getByRole("button", { name: "Voltar sem salvar" }).click(); await botao("Senha de Clara Nunes", celular).click(); await botao("Gerar um link para Clara Nunes", celular).click();
  const conviteEquipe = celular.getByRole("group", { name: "Link de Clara Nunes" }); await conviteEquipe.waitFor(); await capturar(celular, "11-celular-link-equipe"); await semRolagemLateral(celular, "link da equipe"); const linkClara = await linkNaTela(conviteEquipe); await botao("Já mandei", conviteEquipe).click(); await recado("Falta Clara Nunes abrir o link", celular);
  const clara = await novaPagina(); await clara.goto(linkClara); await criarSenha(clara, "clara@exemplo.com.br", SENHA_TESOURARIA, "/painel/cadastro", "Rodeios da entidade");

  // A administração vê que o patrão entrou. Mudar o acordo pede motivo; a cidade, não.
  await adm.getByText("Com senha", { exact: true }).waitFor({ timeout: 25_000 }); await adm.getByText("1º Rodeio da Querência", { exact: true }).waitFor();
  await campo("Taxa por inscrição, em %", adm).fill("3"); await botao("Salvar o cadastro", adm).click(); await adm.locator('[data-erro="motivo"]').waitFor(); await capturar(adm, "12-acordo-motivo");
  await campo("Motivo da mudança do acordo ou da identificação", adm).fill("Desconto combinado para o primeiro rodeio"); await botao("Salvar o cadastro", adm).click(); await recado("Cadastro salvo.", adm);
  await campo("Cidade", adm).fill("Bom Jesus"); await botao("Salvar o cadastro", adm).click(); await esperar(() => consultar("nuvem", "select cidade from tenants where id = ?", ctg)[0].cidade === "Bom Jesus", "cidade gravada sem motivo");
  const historico = adm.getByRole("region", { name: "Histórico" }); await historico.getByText("Desconto combinado para o primeiro rodeio", { exact: false }).waitFor(); await historico.getByText("O que mudou").first().click(); await capturar(adm, "13-historico");
  // Mudança por salvar segura a pessoa.
  await campo("Cidade", adm).fill("Outra"); await botao("← Voltar aos CTGs", adm).click(); const saida = adm.getByRole("dialog", { name: "Há mudanças que não foram salvas" }); await saida.waitFor(); await botao("Continuar editando", adm).click(); assert.equal(await campo("Cidade", adm).inputValue(), "Outra"); await campo("Cidade", adm).fill("Bom Jesus");

  // Suspender derruba na hora quem está dentro e fecha a página pública. Reativar devolve tudo.
  await botao("Suspender o CTG…", adm).click(); await botao("Suspender", adm).click(); await adm.locator('[data-erro="motivo"]').waitFor(); await campo("Motivo da suspensão", adm).fill("Contrato em revisão pela patronagem"); await capturar(adm, "14-suspender"); await botao("Suspender", adm).click(); await recado("CTG suspenso.", adm);
  await celular.getByRole("dialog", { name: "Sua sessão terminou" }).waitFor({ timeout: 25_000 }); await capturar(celular, "15-celular-suspenso"); assert.equal(await entrar(outraVez.url().includes("/painel") ? outraVez : (await outraVez.goto(`${origemWeb}/painel/cadastro`), outraVez), "bento@exemplo.com.br", SENHA_PATRAO), null); await outraVez.locator(".alerta").waitFor();
  assert.equal(await botao("Link para senha nova de Bento Teixeira", adm).count(), 0); await botao("Reativar o CTG…", adm).click(); await campo("Motivo da reativação", adm).fill("Contrato assinado de novo"); await botao("Reativar", adm).click(); await recado("CTG reativado.", adm);
  assert.ok(await entrar(celular, "bento@exemplo.com.br", SENHA_PATRAO, "Continuar")); await celular.getByRole("dialog", { name: "Sua sessão terminou" }).waitFor({ state: "detached" });

  // Senha esquecida: sem servidor de e-mail, a tela diz a quem pedir. O link novo derruba a senha e a sessão antigas.
  await botao("Esqueci minha senha", outraVez).click(); await campo("E-mail", outraVez).fill("bento@exemplo.com.br"); await botao("Pedir o link", outraVez).click(); await outraVez.getByRole("heading", { name: "Peça um link para criar a senha" }).waitFor(); await capturar(outraVez, "16-esqueci");
  await botao("Link para senha nova de Bento Teixeira", adm).click(); const nova = adm.getByRole("group", { name: "Link de Bento Teixeira" }); await nova.waitFor(); const linkNovo = await linkNaTela(nova); await capturar(adm, "17-link-senha-nova"); await botao("Já mandei", nova).click();
  await outraVez.goto(linkNovo); await outraVez.getByRole("heading", { name: "Criar a senha" }).waitFor(); await criarSenha(outraVez, "bento@exemplo.com.br", SENHA_NOVA, "/painel/cadastro", "Rodeios da entidade");
  await celular.getByRole("dialog", { name: "Sua sessão terminou" }).waitFor({ timeout: 25_000 });

  // Segundo patrão: a tesoureira vira patroa com a senha que já tinha. O último patrão com acesso não pode ser desligado.
  await botao("Alterar Bento Teixeira", adm).click(); await adm.getByRole("checkbox", { name: "Pode entrar no sistema" }).uncheck(); await campo("Motivo da mudança", adm).fill("Entregou a patronagem"); await botao("Salvar", adm).click(); await adm.getByRole("alert").getByText("É o único patrão com acesso.", { exact: false }).waitFor(); await botao("Voltar sem salvar", adm).click(); const descartar = botao("Sair sem salvar", adm); if (await descartar.isVisible()) await descartar.click();
  await botao("Incluir patrão", adm).click(); await campo("Nome", adm).fill("Clara Nunes"); await campo("E-mail", adm).fill("clara@exemplo.com.br"); await campo("Motivo da inclusão", adm).fill("Assumiu a patronagem em dezembro"); await capturar(adm, "18-incluir-patrao"); await botao("Incluir", adm).click(); await recado("já era da equipe, como", adm); await capturar(adm, "19-patroa");
  assert.equal(consultar("nuvem", "select count(*) as n from usuarios where tenant_id = ? and role = 'PATRAO' and ativo = 1", ctg)[0].n, 2);

  // Patrão não entra na administração, e a administração não entra no painel do CTG.
  const curioso = await novaPagina(); await curioso.goto(`${origemWeb}/plataforma`); const tokenPatrao = await entrar(curioso, "bento@exemplo.com.br", SENHA_NOVA); assert.ok(tokenPatrao); await curioso.getByRole("alert").getByText("Este acesso não é da administração do sistema.", { exact: false }).waitFor();
  await curioso.goto(`${origemWeb}/painel/cadastro`); await entrar(curioso, "adm@exemplo.com.br", SENHA_ADM); await curioso.getByRole("alert").getByText("Este acesso não prepara o rodeio.", { exact: false }).waitFor();
  assert.equal((await fetch(`${origemNuvem}/api/v1/plataforma/entidades`, { headers: { authorization: `Bearer ${tokenPatrao}` } })).status, 403);

  // No celular, a administração também cabe.
  await adm.setViewportSize({ width: 390, height: 844 }); await capturar(adm, "20-celular-detalhe"); await semRolagemLateral(adm, "detalhe no celular"); await botao("← Voltar aos CTGs", adm).click(); await botao("Novo CTG", adm).click(); await campo("Nome do CTG", adm).waitFor(); await capturar(adm, "21-celular-novo"); await semRolagemLateral(adm, "novo CTG no celular");

  // Senha e impressão dela nunca voltam do serviço, e o histórico não guarda código de link.
  const tudo = (await Promise.all(recebido)).join("\n"); assert.ok(tudo.length > 5_000); for (const proibido of [SENHA_ADM, SENHA_PATRAO, SENHA_NOVA, SENHA_TESOURARIA, "password_hash", "$2a$", "$2b$"]) assert.equal(tudo.includes(proibido), false, `vazou: ${proibido}`);
  const auditoria = JSON.stringify(consultar("nuvem", "select * from auditoria_entidades")); for (const link of [linkPatrao, linkNovo, linkClara]) assert.equal(auditoria.includes(link.split("#")[1]), false, "código de link na auditoria");
  assert.deepEqual(ambiente.errosPagina, []);
  console.log("Cadastro de CTG, convite e senha validados com nuvem e web reais.");
} catch (erro) { await ambiente.falhou(); throw erro; } finally { await ambiente.fechar(); }
