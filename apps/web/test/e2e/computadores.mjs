import assert from "node:assert/strict";
import { createHash, createPublicKey, X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { v7 } from "uuid";
import { C1, RODEIO, montarAmbiente } from "./ambiente.mjs";

// O patrão instala os computadores do parque pela tela, com código, e as telas da internet passam a apontar para eles. Aqui o que o instalador diz à nuvem é dito pelo teste;
// a instalação de verdade, numa máquina limpa, tem teste próprio.
const ambiente = await montarAmbiente("computadores", { telas: { NEXT_PUBLIC_HUB_API_URL: "" }, nuvem: ({ origemNuvem, pasta }) => {
  const pacote = join(pasta, "pacote"), conteudo = Buffer.from("programa do parque"); mkdirSync(pacote);
  writeFileSync(join(pacote, "campeira.tar.gz"), conteudo);
  writeFileSync(join(pacote, "manifesto.json"), JSON.stringify({ versao: "e2e-1", sistema: "linux-x64", arquivo: "campeira.tar.gz", bytes: conteudo.length, sha256: createHash("sha256").update(conteudo).digest("hex") }));
  return { HUB_INSTALL_SECRET: "segredo-de-instalacao-exclusivo-do-teste-e2e", PARQUE_PACOTE_DIR: pacote, PUBLIC_API_URL: origemNuvem };
} });
const numeroAutoridade = pem => createHash("sha256").update(createPublicKey(pem).export({ type: "spki", format: "der" })).digest("hex").slice(0, 8).toUpperCase();
try {
  const { origemNuvem, origemWeb, pasta, consultar, capturar, semRolagemLateral, esperar } = ambiente;
  const mesa = await (await ambiente.novoAparelho({ viewport: { width: 1280, height: 900 }, permissions: ["clipboard-read", "clipboard-write"] })).newPage(), botao = (nome, onde = mesa) => onde.getByRole("button", { name: nome, exact: true }), regiao = nome => mesa.getByRole("region", { name: nome, exact: true });
  /** O serviço aceita cinco entradas por minuto: quem precisa do acesso fora da tela usa o que a tela acabou de receber. */
  const entrar = async () => { await mesa.getByLabel("E-mail").fill("patrao@sentinela.com.br"); await mesa.getByLabel("Senha").fill("campeira123"); const resposta = mesa.waitForResponse(item => item.url().endsWith("/auth/login")); await botao("Entrar").click(); return (await (await resposta).json()).token; };
  await mesa.goto(`${origemWeb}/painel`); await mesa.getByRole("link", { name: /^Computadores do parque/ }).click(); await entrar();
  const formulario = mesa.getByRole("form", { name: "Gerar código de instalação" }); await formulario.waitFor(); await capturar(mesa, "1-vazio");

  /** Gera o código pela tela e devolve o comando que ela manda colar. */
  async function gerar(nome) {
    await formulario.getByLabel("Nome do computador").fill(nome); await botao("Gerar o código").click(); const quadro = regiao(`Instalar ${nome}`); await quadro.waitFor();
    await botao(`Copiar: comando para instalar ${nome}`, quadro).click(); return mesa.evaluate(() => navigator.clipboard.readText());
  }
  await botao("Gerar o código").click(); await formulario.getByText("Dê um nome que a equipe reconheça", { exact: false }).waitFor();
  const perdido = await gerar("Notebook errado"); await botao("Cancelar este código").click(); await mesa.getByText("Código cancelado: Notebook errado.").waitFor();
  const enviarCodigo = (comando, maquina) => fetch(`${origemNuvem}/api/v1/instalacao`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_mutation_id: v7(), codigo: comando.split(" ").at(-1), maquina, versao: "e2e-1" }) });
  assert.equal((await enviarCodigo(perdido, "x")).status, 410);

  /** O que o instalador faz no computador do parque: troca o código pelas chaves, cria a raiz do certificado e conta como está. */
  async function instalar(comando, maquina, endereco, impressora) {
    assert.ok(comando.startsWith(`wget -qO- ${origemNuvem}/instalar | sudo bash -s -- `), comando);
    const resposta = await enviarCodigo(comando, maquina), chaves = await resposta.json(); assert.equal(resposta.status, 200, JSON.stringify(chaves));
    const chave = join(pasta, `${maquina}.key`), raizCertificado = join(pasta, `${maquina}.crt`); writeFileSync(chave, chaves.autoridade_pem, { mode: 0o600 });
    execFileSync("openssl", ["req", "-x509", "-new", "-key", chave, "-out", raizCertificado, "-days", "3650", "-subj", "/CN=Gestao Campeira teste", "-addext", "basicConstraints=critical,CA:TRUE"], { stdio: "pipe" });
    const certificado_pem = execFileSync("cat", [raizCertificado], { encoding: "utf8" }), conferencia = [{ item: "REDE", situacao: "OK", detalhe: `Na rede com o número ${endereco.slice(8)}.` }, { item: "HUB", situacao: "OK", detalhe: "Respondendo." }, impressora];
    const situacao = await fetch(`${origemNuvem}/api/v1/instalacao/situacao`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${chaves.token}` }, body: JSON.stringify({ client_mutation_id: v7(), maquina, versao: "e2e-1", endereco, certificado_pem, conferencia }) });
    assert.equal(situacao.status, 204, await situacao.text()); return { ...chaves, certificado_pem };
  }
  const comando = await gerar("Notebook da secretaria"); await capturar(mesa, "2-codigo"); await mesa.setViewportSize({ width: 390, height: 844 }); await semRolagemLateral(mesa, "código no celular"); await capturar(mesa, "3-codigo-celular"); await mesa.setViewportSize({ width: 1280, height: 900 });
  const principal = await instalar(comando, "secretaria-01", "https://192.168.0.10", { item: "IMPRESSORA", situacao: "FALHA", detalhe: "Ninguém respondeu em 192.168.0.50." });
  // A tela mostra o computador sozinha, com o que impede o rodeio à vista.
  const quadro = regiao("Notebook da secretaria"); await quadro.getByText("Precisa resolver antes do rodeio: Impressora.", { exact: false }).waitFor({ timeout: 15_000 }); await regiao("Instalar Notebook da secretaria").waitFor({ state: "detached" });
  await quadro.getByText("Ver a conferência").click(); await quadro.getByText("Ninguém respondeu em 192.168.0.50.").waitFor();
  await botao("Certificado para os aparelhos", quadro).click(); await quadro.getByRole("img", { name: "QR Code do certificado de Notebook da secretaria" }).waitFor(); await quadro.getByText("iPad ou iPhone").click(); await capturar(mesa, "4-instalado");
  const numero = numeroAutoridade(principal.autoridade_pem); await quadro.getByText(`Gestao Campeira - Parque ${numero}`, { exact: true }).waitFor();
  const endereco = await quadro.getByRole("link", { name: "Baixar o certificado neste aparelho" }).getAttribute("href"), baixado = await fetch(endereco); assert.equal(baixado.headers.get("content-type"), "application/x-x509-ca-cert");
  assert.deepEqual(Buffer.from(await baixado.arrayBuffer()), new X509Certificate(principal.certificado_pem).raw);
  await mesa.setViewportSize({ width: 390, height: 844 }); await semRolagemLateral(mesa, "computador instalado no celular"); await capturar(mesa, "5-instalado-celular"); await mesa.setViewportSize({ width: 1280, height: 900 });

  const reserva = await instalar(await gerar("Notebook reserva"), "reserva-01", "https://192.168.0.11", { item: "IMPRESSORA", situacao: "OK", detalhe: "Respondendo em 192.168.0.50." });
  await regiao("Notebook reserva").getByText("Tudo certo na última conferência.", { exact: false }).waitFor({ timeout: 15_000 }); assert.equal(principal.autoridade_pem, reserva.autoridade_pem);

  // Os links do dia levam ao computador, e com dois instalados a pessoa diz qual vai comandar.
  await mesa.goto(`${origemWeb}/painel/cadastro?rodeio=${RODEIO}&area=links`); await entrar();
  const links = regiao("Links do dia"), opcoes = links.getByRole("group", { name: "Qual computador vai comandar este rodeio?" }); await opcoes.waitFor();
  await opcoes.getByLabel("Notebook da secretaria", { exact: false }).check(); await links.getByText(`https://192.168.0.10/jurado/${C1}/operacao?rodeio=${RODEIO}`, { exact: true }).waitFor(); await capturar(mesa, "6-links");
  await opcoes.getByLabel("Notebook reserva", { exact: false }).check(); await links.getByText(`https://192.168.0.11/secretaria?rodeio=${RODEIO}`, { exact: true }).waitFor();
  // O cartaz é do público e continua no endereço da internet.
  await regiao("Cartaz do rodeio").getByText(`${origemWeb}/r/`, { exact: false }).waitFor();

  // Na cópia da internet, as telas do dia dizem onde abrir em vez de pedir o PIN, e o pré-voo leva ao parque.
  for (const caminho of [`/secretaria?rodeio=${RODEIO}`, `/painel/rodeio?rodeio=${RODEIO}`, `/jurado/${C1}?rodeio=${RODEIO}`, `/jurado/${C1}/operacao?rodeio=${RODEIO}`, `/narrador/${C1}?rodeio=${RODEIO}`, `/telao/${RODEIO}/${C1}`]) {
    await mesa.goto(`${origemWeb}${caminho}`); await mesa.getByText("Esta tela abre pelo endereço do computador do parque", { exact: false }).first().waitFor(); assert.equal(await mesa.getByLabel(/PIN/).count(), 0, caminho);
  }
  await mesa.goto(`${origemWeb}/painel/pre-voo?rodeio=${RODEIO}`); const token = await entrar(), noParque = regiao("Testes no parque");
  await noParque.getByRole("link", { name: `https://192.168.0.10/painel/pre-voo?rodeio=${RODEIO}` }).waitFor(); assert.equal(await mesa.getByRole("heading", { name: "Teste da impressora" }).count(), 0); await capturar(mesa, "7-pre-voo");

  // O rodeio começa com a senha que o código deu, e o computador aparece no comando.
  await ambiente.iniciarOperacao(token);
  await mesa.goto(`${origemWeb}/painel/cadastro?rodeio=${RODEIO}&area=computador`); await entrar(); await regiao("Carregar o rodeio no computador").getByText("sudo campeira carregar", { exact: true }).waitFor(); await capturar(mesa, "8-carregar");
  await ambiente.ligarOutroHub(principal.device_id, principal.token); await ambiente.rodarNoHub("carregar");
  await regiao("Computador em uso").getByRole("heading", { name: "Em uso agora: Notebook da secretaria" }).waitFor({ timeout: 15_000 });

  // Ele se perde. A direção escolhe o reserva, que já está instalado, e o passo a passo fala dele pelo nome.
  await ambiente.derrubar("hub"); const troca = regiao("Trocar de computador"); await botao("Trocar o computador…", troca).click();
  assert.ok(await troca.getByLabel("Notebook reserva", { exact: false }).isChecked()); await troca.getByLabel("Motivo").fill("Notebook caiu na água e não liga mais"); await troca.getByLabel("O computador antigo está desligado", { exact: false }).check(); await capturar(mesa, "9-escolher-reserva");
  await botao("Trocar o computador", troca).click(); const preparar = regiao("Preparar o computador novo"); await preparar.getByRole("heading", { name: "Ligue Notebook reserva" }).waitFor(); await preparar.getByText("sudo campeira carregar", { exact: true }).waitFor(); await capturar(mesa, "10-preparar-reserva");
  assert.deepEqual(consultar("nuvem", "select device_novo, device_anterior from hub_substituicoes"), [{ device_novo: reserva.device_id, device_anterior: principal.device_id }]);
  await ambiente.ligarOutroHub(reserva.device_id, reserva.token); assert.match(await ambiente.rodarNoHub("recuperar"), /Rodeio refeito neste computador/);

  // Perdeu o reserva também, e não há outro: a troca abre o código com a identificação que ela mesma escolheu.
  await ambiente.derrubar("hub"); await botao("Trocar o computador…", troca).click(); await troca.getByLabel("Outro computador", { exact: false }).check(); await troca.getByLabel("Motivo").fill("O reserva também queimou na tempestade"); await troca.getByLabel("O computador antigo está desligado", { exact: false }).check(); await botao("Trocar o computador", troca).click();
  const novoCodigo = preparar.getByRole("form", { name: "Gerar código de instalação" }); await novoCodigo.getByLabel("Nome do computador").fill("Notebook emprestado"); await botao("Gerar o código", novoCodigo).click();
  await preparar.getByRole("region", { name: "Instalar Notebook emprestado" }).waitFor(); await capturar(mesa, "11-instalar-na-troca"); await mesa.setViewportSize({ width: 390, height: 844 }); await semRolagemLateral(mesa, "instalar na troca, no celular"); await capturar(mesa, "12-instalar-na-troca-celular"); await mesa.setViewportSize({ width: 1280, height: 900 });
  assert.deepEqual(consultar("nuvem", "select device_id from codigos_instalacao where nome = 'Notebook emprestado'"), consultar("nuvem", "select device_novo as device_id from hub_substituicoes where device_anterior = ?", reserva.device_id));

  // O computador perdido sai da lista com motivo, e a senha dele para de valer.
  await mesa.goto(`${origemWeb}/painel/computadores`); await entrar(); await regiao("Notebook da secretaria").getByText("Trocado", { exact: true }).waitFor(); await capturar(mesa, "13-depois-das-trocas");
  await botao("Retirar este computador…", regiao("Notebook da secretaria")).click(); const saida = mesa.getByRole("form", { name: "Retirar Notebook da secretaria" }); await botao("Retirar o computador", saida).click(); await saida.getByText("Explique em pelo menos", { exact: false }).waitFor();
  await saida.getByLabel("Motivo").fill("Caiu na água e foi para o lixo"); await botao("Retirar o computador", saida).click(); await mesa.getByText("Notebook da secretaria foi retirado.", { exact: false }).waitFor(); await mesa.getByText("Computadores retirados (1)").click(); await capturar(mesa, "14-retirado");
  await esperar(async () => (await fetch(`${origemNuvem}/api/v1/sync/rodeios`, { headers: { authorization: `Bearer ${principal.token}` } })).status === 401, "a senha do retirado deixar de valer");
  assert.deepEqual(ambiente.errosPagina, []);
  console.log("Computadores do parque: dois instalados com código pela tela, certificado conferido, links e pré-voo apontando para o parque, troca pelo reserva e por um novo, e retirada com motivo.");
} catch (erro) { await ambiente.falhou(); throw erro; } finally { await ambiente.fechar(); }
