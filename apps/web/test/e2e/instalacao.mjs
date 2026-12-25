import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import { v7 } from "uuid";
import { C1, DUPLA, PINS, RODEIO, montarAmbiente } from "./ambiente.mjs";
import { NUVEM, PORTAL, ROTEADOR, copiarPacote, montarPacote, montarParque, outraVersao } from "./maquina-limpa.mjs";

// O computador do parque de verdade: Ubuntu vazio, o comando que o painel mostra e nada mais. Daí em diante, tudo o que um rodeio faz com ele: carregar, lançar,
// ficar sem internet, sem luz e com outro número na rede, atualizar, voltar a versão que não ligou e passar o lugar para o reserva.
const PRINCIPAL = "192.168.77.10", RESERVA = "192.168.77.11", OUTRO_NUMERO = "192.168.77.30", PROGRAMAS = ["campeira-hub", "campeira-telas", "campeira-entrada"];
const pacote = await montarPacote(); let pastaPacote;
const ambiente = await montarAmbiente("instalacao", { telas: null, nuvem: async ({ pasta }) => { pastaPacote = join(pasta, "pacote"); await copiarPacote(pacote, pastaPacote); return { WEB_ORIGIN: PORTAL, HUB_INSTALL_SECRET: "segredo-de-instalacao-exclusivo-do-teste-e2e", PARQUE_PACOTE_DIR: pastaPacote, PUBLIC_API_URL: NUVEM }; }, preparar: db => {
  const { regras } = db.prepare("select config_regras_json as regras from modalidades where id = ?").get(DUPLA);
  db.prepare("update modalidades set intervalo_minimo_descanso = 0, config_regras_json = ? where id = ?").run(JSON.stringify({ ...JSON.parse(regras), armadas_por_volta: 6, armadas_por_integrante: [3, 3] }), DUPLA);
  for (const { id } of db.prepare("select id from inscricoes where modalidade_id = ? order by codigo_formacao desc limit 3").all(DUPLA)) db.prepare("update inscricoes set status_pagamento = 'PAGO' where id = ?").run(id);
} });
let parque; const navegadores = [], maquinas = [];
const etapa = texto => { console.log(`${new Date().toISOString().slice(11, 19)} ${texto}`); };
try {
  const { naNuvem, consultar, esperar, capturar } = ambiente;
  parque = await montarParque({ pasta: ambiente.pasta, origemNuvem: ambiente.origemNuvem });
  const patrao = (await naNuvem("/auth/login", { dados: { email: "patrao@sentinela.com.br", senha: "campeira123" } })).token;
  const gerar = async nome => (await naNuvem("/entidade/computadores/codigo", { token: patrao, dados: { client_mutation_id: v7(), nome } })).codigos.find(item => item.nome === nome).comando;
  const noPainel = async nome => (await naNuvem("/entidade/computadores", { token: patrao })).computadores.find(item => item.nome === nome);
  const processos = maquina => maquina.rodar(`systemctl show -p MainPID --value ${PROGRAMAS.join(" ")}`), vigia = maquina => maquina.rodar("systemctl start campeira-vigia.service");
  const certo = ({ codigo, saida }, ...trechos) => { assert.equal(codigo, 0, saida); for (const trecho of trechos) assert.ok(saida.includes(trecho), `faltou "${trecho}" em:\n${saida}`); };
  const recusado = ({ codigo, saida }, trecho) => { assert.notEqual(codigo, 0, saida); assert.ok(saida.includes(trecho), `faltou "${trecho}" em:\n${saida}`); };
  const abrir = async (casa, opcoes) => { const navegador = await chromium.launch({ headless: true, env: { ...process.env, HOME: casa }, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) }); navegadores.push(navegador); const contexto = await navegador.newContext({ locale: "pt-BR", timezoneId: "America/Sao_Paulo", viewport: { width: 768, height: 1024 }, ...opcoes }); contexto.setDefaultTimeout(20_000); return contexto; };

  etapa("Nuvem no ar. Ligando o computador principal, vazio.");
  const principal = await parque.ligarMaquina("secretaria-01", PRINCIPAL); maquinas.push(principal);
  const comando = await gerar("Notebook da secretaria"); assert.ok(comando.startsWith(`wget -qO- ${NUVEM}/instalar | sudo bash -s -- `));
  recusado(await principal.digitar(`wget -qO- ${NUVEM}/instalar | bash -s -- AAAA-BBBB-CCCC`), "Rode com sudo");

  // A internet do parque cai no meio dos 114 MB, e o que já veio não é baixado de novo.
  parque.internet.cairDepoisDe = 40_000_000;
  certo(await principal.digitar(comando), "Notebook da secretaria, de CTG Sentinela das Missões.", `Endereço para os aparelhos: https://${PRINCIPAL}`, "> Instalação pronta", "O painel já mostra esta conferência.");
  const baixas = parque.internet.pedidos.filter(({ caminho }) => caminho.endsWith(".tar.gz")); assert.equal(baixas.length, 2); assert.equal(baixas[0].faixa, null); assert.match(baixas[1].faixa, /^bytes=[1-9]\d+-$/);
  const instalado = await noPainel("Notebook da secretaria"); assert.deepEqual([instalado.situacao, instalado.endereco, instalado.versao, instalado.maquina], ["PRONTO", `https://${PRINCIPAL}`, pacote.versao, "secretaria-01"]);
  assert.deepEqual(instalado.conferencia.filter(({ situacao }) => situacao !== "OK").map(({ item }) => item), ["IMPRESSORA"]);
  etapa("Instalado. O mesmo comando de novo não mexe em nada.");
  const antes = await processos(principal); certo(await principal.digitar(comando), `O programa ${pacote.versao} já está neste computador`, "> Instalação pronta"); assert.equal(await processos(principal), antes);

  // Senha e chave ficam com o sistema, e os programas só atendem pela porta de entrada.
  recusado(await principal.digitar("cat /etc/campeira/configuracao.json"), "Permission denied"); recusado(await principal.digitar("sudo -u campeira cat /etc/campeira/autoridade.key"), "Permission denied"); recusado(await principal.digitar("sudo -u campeira cat /etc/campeira/hub.env"), "Permission denied");
  for (const porta of [3444, 3445]) await assert.rejects(fetch(`http://${PRINCIPAL}:${porta}/`, { signal: AbortSignal.timeout(3_000) }));
  recusado(await principal.digitar("sudo campeira carregar"), "Ainda não começou: 38º Rodeio");

  etapa("Aparelho novo: pega o certificado sem internet e passa a confiar.");
  const semCertificado = await abrir(join(ambiente.pasta, "casa-estranha")); await assert.rejects((await semCertificado.newPage()).goto(`https://${PRINCIPAL}/`), /ERR_CERT_AUTHORITY_INVALID/); const estranho = await semCertificado.newPage();
  await estranho.goto(`http://${PRINCIPAL}/qualquer`); await estranho.getByRole("heading", { name: "CTG Sentinela das Missões" }).waitFor(); await capturar(estranho, "1-aparelho-novo");
  const der = Buffer.from(await (await fetch(`http://${PRINCIPAL}${await estranho.getByRole("link", { name: "Baixar certificado" }).getAttribute("href")}`)).arrayBuffer()), raizDoParque = new X509Certificate(der); assert.ok(raizDoParque.ca); assert.deepEqual(new X509Certificate(instalado.certificado_pem ?? raizDoParque.toString()).raw, der);
  const aparelho = parque.aparelhoConfiado(raizDoParque.toString()), noParque = async (caminho, opcoes) => { const { status, corpo } = await aparelho(PRINCIPAL, `/api/v1${caminho}`, opcoes); assert.ok(status < 300, `${caminho} recusado: ${status} ${corpo}`); return corpo ? JSON.parse(corpo) : null; };
  const contexto = await abrir(await parque.casaDoAparelho("tablet", der)), tablet = await contexto.newPage(), noTablet = nome => tablet.getByRole("button", { name: nome, exact: true });
  await tablet.goto(`https://${PRINCIPAL}/`); await tablet.getByText("O computador do parque ainda está sem o rodeio.", { exact: false }).waitFor(); await capturar(tablet, "2-sem-rodeio");

  etapa("O rodeio começa e o computador carrega.");
  await ambiente.iniciarOperacao(patrao); certo(await principal.digitar("sudo campeira carregar"), "Carregando o rodeio 38º Rodeio", "Este computador agora comanda o parque.", "Funcionando, com o rodeio 38º Rodeio");
  const entrar = async pin => (await noParque("/auth/login-pin", { dados: { rodeio_id: RODEIO, pin } })).token, diretor = await entrar(PINS.DIRETOR);
  await noParque(`/modalidades/${DUPLA}/voltas/gerar-ordem`, { token: diretor, dados: { client_mutation_id: v7(), cancha_id: C1, device_id: "direcao-e2e" } }); await noParque(`/canchas/${C1}/chamar-proximo`, { token: diretor, dados: { client_mutation_id: v7(), device_id: "narrador-e2e" } });
  // O banco do computador é lido com o Node que veio no pacote, sem escrever nele.
  const lerBanco = async (maquina, sql) => JSON.parse(await maquina.rodar(`/opt/campeira/atual/node/bin/node --no-warnings -e 'const { DatabaseSync } = require("node:sqlite"); console.log(JSON.stringify(new DatabaseSync("/var/lib/campeira/banco/hub.db", { readOnly: true, timeout: 5000 }).prepare(process.argv[1]).all()))' "${sql}"`));
  const ARMADAS = "select client_mutation_id as id, inscricao_id, competidor_id, numero_tentativa, resultado_binario from julgamentos order by client_mutation_id", daNuvem = () => consultar("nuvem", ARMADAS), naCancha = async (maquina, total, onde) => { let lidas = []; await esperar(async () => { lidas = await lerBanco(maquina, ARMADAS); return lidas.length === total; }, `${total} armada(s) ${onde}`, 60_000); return lidas; };

  await tablet.getByRole("heading", { name: "38º Rodeio" }).or(tablet.getByRole("link", { name: "Jurado" })).first().waitFor({ timeout: 30_000 }); await capturar(tablet, "3-telas-do-rodeio");
  await tablet.locator(`a[href="/jurado/${C1}/operacao?rodeio=${RODEIO}"]`).click(); await noTablet("Guardar tela básica neste aparelho").click(); await tablet.getByText("Tela básica guardada.", { exact: false }).waitFor({ timeout: 45_000 });
  await tablet.getByLabel("PIN do jurado").fill(PINS.JUIZ); await noTablet("Consultar cancha").click(); await noTablet("Abrir lançamentos").click();
  const lancar = async nome => { await tablet.waitForFunction(rotulo => [...document.querySelectorAll("button")].some(item => item.textContent === rotulo && !item.disabled), nome); await noTablet(nome).click(); }, vazia = (limite = 45_000) => tablet.getByText("Não há armadas pendentes nesta cancha.").waitFor({ timeout: limite });
  await lancar("POSITIVA (1/P)"); await vazia(); await esperar(() => daNuvem().length === 1, "a primeira armada chegar à nuvem");

  etapa("Cai a internet e depois a luz. O computador volta sozinho.");
  parque.cortarInternet(); await lancar("NEGATIVA (2/N)"); await vazia(); await naCancha(principal, 2, "no computador, sem internet");
  await principal.puxarDaTomada(); await lancar("POSITIVA (1/P)"); await tablet.getByText("1 armada(s) preservada(s) neste aparelho.").waitFor();
  const religado = Date.now(); await principal.religar(); await vazia(90_000); await naCancha(principal, 3, "depois da queda de luz"); etapa(`De volta em ${Math.round((Date.now() - religado) / 1000)} segundos, sem ninguém mexer.`); assert.equal(daNuvem().length, 1);
  parque.voltarInternet(); await esperar(() => daNuvem().length === 3, "a nuvem receber o que ficou para trás", 60_000);

  etapa("O roteador dá outro número. Os aparelhos continuam no de sempre.");
  await principal.trocarNumero(OUTRO_NUMERO); await esperar(async () => (await aparelho(PRINCIPAL, "/api/v1/parque/inicio").catch(() => null))?.status === 200, "o computador voltar a atender no número que os aparelhos conhecem", 120_000);
  await lancar("POSITIVA (1/P)"); await vazia(90_000); await esperar(() => daNuvem().length === 4, "a armada lançada depois da mudança de número", 60_000);
  certo(await principal.digitar("sudo campeira conferir"), `Atendendo em https://${PRINCIPAL} pelo cabo. O roteador mudou o número, e este computador manteve o que os aparelhos conhecem.`);

  etapa("O reserva entra, com impressora e alguém no teclado.");
  const papeis = await parque.ligarImpressora(), reserva = await parque.ligarMaquina("reserva-01", RESERVA); maquinas.push(reserva);
  certo(await reserva.conversar(await gerar("Notebook reserva"), [[/Qual é a impressora dos comprovantes\?[\s\S]*Digite o número/, "1"], [/Imprimir um teste em 192\.168\.77\.1\? \[s\/n\]/, "s"], [/Como saiu o papel\?[\s\S]*Digite o número/, "1"]]), `Impressora: Respondendo em ${ROTEADOR}.`, "> Instalação pronta");
  assert.ok(papeis.some(papel => papel.includes("Notebook reserva")), "o teste não chegou à impressora"); assert.ok((await noPainel("Notebook reserva")).conferencia.every(({ situacao }) => situacao === "OK"));

  etapa("Versão nova: o reserva atualiza, e quem está comandando rodeio não.");
  const publicar = async (versao, mudar) => { await outraVersao(pacote, pastaPacote, versao, mudar); await ambiente.derrubar("nuvem"); await ambiente.subirNuvem(); }, ligada = async maquina => (await maquina.rodar("readlink /opt/campeira/atual")).trim().split("/").at(-1);
  await publicar("2099.01.01-aaaaaaaaaa"); certo(await reserva.digitar("sudo campeira atualizar"), "Baixando o programa 2099.01.01-aaaaaaaaaa", "> Instalação pronta"); assert.equal(await ligada(reserva), "2099.01.01-aaaaaaaaaa"); assert.equal((await noPainel("Notebook reserva")).versao, "2099.01.01-aaaaaaaaaa");
  recusado(await principal.digitar("sudo campeira atualizar"), "está em andamento neste computador. Atualize depois que ele terminar."); assert.equal(await ligada(principal), pacote.versao);
  etapa("Versão que não liga: volta para a anterior sozinha.");
  await publicar("2099.01.02-bbbbbbbbbb", oficina => writeFile(join(oficina, "app/apps/hub-lan/src/index.ts"), "throw new Error('versão estragada de propósito');\n"));
  recusado(await reserva.digitar("sudo campeira atualizar"), "versão estragada de propósito"); assert.equal(await ligada(reserva), "2099.01.01-aaaaaaaaaa"); certo(await reserva.digitar("sudo campeira conferir"), "Funcionando, à espera de um rodeio.", `Respondendo em ${ROTEADOR}.`);

  etapa("A direção troca o principal pelo reserva.");
  const hub = await naNuvem(`/rodeios/${RODEIO}/hub`, { token: patrao }), { device_id: identidadeReserva } = await noPainel("Notebook reserva"); assert.deepEqual(hub.reservas.map(({ nome }) => nome), ["Notebook reserva"]);
  parque.cortarInternet(); await lancar("NEGATIVA (2/N)"); await vazia(); const perdidas = await naCancha(principal, 5, "só no computador que vai se perder"); await tablet.waitForTimeout(500);
  parque.internet.ligada = true; await principal.rodar("systemctl stop campeira-hub.service"); // O antigo não entrega mais nada à nuvem, mas ainda está na rede com o endereço.
  await naNuvem(`/rodeios/${RODEIO}/trocar-hub`, { token: patrao, dados: { client_mutation_id: v7(), device_novo: identidadeReserva, ultima_seq: hub.atual.ultima_seq, motivo: "Notebook caiu na água e não liga mais" } });
  recusado(await reserva.digitar("sudo campeira carregar"), `Alguém ainda responde em https://${PRINCIPAL}.`);
  await principal.puxarDaTomada(); await lancar("POSITIVA (1/P)"); await tablet.getByText("1 armada(s) preservada(s) neste aparelho.").waitFor();
  certo(await reserva.digitar("sudo campeira carregar"), "Refazendo o rodeio 38º Rodeio", `Este computador agora atende em https://${PRINCIPAL}, o endereço que os aparelhos já conhecem.`, `Atendendo em https://${PRINCIPAL} pelo cabo.`);
  const conferencia = tablet.getByRole("alert", { name: "Conferência do histórico" }); await conferencia.waitFor({ timeout: 90_000 }); await noTablet("Conferir armadas com o Hub").click(); await conferencia.getByText("1 armada(s) confirmada(s) antes não estão neste Hub:").waitFor(); await capturar(tablet, "4-confere-no-reserva");
  await noTablet("Reenviar 1 armada(s) a este Hub").click(); await vazia(); const finais = await naCancha(reserva, 6, "no computador reserva"); for (const perdida of perdidas) assert.deepEqual(finais.find(({ id }) => id === perdida.id), perdida);
  await esperar(() => daNuvem().length === 6, "a nuvem receber tudo do reserva", 60_000); assert.deepEqual(daNuvem(), finais);

  etapa("O antigo volta à rede: percebe que foi trocado e não toma o endereço de quem assumiu.");
  await principal.religar(); await vigia(principal).catch(() => undefined); const velho = await principal.digitar("sudo campeira conferir"); recusado(velho, "Outro aparelho está usando o endereço do parque"); assert.ok(velho.saida.includes("A direção pôs outro computador no lugar deste."), velho.saida);
  assert.equal((await noParque("/parque/inicio")).rodeios[0].id, RODEIO); await tablet.reload(); await tablet.getByRole("heading").first().waitFor(); assert.equal((await naCancha(reserva, 6, "ainda no reserva")).length, 6);
  const { status, corpo } = await aparelho(OUTRO_NUMERO, "/api/v1/parque/inicio"); assert.deepEqual([status, JSON.parse(corpo).codigo], [503, "HUB_SUBSTITUIDO"]);

  // O vigia passa a cada minuto num computador que já tem o que fazer.
  const gasto = (await reserva.rodar("TIMEFORMAT='%U %S'; { time campeira vigiar >/dev/null; } 2>&1 | tail -n 1")).trim().split(" ").reduce((soma, parte) => soma + Number(parte), 0); assert.ok(gasto < 6, `uma volta do vigia usou ${gasto} s de processador`);
  console.log(`Instalação numa máquina limpa: download retomado depois da queda, ${finais.length} armadas iguais no parque e na nuvem depois de queda de internet, de luz, troca de número e troca de computador; versão nova instalada e versão estragada desfeita. Uma volta do vigia usa ${gasto.toFixed(1)} s de processador.`);
} catch (erro) { await ambiente.falhou(); for (const maquina of maquinas) console.error(`--- ${maquina.nome} ---\n${await parque.diario(maquina)}`); throw erro; }
finally { for (const navegador of navegadores) await navegador.close(); await parque?.fechar(); await ambiente.fechar(); }
