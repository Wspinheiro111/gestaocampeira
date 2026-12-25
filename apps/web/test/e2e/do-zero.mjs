import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { CHAVE_DO_CTG, subirAsaas } from "./asaas-local.mjs";
import { montarParque } from "./maquina-limpa.mjs";
import { CORREIO, DOMINIO, montarServidor, ORIGEM } from "./servidor-nuvem.mjs";
import { naTela } from "./servicos.mjs";

// Do servidor alugado ao computador do parque pronto, só com o que uma pessoa sem programação faz: comandos do guia, telas e nada de banco semeado.
// Um CTG nasce pela tela, recebe pela internet, monta o rodeio, vende uma inscrição e instala o computador dele numa máquina vazia.
const DONA = "dona@campeira.test", SENHA_DONA = "galpao-de-madeira", PATRAO = "bento@porteira.test", SENHA_PATRAO = "fogo-de-chao-aceso", DAVI = "15350946056", NUMERO = "192.168.77.10";
const NOME_CTG = "CTG Porteira de Teste", NOME_RODEIO = "1º Rodeio da Porteira de Teste", SLUG = "1-rodeio-da-porteira-de-teste", COMPUTADOR = "Notebook da secretaria", capturas = process.env.CAPTURAS_E2E;
const etapa = texto => { console.log(`${new Date().toISOString().slice(11, 19)} ${texto}`); }, daquiA = dias => new Date(Date.now() + dias * 86_400_000).toISOString().slice(0, 10).split("-").reverse().join("/");
const asaas = await subirAsaas({ publica: ORIGEM, escuta: "0.0.0.0" }), { estado } = asaas, erros = []; let servidor, parque, navegador, computador;
try {
  servidor = await montarServidor({ asaas }); const { nuvem, api } = servidor;
  const certo = ({ codigo, saida }, ...trechos) => { assert.equal(codigo, 0, saida); for (const trecho of trechos) assert.ok(saida.includes(trecho), `faltou "${trecho}" em:\n${saida}`); return saida; };

  etapa("Instalando a nuvem num servidor vazio.");
  certo(await nuvem(["instalar", "--dominio", DOMINIO, "--email", DONA]), `No ar: ${ORIGEM}`);
  certo(await nuvem(["email"], { respostas: [CORREIO.servidor, "465", CORREIO.usuario, CORREIO.senha, `Gestão Campeira <${CORREIO.usuario}>`, ""] }), `Teste enviado para ${DONA}.`);
  certo(await nuvem(["pagamento"], { respostas: ["testes", asaas.chave, DONA] }), "Pronto."); Object.assign(asaas.combinado, { token: (await servidor.configuracao()).ASAAS_WEBHOOK_TOKEN, pedir: servidor.pedir });
  const [entrada] = /https:\/\/\S+\/acesso#\S+/.exec(certo(await nuvem(["acesso", "Dona da Campeira", DONA])));

  navegador = await servidor.abrirNavegador();
  const novaPagina = async (opcoes = {}) => { const contexto = await navegador.navegador.newContext({ locale: "pt-BR", timezoneId: "America/Sao_Paulo", viewport: { width: 1280, height: 900 }, ...opcoes }); contexto.setDefaultTimeout(20_000); const pagina = await contexto.newPage(); pagina.on("pageerror", erro => erros.push(erro.message)); return pagina; };
  const capturar = async (pagina, nome) => { if (capturas) { await mkdir(capturas, { recursive: true }); await pagina.screenshot({ path: join(capturas, `${nome}.png`), fullPage: true }); } };
  const campo = (nome, escopo) => escopo.getByLabel(nome, { exact: true }), botao = (nome, escopo) => escopo.getByRole("button", { name: nome, exact: true }), recado = (texto, pagina) => pagina.getByRole("status").getByText(texto, { exact: false }).first().waitFor();

  // A sessão mora só na memória da aba: abrir outro endereço à mão pede a senha de novo.
  const abrirComSenha = async (pagina, caminho, email, senha) => { await pagina.goto(`${ORIGEM}${caminho}`); await campo("E-mail", pagina).fill(email); await campo("Senha", pagina).fill(senha); await botao("Entrar", pagina).click(); };

  etapa("A administração cadastra o CTG e convida o patrão.");
  const adm = await novaPagina(); await adm.goto(entrada); await campo("Senha nova", adm).fill(SENHA_DONA); await botao("Gravar a senha e entrar", adm).click(); await adm.getByRole("heading", { name: "CTGs no sistema" }).waitFor();
  await botao("Novo CTG", adm).click(); await campo("Nome do CTG", adm).fill(NOME_CTG); await campo("CNPJ (opcional)", adm).fill("11.222.333/0001-81"); await campo("Cidade", adm).fill("Vacaria"); await campo("Nome do patrão", adm).fill("Bento Teixeira"); await campo("E-mail do patrão", adm).fill(PATRAO);
  await botao("Cadastrar e gerar o convite", adm).click(); const convite = adm.getByRole("group", { name: "Link de Bento Teixeira" }); await convite.waitFor(); const link = await convite.locator(".endereco").innerText(); assert.ok(link.startsWith(`${ORIGEM}/acesso#`), link); await capturar(adm, "1-convite"); await botao("Já mandei", convite).click();

  etapa("O patrão entra pelo celular, abre a conta e prova que o dinheiro chega.");
  const celular = await novaPagina({ viewport: { width: 390, height: 844 } }); await celular.goto(link); await campo("Senha nova", celular).fill(SENHA_PATRAO); await botao("Gravar a senha e entrar", celular).click(); await celular.getByRole("heading", { name: "Rodeios da entidade" }).waitFor();
  await abrirComSenha(celular, "/painel/ctg", PATRAO, SENHA_PATRAO); const parte = celular.getByRole("region", { name: "Recebimento", exact: true }); await botao("Abrir a conta do CTG", parte).click();
  for (const [nome, valor] of Object.entries({ "E-mail do CTG para a conta": "tesouraria@porteira.test", "Celular com DDD": "(54) 99999-1234", "Quanto o CTG arrecada por mês": "15.000,00", "CEP da sede": "95.200-000", "Rua ou estrada": "Rua das Tropas", "Número": "S/N", "Bairro ou localidade": "Centro", "Sua senha deste sistema": SENHA_PATRAO })) await campo(nome, parte).fill(valor);
  await parte.getByRole("checkbox", { name: /^Autorizo enviar estes dados/ }).check(); await botao("Abrir a conta no Asaas", parte).click(); await recado("Pedido de abertura entregue ao Asaas.", celular); const [conta] = estado.contas; assert.ok(conta.webhooks[0].url.startsWith(`${ORIGEM}/`), conta.webhooks[0].url);
  await asaas.avisarConta(ORIGEM, conta, "ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED", { commercialInfo: "APPROVED", bankAccountInfo: "APPROVED", documentation: "APPROVED", general: "APPROVED" }); await parte.getByRole("heading", { name: "O CTG já recebe pela internet" }).waitFor({ timeout: 25_000 });
  await botao("Gerar cobrança de teste", parte).click(); await parte.getByLabel("Pix copia e cola").waitFor(); await asaas.avisarCobranca(ORIGEM, "PAYMENT_RECEIVED", "AWAITING_CREDIT"); await asaas.avisarCobranca(ORIGEM, "PAYMENT_SPLIT_DONE", "DONE"); await parte.getByRole("heading", { name: "O dinheiro chegou" }).waitFor({ timeout: 25_000 }); await capturar(celular, "2-recebimento");

  etapa("Ele monta o rodeio e abre as inscrições.");
  await abrirComSenha(celular, "/painel/cadastro", PATRAO, SENHA_PATRAO); await botao("Novo rodeio", celular).click(); await campo("Nome do rodeio", celular).fill(NOME_RODEIO); await campo("Parque", celular).fill("Parque da Porteira"); await campo("Cidade", celular).fill("Vacaria"); await campo("Primeiro dia", celular).fill(daquiA(30)); await campo("Último dia", celular).fill(daquiA(32));
  await botao("Criar o rodeio", celular).click(); await recado(`${NOME_RODEIO} criado.`, celular); await botao("Abrir Canchas", celular).click(); await campo("Nome", celular).fill("Cancha da Figueira"); await campo("Código", celular).fill("C1"); await botao("Incluir a cancha", celular).click(); await recado("Cancha da Figueira incluída.", celular);
  const aba = nome => celular.getByRole("navigation", { name: "Áreas do cadastro" }).getByRole("button", { name: nome, exact: true }).click(); await aba("Provas"); await botao("Incluir prova", celular).click(); await botao("Laço individual", celular).click(); await botao("Usar o modelo Laço Peão", celular).click();
  await campo("Pela internet, em reais", celular).fill("120,00"); await campo("Na secretaria, em reais", celular).fill("150,00"); await campo("Cancha", celular).selectOption({ label: "Cancha da Figueira" }); await botao("Incluir a prova", celular).click(); await recado("Laço Peão incluída.", celular);
  await aba("Preparação"); await botao("Abrir as inscrições…", celular).click(); await botao("Abrir agora", celular.getByRole("group", { name: "Confirmar a abertura" })).click(); await recado("Inscrições abertas.", celular); await capturar(celular, "3-inscricoes-abertas");

  etapa("Um laçador se inscreve e paga pela internet.");
  const portal = await novaPagina({ viewport: { width: 390, height: 844 } }); await portal.goto(`${ORIGEM}/r/${SLUG}`); await portal.getByRole("heading", { name: NOME_RODEIO, level: 1 }).waitFor(); await portal.getByRole("radio", { name: /Laço Peão/ }).check(); const lacador = portal.getByRole("group", { name: "Laçador", exact: true });
  await campo("CPF", lacador).fill(DAVI); await lacador.getByLabel("Nome completo").fill("Davi Antunes Teste"); await lacador.getByLabel("Data de nascimento").fill("01021985"); await portal.getByLabel("Li e aceito o termo de inscrição").check(); await portal.getByLabel(/não há reembolso/).check();
  await portal.getByRole("button", { name: /Gerar Pix/ }).click(); await portal.getByRole("heading", { name: "Falta pagar" }).waitFor(); await capturar(portal, "4-falta-pagar"); const venda = estado.cobrancas.at(-1); assert.equal(estado.cobrancas.length, 2); assert.equal(venda.split[0].walletId, conta.walletId.toLowerCase()); assert.ok(venda.split[0].fixedValue > 0 && venda.split[0].fixedValue < venda.value);
  await asaas.avisarCobranca(ORIGEM, "PAYMENT_RECEIVED", "AWAITING_CREDIT"); await portal.getByRole("heading", { name: "Equipe inscrita" }).waitFor({ timeout: 25_000 }); await capturar(portal, "5-inscrito");

  etapa("O computador do parque se instala numa máquina vazia, com o pacote que a nuvem publicou.");
  await abrirComSenha(celular, "/painel/computadores", PATRAO, SENHA_PATRAO); await campo("Nome do computador", celular).fill(COMPUTADOR); await botao("Gerar o código", celular).click(); const quadro = celular.getByRole("region", { name: `Instalar ${COMPUTADOR}`, exact: true }); await quadro.waitFor(); const comando = (await quadro.getByText(/^wget -qO- /).first().innerText()).trim(); await capturar(celular, "6-comando");
  // A máquina só nasce agora: a rede dela muda a deste computador, e o navegador derruba o pedido que estiver no meio (ERR_NETWORK_CHANGED), como um celular que troca de rede.
  parque = await montarParque({ pasta: servidor.pasta, publicada: { dominio: DOMINIO, autoridade: join(servidor.pasta, "raiz-da-nuvem.pem") } }); computador = await parque.ligarMaquina("secretaria-01", NUMERO);
  assert.ok(comando.startsWith(`wget -qO- ${ORIGEM}/instalar | sudo bash -s -- `), comando); certo(await computador.digitar(comando), `${COMPUTADOR}, de ${NOME_CTG}.`, `Endereço para os aparelhos: https://${NUMERO}`, "> Instalação pronta", "O painel já mostra esta conferência.");
  const instalado = celular.getByRole("region", { name: COMPUTADOR, exact: true }); await instalado.getByRole("link", { name: `https://${NUMERO}`, exact: true }).waitFor({ timeout: 25_000 }); await capturar(celular, "7-instalado");
  // O rodeio que ele vai carregar é o do CTG novo, e só espera o pré-voo.
  const espera = await computador.digitar("sudo campeira carregar"); assert.notEqual(espera.codigo, 0); assert.ok(espera.saida.includes(`Ainda não começou: ${NOME_RODEIO}`), espera.saida);

  // Nada do que é só do Asaas ficou guardado, e tudo isso já está numa cópia que abre.
  const guardado = await servidor.rodar("bash", ["-c", 'cat "$@" | strings', "ler", servidor.dados("banco", "nuvem.db"), servidor.dados("banco", "nuvem.db-wal")]); assert.ok(guardado.includes(NOME_CTG)); for (const segredo of [CHAVE_DO_CTG, asaas.chave, SENHA_PATRAO, SENHA_DONA]) assert.ok(!guardado.includes(segredo), "segredo guardado no banco");
  certo(await nuvem(["copiar"]), "Cópia guardada neste servidor."); certo(await nuvem(["ensaiar"]), "voltou inteira e abriu"); const { status, corpo } = await api("/saude"); assert.equal(status, 200, JSON.stringify(corpo)); assert.deepEqual(erros, []);
  etapa("Do zero ao computador do parque: CTG, conta, rodeio, inscrição paga e instalação, só por telas e comandos. O Asaas é uma imitação local.");
} catch (erro) {
  if (capturas) for (const contexto of navegador?.navegador.contexts() ?? []) for (const pagina of contexto.pages()) { await mkdir(capturas, { recursive: true }); await pagina.screenshot({ path: join(capturas, `falhou-${Date.now()}.png`), fullPage: true }).catch(() => undefined); }
  for (const contexto of navegador?.navegador.contexts() ?? []) for (const pagina of contexto.pages()) console.error(`== página ${await naTela(pagina)}`);
  if (servidor) console.error(await servidor.rodar("bash", ["-c", 'for nome in api vigia; do echo "== $nome"; docker logs --tail 40 "campeira-nuvem-$nome-1" 2>&1; done']).catch(() => "Sem registros da nuvem."));
  if (computador) console.error(await parque.diario(computador)); throw erro;
} finally { await navegador?.navegador.close(); await parque?.fechar(); await servidor?.fechar(); await asaas.fechar(); }
