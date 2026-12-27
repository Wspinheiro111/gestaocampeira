import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { Agent, get, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { raiz } from "./servicos.mjs";

/*
 * Um servidor alugado de verdade, menos o aluguel. O comando `nuvem` roda aqui mesmo, com o Docker desta máquina, a partir de um repositório clonado, como numa hospedagem.
 * O que muda é a internet em volta: quem assina o certificado (Pebble, da Let's Encrypt), o lugar das cópias de fora, o correio e o Asaas são locais e atendem só numa rede deste teste.
 */
export const DOMINIO = "nuvem.campeira.test", ORIGEM = `https://${DOMINIO}`;
const PEBBLE = "ghcr.io/letsencrypt/pebble:latest@sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef";
// O mesmo que as hospedagens entregam pronto para dividir um servidor entre vários sistemas.
const TRAEFIK = "traefik:v3.8.3@sha256:1b619d8d1a5b81c0669c88bb131d09e8fbf578f5105e6d4bc516121ef7db0a09";
const BALDE = "versity/versitygw:latest@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158";
const REDE = "172.30.78", CASA = `${REDE}.1`, ATALHO = "/usr/local/bin/nuvem", PROJETO = "campeira-nuvem", DA_MAQUINA = "127.0.0.2:443";
export const COPIAS = { endereco: "s3:https://s3.campeira.test/copias-da-campeira", chave: "chave-das-copias", segredo: "segredo+das/copias=de-teste" };
export const CORREIO = { servidor: "smtp.campeira.test", usuario: "avisos@campeira.test", senha: "chimarrão & cuia/#1?" };

const executar = promisify(execFile), AMPLO = { maxBuffer: 64 * 1024 * 1024 };
const rodar = async (programa, argumentos, opcoes = {}) => (await executar(programa, argumentos, { ...AMPLO, ...opcoes })).stdout;
export const docker = (...argumentos) => rodar("docker", argumentos);
/** Troca um trecho que precisa existir. Se o arquivo de verdade mudar, o teste para aqui e não finge que adaptou. */
const trocar = (texto, trocas) => trocas.reduce((atual, [de, para]) => { assert.equal(atual.split(de).length, 2, `esperava achar uma vez só: ${de}`); return atual.replace(de, () => para); }, texto);

/** Com `vizinho`, o servidor já chega ocupado: um Traefik dono das portas 80 e 443 e outro sistema no ar atrás dele. */
export const VIZINHO = "vizinho.campeira.test";
export async function montarServidor({ asaas = null, vizinho = false } = {}) {
  assert.equal(process.getuid(), 0, "este teste instala uma nuvem de verdade nesta máquina: rode com sudo");
  assert.ok(!existsSync(ATALHO) && !(await docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJETO}`)).trim(), "já existe uma nuvem instalada nesta máquina, e o teste não mexe nela");
  const pasta = await mkdtemp(join(tmpdir(), "campeira-nuvem-")), internet = join(pasta, "internet"), origem = join(pasta, "origem"), marca = `campeira-teste-${process.pid}`, fechaduras = [];
  let servidor = join(pasta, "servidor"), casa = { CAMPEIRA_CONFIG: join(pasta, "etc"), CAMPEIRA_DADOS: join(pasta, "var") };
  await mkdir(internet);
  const git = (onde, ...argumentos) => rodar("git", ["-C", onde, "-c", "user.name=Teste", "-c", "user.email=teste@exemplo.com.br", ...argumentos]);

  /** Desliga e apaga o que o comando criou, como se o servidor tivesse sumido. */
  const sumirComOServidor = async () => {
    const ids = (await docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJETO}`)).split("\n").filter(Boolean); if (ids.length) await docker("rm", "-f", "-v", ...ids);
    await docker("network", "rm", `${PROJETO}_default`).catch(() => undefined);
    if ((await lstat(ATALHO).catch(() => null))?.isSymbolicLink() && (await readlink(ATALHO)).startsWith(pasta)) await rm(ATALHO);
  };
  const fechar = async () => {
    await sumirComOServidor(); for (const fechadura of fechaduras.reverse()) await fechadura().catch(erro => console.error(`Sobrou algo do teste: ${erro.message}`));
    const imagens = (await docker("images", "--format", "{{.Repository}}:{{.Tag}}", "--filter", "reference=campeira-nuvem-*")).split("\n").filter(Boolean); if (imagens.length) await docker("image", "rm", ...imagens).catch(() => undefined);
    await rm(pasta, { recursive: true, force: true });
  };

  try {
    // A autoridade que assina os serviços de fora. A do endereço da nuvem é outra: quem emite aquele certificado é o Pebble, pelo mesmo caminho da Let's Encrypt.
    const autoridade = join(internet, "autoridade.crt"), chaveAutoridade = join(pasta, "autoridade.key"), pedido = join(pasta, "pedido.csr"), extensao = join(pasta, "nomes.ext"), nomes = ["s3.campeira.test", "smtp.campeira.test", "sinal.campeira.test", "api-sandbox.asaas.com"];
    await rodar("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", chaveAutoridade, "-out", autoridade, "-days", "2", "-subj", "/CN=Internet de teste", "-addext", "basicConstraints=critical,CA:TRUE"]);
    await rodar("openssl", ["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", join(internet, "fora.key"), "-out", pedido, "-subj", "/CN=campeira.test"]); await writeFile(extensao, `subjectAltName=${nomes.map(nome => `DNS:${nome}`).join(",")}\n`);
    await rodar("openssl", ["x509", "-req", "-in", pedido, "-CA", autoridade, "-CAkey", chaveAutoridade, "-CAcreateserial", "-days", "2", "-extfile", extensao, "-out", join(internet, "fora.crt")]); await chmod(join(internet, "fora.key"), 0o644);

    await docker("network", "create", "--subnet", `${REDE}.0/24`, "--gateway", CASA, marca); fechaduras.push(() => docker("network", "rm", marca));
    const ligar = async (nome, imagem, opcoes, comando = []) => { const id = `${marca}-${nome}`; await docker("run", "-d", "--name", id, "--network", marca, ...opcoes, imagem, ...comando); fechaduras.push(() => docker("rm", "-f", "-v", id)); return id; };

    // Correio: guarda o que recebe, e só aceita com a senha certa.
    const cartas = [], { SMTPServer } = createRequire(join(raiz, "apps/api/package.json"))("smtp-server"), correio = { ligado: true };
    const smtp = new SMTPServer({
      secure: true, key: await readFile(join(internet, "fora.key")), cert: await readFile(join(internet, "fora.crt")), authMethods: ["PLAIN", "LOGIN"], logger: false,
      onAuth: ({ username, password }, _sessao, pronto) => username === CORREIO.usuario && password === CORREIO.senha && correio.ligado ? pronto(null, { user: username }) : pronto(new Error("Usuário ou senha recusados")),
      onData: (dados, sessao, pronto) => { const partes = []; dados.on("data", parte => partes.push(parte)).on("end", () => { cartas.push({ para: sessao.envelope.rcptTo.map(({ address }) => address), texto: Buffer.concat(partes).toString("utf8") }); pronto(); }); },
    });
    smtp.on("error", () => undefined); await new Promise((pronto, falhou) => { smtp.server.once("error", falhou); smtp.listen(465, CASA, pronto); }); fechaduras.push(() => new Promise(pronto => smtp.close(pronto)));

    // Serviço de fora que espera o sinal de vida.
    const sinais = [], ouvinte = createServer((chegou, resposta) => { sinais.push(chegou.url); resposta.end("ok"); }); await new Promise(pronto => ouvinte.listen(0, CASA, pronto)); fechaduras.push(() => new Promise(pronto => ouvinte.close(pronto)));

    // Portas de entrada de cada serviço de fora, com o nome e o certificado que eles teriam. O Caddy joga fora cabeçalho com "_", e a chave do Asaas vai em `access_token`.
    await writeFile(join(internet, "porta.Caddyfile"), `{\n\tadmin off\n\tauto_https off\n\tservers {\n\t\texpected_underscore_headers access_token\n\t}\n}\n${[["sinal.campeira.test", `${CASA}:${ouvinte.address().port}`], ...(asaas ? [["api-sandbox.asaas.com", `${CASA}:${asaas.porta}`]] : [])].map(([nome, destino]) => `https://${nome} {\n\ttls /teste/fora.crt /teste/fora.key\n\treverse_proxy ${destino}\n}\n`).join("")}`);
    const caddy = /image: (caddy:\S+)/.exec(await readFile(join(raiz, "infra/docker-compose.cloud.yml"), "utf8"))[1];
    await ligar("porta", caddy, ["--network-alias", "sinal.campeira.test", "--network-alias", "api-sandbox.asaas.com", "-v", `${internet}:/teste:ro`, "-v", `${internet}/porta.Caddyfile:/etc/caddy/Caddyfile:ro`]);
    const balde = await ligar("balde", BALDE, ["--network-alias", "s3.campeira.test", "-v", `${internet}:/teste:ro`, "-v", "/dados", "-e", `ROOT_ACCESS_KEY=${COPIAS.chave}`, "-e", `ROOT_SECRET_KEY=${COPIAS.segredo}`], ["--port", ":443", "--cert", "/teste/fora.crt", "--key", "/teste/fora.key", "posix", "/dados"]);

    // Quem emite o certificado confere o domínio batendo nas portas 80 e 443 desta máquina, como a Let's Encrypt faria.
    await writeFile(join(internet, "pebble.json"), JSON.stringify({ pebble: { listenAddress: "0.0.0.0:14000", managementListenAddress: "0.0.0.0:15000", certificate: "test/certs/localhost/cert.pem", privateKey: "test/certs/localhost/key.pem", httpPort: 80, tlsPort: 443, ocspResponderURL: "", externalAccountBindingRequired: false } }));
    const pebble = await ligar("pebble", PEBBLE, ["--network-alias", "pebble", "--add-host", `${DOMINIO}:${CASA}`, "--add-host", `${VIZINHO}:${CASA}`, "-e", "PEBBLE_VA_NOSLEEP=1", "-v", `${internet}/pebble.json:/test/config/pebble-config.json:ro`]);
    await docker("cp", `${pebble}:/test/certs/pebble.minica.pem`, join(internet, "pebble.pem")); await chmod(join(internet, "pebble.pem"), 0o644);
    const numero = (await docker("inspect", "-f", `{{(index .NetworkSettings.Networks "${marca}").IPAddress}}`, pebble)).trim(), caPebble = await readFile(join(internet, "pebble.pem"));
    const buscarRaiz = () => new Promise((pronto, falhou) => { get({ host: numero, port: 15000, path: "/roots/0", servername: "localhost", ca: caPebble, timeout: 5000 }, resposta => { let corpo = ""; resposta.on("data", parte => { corpo += parte; }).on("end", () => pronto(corpo)); }).on("error", falhou); });
    let raizDaNuvem = ""; for (let vez = 0; !raizDaNuvem.includes("BEGIN CERTIFICATE"); vez++) { assert.ok(vez < 50, "o Pebble não ligou"); raizDaNuvem = await buscarRaiz().catch(() => ""); if (!raizDaNuvem) await new Promise(pronto => setTimeout(pronto, 200)); }
    await writeFile(join(internet, "autoridades.pem"), `${await readFile(autoridade, "utf8")}\n${raizDaNuvem}`);

    // Algumas máquinas do GitHub já chegam com um programa delas na 443, só em 127.0.0.2, e ninguém mais abre a porta inteira (actions/runner-images#15496).
    // Não se mexe nele: aqui a nuvem abre a 443 nos dois endereços por onde o teste chega. Nas outras máquinas nada muda. O Traefik só abre um endereço por entrada, e todos vão por ele.
    const dividida = (await rodar("ss", ["-Htln", "sport = :443"])).split("\n").some(linha => linha.includes(` ${DA_MAQUINA} `)), AQUI = dividida && vizinho ? CASA : "127.0.0.1";
    if (dividida) console.log(`A 443 já é de um programa desta máquina em ${DA_MAQUINA}. A nuvem atende só em ${vizinho ? CASA : `127.0.0.1 e ${CASA}`}.`);

    let ocupantes = null;
    if (vizinho) {
      // O vizinho também atende qualquer nome que ninguém mais atenda, como faz quem mostra uma página própria de "não encontrado".
      const rotulos = objeto => Object.entries(objeto).flatMap(([nome, valor]) => ["--label", `${nome}=${valor}`]), rota = (nome, regra) => ({ [`traefik.http.routers.${nome}.rule`]: regra, [`traefik.http.routers.${nome}.entrypoints`]: "websecure", [`traefik.http.routers.${nome}.service`]: "vizinho" });
      const sistema = await ligar("vizinho", caddy, rotulos({ "traefik.enable": "true", ...rota("vizinho", `Host(\`${VIZINHO}\`)`), "traefik.http.routers.vizinho.tls.certresolver": "letsencrypt", ...rota("vizinho-qualquer", "HostRegexp(`^.+$`)"), "traefik.http.routers.vizinho-qualquer.tls": "true", "traefik.http.services.vizinho.loadbalancer.server.port": "8080" }), ["caddy", "respond", "--listen", ":8080", "--body", "sou o vizinho"]);
      const id = `${marca}-traefik`; await docker("run", "-d", "--name", id, "--network", "host", "--add-host", `pebble:${numero}`, "-e", "LEGO_CA_CERTIFICATES=/teste/pebble.pem", "-v", `${internet}:/teste:ro`, "-v", "/var/run/docker.sock:/var/run/docker.sock:ro", "-v", "/letsencrypt", TRAEFIK,
        "--providers.docker=true", "--providers.docker.exposedbydefault=false", "--entrypoints.web.address=:80", "--entrypoints.web.http.redirections.entrypoint.to=websecure", "--entrypoints.web.http.redirections.entrypoint.scheme=https", `--entrypoints.websecure.address=${dividida ? CASA : ""}:443`,
        "--certificatesresolvers.letsencrypt.acme.httpchallenge=true", "--certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=web", "--certificatesresolvers.letsencrypt.acme.email=dono@campeira.test", "--certificatesresolvers.letsencrypt.acme.storage=/letsencrypt/acme.json", "--certificatesresolvers.letsencrypt.acme.caserver=https://pebble:14000/dir");
      fechaduras.push(() => docker("rm", "-f", "-v", id)); ocupantes = { sistema, traefik: id };
    }

    // O repositório de onde o servidor baixa. Leva o que está nesta árvore, com um commit que só ensina a acreditar na internet de mentira.
    await mkdir(origem); await rodar("bash", ["-c", 'set -o pipefail; cd "$1" && git ls-files -z -co --exclude-standard | while IFS= read -r -d "" nome; do [ ! -e "$nome" ] || printf "%s\\0" "$nome"; done | tar --null -T - -c | tar -x -C "$2"', "copiar", raiz, origem]);
    const compose = join(origem, "infra/docker-compose.cloud.yml"), entrada = join(origem, "infra/nuvem/Caddyfile"), { rede: redeDaObra, argumentos = {} } = JSON.parse(process.env.NUVEM_OBRA ?? "{}");
    await writeFile(compose, trocar(await readFile(compose, "utf8"), [
      ['options: { max-size: 10m, max-file: "5" } }\n', `options: { max-size: 10m, max-file: "5" } }\n  extra_hosts: ["${DOMINIO}:${CASA}", ${vizinho ? `"${DOMINIO}:2001:db8::7", ` : ""}"${CORREIO.servidor}:${CASA}"]\n`],
      ["  environment:\n    NODE_ENV: production\n", "  networks: { default: {}, internet: {} }\n  environment:\n    NODE_ENV: production\n    NODE_EXTRA_CA_CERTS: /teste/autoridades.pem\n    RESTIC_CACERT: /teste/autoridades.pem\n"],
      ["    - ${CAMPEIRA_CONFIG:?}:/configuracao:ro\n", `    - \${CAMPEIRA_CONFIG:?}:/configuracao:ro\n    - ${internet}:/teste:ro\n`],
      ["      - ./Caddyfile:/etc/caddy/Caddyfile:ro\n", `      - ./Caddyfile:/etc/caddy/Caddyfile:ro\n      - ${internet}:/teste:ro\n`],
      ['networks: { default: { ipv4_address: "${CAMPEIRA_REDE:-172.30.77}.2" } }', 'networks: { default: { ipv4_address: "${CAMPEIRA_REDE:-172.30.77}.2" }, internet: {} }'],
      ["\nnetworks:\n  default:\n", `\nnetworks:\n  internet: { external: true, name: ${marca} }\n  default:\n`],
      ...(dividida ? [['ports: ["0.0.0.0:80:80", "0.0.0.0:443:443"]', `ports: ["0.0.0.0:80:80", "127.0.0.1:443:443", "${CASA}:443:443"]`]] : []),
      ['args: { DOMINIO: "${DOMINIO:?}", VERSAO: "${VERSAO:?}" }', `args: ${JSON.stringify({ DOMINIO: "${DOMINIO:?}", VERSAO: "${VERSAO:?}", ...argumentos })}${redeDaObra ? `\n      network: ${redeDaObra}` : ""}`],
    ]));
    await writeFile(entrada, trocar(await readFile(entrada, "utf8"), [["\temail {$EMAIL}\n", "\temail {$EMAIL}\n\tacme_ca https://pebble:14000/dir\n\tacme_ca_root /teste/pebble.pem\n"]]));
    if (dividida) { const comando = join(origem, "infra/nuvem/nuvem"); await writeFile(comando, trocar(await readFile(comando, "utf8"), [["awk '$4 !~", `awk '$4 != "${DA_MAQUINA}" && ($4 !~`], ["/^\\[::ffff:/'", "/^\\[::ffff:/)'"]])); }
    await git(origem, "init", "-q", "-b", "main"); await git(origem, "add", "-A"); await git(origem, "commit", "-q", "-m", "Versão de partida do teste"); await git(origem, "clone", "-q", origem, servidor);

    /** O comando como a pessoa digita. `respostas` é o que ela escreve quando ele pergunta. */
    const nuvem = (argumentos, { respostas = [], limite = 900_000, aoSair } = {}) => new Promise((pronto, falhou) => {
      const programa = existsSync(ATALHO) ? ATALHO : join(servidor, "infra/nuvem/nuvem"), processo = spawn(programa, argumentos, { env: { ...process.env, ...casa }, stdio: ["pipe", "pipe", "pipe"], timeout: limite, killSignal: "SIGKILL" });
      let saida = ""; for (const canal of [processo.stdout, processo.stderr]) canal.on("data", parte => { saida += parte.toString(); aoSair?.(parte.toString(), processo); if (process.env.NUVEM_MOSTRA) process.stdout.write(parte); });
      processo.on("error", falhou).on("close", codigo => pronto({ codigo, saida })); processo.stdin.on("error", () => undefined); processo.stdin.end(respostas.map(linha => `${linha}\n`).join(""));
    });
    /** Muda o repositório de origem, como quem envia código novo. Devolve a versão que o servidor vai mostrar. */
    const enviarCodigo = async (mensagem, mudar) => { await mudar(origem, trocar); await git(origem, "add", "-A"); await git(origem, "commit", "-q", "-m", mensagem); return (await git(origem, "rev-parse", "--short=10", "HEAD")).trim(); };
    const desfazerCodigo = () => git(origem, "revert", "--no-edit", "HEAD");

    // Quem chega de fora. O nome aponta para esta máquina, e o certificado é conferido como qualquer navegador conferiria.
    const confia = new Agent({ ca: raizDaNuvem, keepAlive: false, lookup: (_nome, opcoes, pronto) => { if (opcoes.all) pronto(null, [{ address: AQUI, family: 4 }]); else pronto(null, AQUI, 4); } });
    const pedir = (endereco, { method = "GET", headers = {}, body, prazo = 20_000 } = {}) => new Promise((pronto, falhou) => {
      request(endereco, { method, headers, agent: confia, timeout: prazo }, resposta => { const partes = []; resposta.on("data", parte => partes.push(parte)).on("end", () => { const corpo = Buffer.concat(partes); pronto({ ok: resposta.statusCode < 300, status: resposta.statusCode, headers: resposta.headers, corpo, texto: corpo.toString("utf8"), json: async () => JSON.parse(corpo.toString("utf8")) }); }).on("error", falhou); })
        .on("timeout", function vencer() { this.destroy(new Error("a nuvem não respondeu a tempo")); }).on("error", falhou).end(body);
    });
    const api = async (caminho, { token, dados, metodo = dados ? "POST" : "GET", cabecalhos = {} } = {}) => { const resposta = await pedir(`${ORIGEM}/api/v1${caminho}`, { method: metodo, headers: { ...(dados ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...cabecalhos }, ...(dados ? { body: JSON.stringify(dados) } : {}) }); return { status: resposta.status, corpo: resposta.texto ? JSON.parse(resposta.texto) : null }; };

    /**
     * Navegador que só acredita na autoridade que assinou o endereço da nuvem.
     * Ele mora na mesma máquina que o servidor, e cada contêiner que nasce muda a rede dela: em HTTP/2 o Chrome derruba o que estiver no meio (ERR_NETWORK_CHANGED), o que não acontece com quem chega de fora.
     */
    const confiado = join(pasta, "navegador"), cofre = join(confiado, ".pki/nssdb"); await mkdir(cofre, { recursive: true }); await writeFile(join(pasta, "raiz-da-nuvem.pem"), raizDaNuvem);
    await rodar("certutil", ["-d", `sql:${cofre}`, "-N", "--empty-password"]); await rodar("certutil", ["-d", `sql:${cofre}`, "-A", "-t", "C,,", "-n", "nuvem", "-i", join(pasta, "raiz-da-nuvem.pem")]);
    const abrirNavegador = async (opcoes = {}) => {
      const navegador = await chromium.launch({ headless: true, env: { ...process.env, HOME: confiado }, args: ["--no-proxy-server", "--disable-http2", `--host-resolver-rules=MAP ${DOMINIO} ${AQUI}`], ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) });
      const contexto = await navegador.newContext({ locale: "pt-BR", timezoneId: "America/Sao_Paulo", viewport: { width: 1280, height: 900 }, ...opcoes }); contexto.setDefaultTimeout(20_000); return { navegador, contexto };
    };
    /** Um servidor vazio no lugar do que se perdeu: outra pasta, outro clone, nada do anterior. */
    const servidorNovo = async () => { await sumirComOServidor(); servidor = join(pasta, "servidor-novo"); casa = { CAMPEIRA_CONFIG: join(pasta, "etc-novo"), CAMPEIRA_DADOS: join(pasta, "var-novo") }; await git(origem, "clone", "-q", origem, servidor); };
    const dados = (...partes) => join(casa.CAMPEIRA_DADOS, ...partes), configuracao = async () => Object.fromEntries((await readFile(join(casa.CAMPEIRA_CONFIG, "nuvem.env"), "utf8")).split("\n").filter(linha => /^[A-Z]/.test(linha)).map(linha => [linha.slice(0, linha.indexOf("=")), linha.slice(linha.indexOf("=") + 1)]));
    const servico = async nome => (await docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJETO}`, "--filter", `label=com.docker.compose.service=${nome}`, "--filter", "label=com.docker.compose.oneoff=False")).trim();
    return { pasta, origem, internet, nuvem, enviarCodigo, desfazerCodigo, pedir, api, abrirNavegador, servidorNovo, dados, configuracao, servico, cartas, correio, sinais, balde, ocupantes, raizDaNuvem, CASA, AQUI, marca, rodar, get servidor() { return servidor; }, fechar };
  } catch (erro) { await fechar().catch(() => undefined); throw erro; }
}
