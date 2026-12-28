import assert from "node:assert/strict";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { v7 } from "uuid";
import { COPIAS, CORREIO, docker, DOMINIO, montarServidor, ORIGEM } from "./servidor-nuvem.mjs";
import { naTela } from "./servicos.mjs";

// A nuvem publicada como numa hospedagem: instalar, ligar correio e cópias de fora, trocar de versão, desfazer a versão que não liga, voltar uma cópia e recuperar tudo em outro servidor.
const DONA = "dona@campeira.test", SENHA = "galpao-de-madeira", capturas = process.env.CAPTURAS_E2E, hora = () => new Date().toISOString().slice(11, 19);
const etapa = texto => { console.log(`${hora()} ${texto}`); }, dormir = ms => new Promise(pronto => setTimeout(pronto, ms));
const servidor = await montarServidor(); let navegador;
try {
  const { nuvem, api, pedir, enviarCodigo, configuracao, dados, servico, cartas, sinais } = servidor;
  const certo = ({ codigo, saida }, ...trechos) => { assert.equal(codigo, 0, saida); for (const trecho of trechos) assert.ok(saida.includes(trecho), `faltou "${trecho}" em:\n${saida}`); return saida; };
  const recusado = ({ codigo, saida }, ...trechos) => { assert.notEqual(codigo, 0, saida); for (const trecho of trechos) assert.ok(saida.includes(trecho), `faltou "${trecho}" em:\n${saida}`); return saida; };
  const esperar = async (conferir, oQue, limite = 60_000) => { for (const fim = Date.now() + limite; ;) { const achado = await conferir(); if (achado) return achado; assert.ok(Date.now() < fim, `não aconteceu: ${oQue}`); await dormir(500); } };
  const noAr = () => esperar(async () => (await pedir(`${ORIGEM}/api/v1/saude`).catch(() => ({ ok: false }))).ok, "a nuvem responder");
  const versaoNoAr = async () => (await readFile(dados("atual"), "utf8")).trim();
  // Outro programa numa das portas. Ele solta quem liga: uma ligação presa, como a do vigia conferindo o endereço, não deixaria a porta fechar.
  const ocuparPorta = async endereco => { const intruso = createServer(ligacao => ligacao.destroy()); await new Promise((pronto, falhou) => { intruso.once("error", falhou).listen(443, endereco, pronto); }); return () => new Promise(pronto => intruso.close(pronto)); };

  etapa("Instalando num servidor vazio.");
  recusado(await nuvem(["situacao"]), "A nuvem ainda não está instalada neste servidor."); recusado(await nuvem(["instalar", "--dominio", "https://Errado/", "--email", DONA]), "Informe o domínio em letras minúsculas");
  // Basta um programa num endereço interno para a porta não abrir, e o comando diz isso antes de compilar qualquer coisa.
  const liberar = await ocuparPorta("127.0.0.3"); recusado(await nuvem(["instalar", "--dominio", DOMINIO, "--email", DONA], { limite: 30_000 }), "A porta 443 deste servidor já está em uso", "127.0.0.3:443", `pid=${process.pid}`); await liberar();
  const comeco = Date.now(); certo(await nuvem(["instalar", "--dominio", DOMINIO, "--email", DONA]), "> Ligando pela primeira vez", `No ar: ${ORIGEM}`, "sudo nuvem acesso"); etapa(`Instalada em ${Math.round((Date.now() - comeco) / 1000)} segundos.`);
  // O certificado é o que a autoridade emitiu, ninguém entra sem ele, e só as portas 80 e 443 atendem.
  const semSeguro = await pedir(`${ORIGEM}/acesso`); assert.equal(semSeguro.status, 200); assert.match(semSeguro.headers["strict-transport-security"], /max-age=\d+/); assert.equal(semSeguro.headers.server, undefined);
  const portas = async nome => JSON.parse(await docker("inspect", "-f", "{{json .HostConfig.PortBindings}}", await servico(nome))); assert.deepEqual(Object.keys(await portas("entrada")).sort(), ["443/tcp", "80/tcp"]); for (const nome of ["api", "telas", "vigia"]) assert.deepEqual(await portas(nome), {});
  const desviado = await servidor.rodar("curl", ["-sS", "-o", "/dev/null", "-w", "%{http_code} %{redirect_url}", "--noproxy", "*", "--resolve", `${DOMINIO}:80:127.0.0.1`, `http://${DOMINIO}/r/rodeio`]); assert.equal(desviado, `308 ${ORIGEM}/r/rodeio`);
  assert.equal(await servidor.rodar("curl", ["-sS", "--http2", "-o", "/dev/null", "-w", "%{http_code} %{http_version}", "--noproxy", "*", "--cacert", join(servidor.pasta, "raiz-da-nuvem.pem"), "--resolve", `${DOMINIO}:443:127.0.0.1`, `${ORIGEM}/acesso`]), "200 2");
  // Há rede de empresa que troca os parênteses do endereço por %28 e %29 no caminho. O programa das páginas públicas mora numa pasta com parênteses e precisa chegar assim mesmo.
  const programaPublico = /\/_next\/static\/chunks\/app\/\(publico\)\/r\/%5Bslug%5D\/page-\w+\.js/.exec((await pedir(`${ORIGEM}/r/rodeio`)).texto)[0]; for (const caminho of [programaPublico, programaPublico.replace("(", "%28").replace(")", "%29")]) { const resposta = await pedir(`${ORIGEM}${caminho}`); assert.equal(resposta.status, 200, caminho); assert.match(resposta.headers["content-type"], /javascript/); }
  // Nenhum programa roda como administrador do servidor nem escreve no próprio código, e a configuração só abre para o sistema.
  for (const nome of ["api", "telas", "vigia"]) { const id = await servico(nome); assert.equal((await docker("exec", id, "id", "-u")).trim(), "10001"); assert.equal(await docker("inspect", "-f", "{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}}", id), "true [ALL]\n"); }
  const pastaDaConfiguracao = join(servidor.pasta, "etc"); assert.equal((await stat(join(pastaDaConfiguracao, "nuvem.env"))).mode & 0o777, 0o600); assert.equal((await stat(pastaDaConfiguracao)).mode & 0o777, 0o700);
  const primeira = await configuracao(); for (const nome of ["JWT_SECRET", "HUB_INSTALL_SECRET", "COPIA_SENHA"]) assert.match(primeira[nome], /^[0-9a-f]{64}$/); assert.equal(new Set([primeira.JWT_SECRET, primeira.HUB_INSTALL_SECRET, primeira.COPIA_SENHA]).size, 3);
  const deAntes = await servico("api"); certo(await nuvem(["instalar"]), "já é a que está no ar"); assert.equal(await servico("api"), deAntes); assert.deepEqual(await configuracao(), primeira);

  etapa("A primeira pessoa da administração entra pelo link do comando.");
  const link = /https:\/\/\S+\/acesso#\S+/.exec(certo(await nuvem(["acesso", "Dona da Campeira", DONA])))[0]; assert.ok(link.startsWith(`${ORIGEM}/acesso#`));
  navegador = await servidor.abrirNavegador(); const pagina = await navegador.contexto.newPage(), erros = []; pagina.on("pageerror", erro => erros.push(erro.message));
  const capturar = async nome => { if (capturas) { await mkdir(capturas, { recursive: true }); await pagina.screenshot({ path: join(capturas, `${nome}.png`), fullPage: true }); } };
  await pagina.goto(link); await pagina.getByLabel("Senha nova", { exact: true }).fill(SENHA); await pagina.getByRole("button", { name: "Gravar a senha e entrar", exact: true }).click(); await pagina.waitForURL(`${ORIGEM}/plataforma`); await pagina.getByRole("heading", { name: "CTGs no sistema" }).waitFor(); await capturar("1-administracao");
  const entrada = await api("/auth/login", { dados: { email: DONA, senha: SENHA } }); assert.equal(entrada.status, 200); const { token } = entrada.corpo;
  let ordem = 0; const criarCtg = async nome => { ordem += 1; const { status, corpo } = await api("/plataforma/entidades", { token, dados: { client_mutation_id: v7(), entidade: { nome_entidade: nome, slug: `ctg-do-teste-${ordem}`, cnpj: null, regiao_tradicionalista: "8ª RT", cidade: "Vacaria", uf: "RS", modelo_cobranca_padrao: "PACOTE_EVENTO", piso_minimo_rodeio_centavos: 60000, taxa_split_padrao_bps: 350, repassar_taxa_competidor: 0 }, patrao: { nome: `Patrão do ${nome}`, email: `patrao-${ordem}@campeira.test` } } }); assert.equal(status, 201, JSON.stringify(corpo)); };
  const ctgs = async () => { const { status, corpo } = await api("/plataforma/entidades", { token }); assert.equal(status, 200, JSON.stringify(corpo)); return corpo.entidades.map(({ nome_entidade }) => nome_entidade).sort(); };
  // A sessão mora só na memória da aba: quem recarrega entra com a senha de novo.
  const recarregar = async () => { await pagina.reload(); await pagina.getByLabel("E-mail", { exact: true }).fill(DONA); await pagina.getByLabel("Senha", { exact: true }).fill(SENHA); await pagina.getByRole("button", { name: "Entrar", exact: true }).click(); };
  await criarCtg("CTG Primeiro"); assert.deepEqual(await ctgs(), ["CTG Primeiro"]);
  // Quem inventa um endereço de origem não ganha um limite de tentativas só seu.
  const tentativas = []; for (let vez = 1; vez <= 7; vez++) tentativas.push((await api("/auth/login", { dados: { email: DONA, senha: "errada-de-proposito" }, cabecalhos: { "x-forwarded-for": `203.0.113.${vez}` } })).status); assert.equal(tentativas.at(-1), 429, tentativas.join(" "));

  etapa("Ligando correio, cópias de fora, sinal de vida e Asaas.");
  const correio = senha => [CORREIO.servidor, "465", CORREIO.usuario, senha, `Gestão Campeira <${CORREIO.usuario}>`, ""];
  recusado(await nuvem(["email"], { respostas: correio("senha-errada") }), "O e-mail não saiu"); assert.equal(cartas.length, 0);
  certo(await nuvem(["email"], { respostas: correio(CORREIO.senha) }), `Teste enviado para ${DONA}.`); assert.deepEqual(cartas.map(({ para }) => para), [[DONA]]);
  // Endereço errado e chave errada aparecem na hora, em português. O balde certo recebe tudo cifrado.
  recusado(await nuvem(["copia-externa"], { respostas: [COPIAS.endereco, COPIAS.chave, COPIAS.segredo] }), "o balde não existe. Crie com esse nome"); await docker("exec", servidor.balde, "mkdir", "/dados/copias-da-campeira");
  recusado(await nuvem(["copia-externa"], { respostas: [COPIAS.endereco, COPIAS.chave, "segredo-errado"] }), "a chave não foi aceita"); recusado(await nuvem(["situacao"]), "PROBLEMA  Cópia fora do servidor");
  certo(await nuvem(["copia-externa"], { respostas: [COPIAS.endereco, COPIAS.chave, COPIAS.segredo] }), "Cópia guardada neste servidor.", "Cópia guardada fora do servidor.", "sudo nuvem folha"); await docker("exec", servidor.balde, "sh", "-c", "! grep -rqE 'CTG Primeiro|SQLite format' /dados");
  certo(await nuvem(["ajustar", "VIGIA_SINAL_URL"], { respostas: ["https://sinal.campeira.test/sinal-da-campeira"] }), "Pronto."); await esperar(() => sinais.includes("/sinal-da-campeira"), "o sinal de vida chegar", 90_000);
  // A chave do Asaas começa com cifrão e chega inteira. Valor recusado não derruba o que está no ar.
  const chaveAsaas = "$aact_hmlg_000MzkwODA2MWY2OGM3$$==::teste"; certo(await nuvem(["pagamento"], { respostas: ["asaas", "testes", chaveAsaas, "financeiro@campeira.test"] }), "Pronto."); assert.equal(await docker("exec", await servico("api"), "printenv", "ASAAS_API_KEY"), `${chaveAsaas}\n`);
  // O Mercado Pago entra ao lado, sem desligar o Asaas, e a guarda das autorizações nasce uma vez só.
  const mercadoPago = ["mercadopago", "testes", "1234567890123456", "segredo-da-aplicacao-de-teste", "assinatura-dos-avisos-de-teste"]; certo(await nuvem(["pagamento"], { respostas: mercadoPago }), "Endereço de volta", "Pronto."); const comOsDois = await configuracao(); assert.equal(comOsDois.PAYMENT_PROVIDER, "ASAAS,MERCADO_PAGO"); assert.equal(comOsDois.MERCADO_PAGO_TOKEN_SECRET.length, 64);
  certo(await nuvem(["pagamento"], { respostas: mercadoPago }), "Pronto."); assert.deepEqual(await configuracao(), comOsDois);
  const boa = await configuracao(); recusado(await nuvem(["ajustar", "SMTP_URL"], { respostas: ["isto não é um endereço"] }), "Nada mudou."); recusado(await nuvem(["ajustar", "HUB_INSTALL_SECRET"], { respostas: ["outro"] }), "HUB_INSTALL_SECRET não se troca por aqui."); assert.deepEqual(await configuracao(), boa); await noAr();
  certo(await nuvem(["ensaiar"]), "fora do servidor, voltou inteira e abriu"); certo(await nuvem(["situacao"]), "Certo     Cópia fora do servidor", "Certo     Endereço seguro"); assert.ok(!(await nuvem(["situacao"])).saida.includes("Atenção"));

  etapa("Publicando uma versão nova por cima, com o banco mudando junto.");
  const migracao = async (origem, nome, comandos) => { const diario = join(origem, "packages/db/drizzle/meta/_journal.json"), lido = JSON.parse(await readFile(diario, "utf8")), anterior = lido.entries.at(-1), tag = `${String(anterior.idx + 1).padStart(4, "0")}_${nome}`; lido.entries.push({ idx: anterior.idx + 1, version: "6", when: Math.max(anterior.when + 1, Date.now()), tag, breakpoints: true }); await writeFile(diario, JSON.stringify(lido, null, 2)); await writeFile(join(origem, `packages/db/drizzle/${tag}.sql`), comandos.join("\n--> statement-breakpoint\n")); };
  const novo = await enviarCodigo("Versão nova", origem => migracao(origem, "versao_nova", ["CREATE TABLE `versao_nova` (`id` text PRIMARY KEY NOT NULL);"])), antesDaTroca = await versaoNoAr();
  const sonda = { ligada: true, foraDesde: null, fora: 0 }, sondando = (async () => { while (sonda.ligada) { const inicio = Date.now(), { ok = false } = await pedir(`${ORIGEM}/acesso`, { prazo: 2_000 }).catch(() => ({})); if (!ok) sonda.foraDesde ??= inicio; else if (sonda.foraDesde !== null) { sonda.fora += Date.now() - sonda.foraDesde; sonda.foraDesde = null; } await dormir(250); } })();
  certo(await nuvem(["publicar"]), `publicada.`, `No ar: ${ORIGEM}`); sonda.ligada = false; await sondando; assert.ok((await versaoNoAr()).includes(novo)); assert.ok(sonda.fora > 0 && sonda.fora < 60_000, `ficou ${sonda.fora} ms fora do ar`); etapa(`Trocou com ${(sonda.fora / 1000).toFixed(1)} segundos fora do ar.`);
  const naBase = async consulta => (await docker("exec", await servico("api"), "node", "--no-warnings", "-e", `const b = new (require("node:sqlite").DatabaseSync)("/dados/nuvem.db", { readOnly: true }); console.log(JSON.stringify(b.prepare(${JSON.stringify(consulta)}).all()))`)).trim(), tabelas = nome => naBase(`select count(*) as n from sqlite_master where name = '${nome}'`);
  assert.equal(await tabelas("versao_nova"), '[{"n":1}]'); assert.deepEqual(await ctgs(), ["CTG Primeiro"]); await criarCtg("CTG Segundo"); assert.deepEqual((await readdir(dados("versoes"))).sort(), [antesDaTroca, await versaoNoAr()].sort());

  etapa("Publicando uma versão que estraga o banco e não liga.");
  const boaVersao = await versaoNoAr(); await enviarCodigo("Versão estragada", async (origem, trocar) => { await migracao(origem, "versao_estragada", ["CREATE TABLE `versao_estragada` (`id` text PRIMARY KEY NOT NULL);", "UPDATE `tenants` SET `nome_entidade` = 'Estragado';"]); const arquivo = join(origem, "apps/api/src/server.ts"); await writeFile(arquivo, trocar(await readFile(arquivo, "utf8"), [["const portas = ", 'throw new Error("versão estragada de propósito");\nconst portas = ']])); });
  const voltou = async () => { assert.equal(await versaoNoAr(), boaVersao); await noAr(); assert.equal(await tabelas("versao_estragada"), '[{"n":0}]'); assert.deepEqual(await ctgs(), ["CTG Primeiro", "CTG Segundo"]); };
  recusado(await nuvem(["publicar"]), "versão estragada de propósito", `Voltando para a ${boaVersao}.`, `A versão ${boaVersao} voltou ao ar, com o banco de antes.`); await voltou();

  etapa("A luz cai no meio de uma publicação.");
  const interrompida = await nuvem(["publicar"], { aoSair: (parte, processo) => { if (parte.includes("Trocando a versão")) setTimeout(() => processo.kill("SIGKILL"), 4_000); } }); assert.equal(interrompida.codigo, null, interrompida.saida); await esperar(async () => !(await docker("ps", "-q", "--filter", "label=com.docker.compose.service=tarefa")).trim(), "a tarefa solta terminar");
  recusado(await nuvem(["publicar"]), "Uma publicação ficou no meio do caminho. Termine com: sudo nuvem ligar"); certo(await nuvem(["ligar"]), `A versão ${boaVersao} voltou ao ar, com o banco de antes.`); await voltou();

  etapa("As telas param, e o vigia escreve.");
  const programa = await servico("api"), partida = await docker("inspect", "-f", "{{.State.StartedAt}}", programa); await docker("exec", programa, "node", "-e", "process.kill(1, 'SIGKILL'); const [filho] = require('fs').readFileSync('/proc/1/task/1/children', 'utf8').split(' '); process.kill(Number(filho), 'SIGKILL')").catch(() => undefined);
  await esperar(async () => await docker("inspect", "-f", "{{.State.StartedAt}}", programa) !== partida, "a API que morreu ligar de novo sozinha"); await noAr();
  const antigas = cartas.length; await docker("stop", await servico("telas")); recusado(await nuvem(["situacao"]), "PROBLEMA  Telas na internet"); await esperar(() => cartas.length > antigas, "o aviso chegar por e-mail", 240_000); const aviso = cartas.at(-1); assert.deepEqual(aviso.para, [DONA]); assert.match(aviso.texto.replaceAll("=\r\n", ""), /sudo nuvem registros telas/); certo(await nuvem(["ligar"]), "Tudo ligado."); certo(await nuvem(["situacao"]), "Certo     Telas na internet");
  // Outro programa tomou a porta enquanto a entrada estava parada: o comando diz quem é, e basta repetir quando ele sair.
  await docker("stop", await servico("entrada")); const sair = await ocuparPorta("127.0.0.1"); recusado(await nuvem(["ligar"]), "Quem está nas portas 80 e 443 deste servidor agora: ", "LISTEN", `pid=${process.pid}`); await sair(); certo(await nuvem(["ligar"]), "Tudo ligado."); await noAr();

  etapa("Voltando uma cópia.");
  certo(await nuvem(["copiar"]), "Cópia guardada fora do servidor."); await criarCtg("CTG Depois da Cópia"); recusado(await nuvem(["restaurar", "ultima"], { respostas: ["sim"] }), "Nada mudou."); assert.equal((await ctgs()).length, 3);
  const naVolta = certo(await nuvem(["restaurar", "ultima"], { respostas: ["RESTAURAR"] }), "Voltou a cópia de", "O banco que estava no lugar não foi apagado."); await noAr(); assert.deepEqual(await ctgs(), ["CTG Primeiro", "CTG Segundo"]);
  const guardado = /Está em \/dados\/(\S+)\./.exec(naVolta)[1]; assert.ok((await stat(dados("banco", guardado))).size > 0); await recarregar(); await pagina.getByRole("button", { name: /CTG Segundo/ }).waitFor(); await capturar("2-depois-da-volta");

  etapa("O servidor se perde, e tudo volta em outro com a folha de recuperação.");
  certo(await nuvem(["copiar"])); const folha = certo(await nuvem(["folha"])), anotado = nome => new RegExp(`^${nome}\\s+(.*)$`, "m").exec(folha)[1], antesDePerder = await configuracao(), segredos = Object.entries(antesDePerder).filter(([nome, valor]) => valor.length > 12 && /SECRET|SENHA|SEGREDO|SMTP_URL|API_KEY|TOKEN/.test(nome)).map(([, valor]) => valor); assert.ok(segredos.length >= 7);
  const escrito = [await readFile(dados("publicacoes.log"), "utf8")]; for (const nome of ["api", "telas", "vigia", "entrada"]) escrito.push(await servidor.rodar("bash", ["-c", `docker logs ${await servico(nome)} 2>&1`])); for (const segredo of segredos) assert.ok(!escrito.join("\n").includes(segredo), "um segredo apareceu nos registros");
  // Quem programa já desfez a versão estragada: servidor novo baixa a mais recente, e não tem outra para onde voltar.
  await servidor.desfazerCodigo(); await servidor.servidorNovo(); const recuperar = senha => nuvem(["instalar", "--recuperar", "--dominio", DOMINIO, "--email", DONA], { respostas: [anotado("COPIA_EXTERNA"), anotado("COPIA_CHAVE"), anotado("COPIA_SEGREDO"), senha] });
  recusado(await recuperar("f".repeat(64)), "A senha não abre as cópias guardadas fora do servidor"); certo(await recuperar(anotado("COPIA_SENHA")), "Voltou a cópia de", `No ar: ${ORIGEM}`);
  assert.deepEqual(await configuracao(), antesDePerder); assert.deepEqual(await ctgs(), ["CTG Primeiro", "CTG Segundo"]); certo(await nuvem(["copiar"]), "Cópia guardada fora do servidor."); certo(await nuvem(["ensaiar"])); certo(await nuvem(["situacao"]), "Certo     Sistema na internet", "Certo     Cópia fora do servidor");
  await recarregar(); await pagina.getByRole("button", { name: /CTG Primeiro/ }).waitFor(); await capturar("3-servidor-novo"); assert.deepEqual(erros, []);
  etapa("Nuvem validada: instalação, certificado, troca de versão, volta sozinha, avisos, cópia e servidor novo.");
} catch (erro) { for (const contexto of navegador?.navegador.contexts() ?? []) for (const pagina of contexto.pages()) console.error(`== página ${await naTela(pagina)}`); throw erro;
} finally { await navegador?.navegador.close(); await servidor.fechar(); }
