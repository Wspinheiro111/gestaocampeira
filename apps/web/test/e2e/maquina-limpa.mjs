import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer, request as requestSeguro } from "node:https";
import { createServer as escutar } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { raiz } from "./servicos.mjs";

/*
 * Um parque de verdade, menos o parque: a nuvem atrás de um endereço https, e computadores com Ubuntu recém-instalado numa rede local só deles.
 * Cada computador é um contêiner com systemd, que instala com o mesmo comando que o painel mostra. O certificado da nuvem é de mentira, e só nisso a máquina é preparada.
 */
export const NUVEM = "https://nuvem.teste:8443", PORTAL = "https://portal.teste", REDE = "192.168.77.0/24", ROTEADOR = "192.168.77.1";
const IMAGEM = process.env.IMAGEM_MAQUINA_LIMPA || "campeira-maquina-limpa", executar = promisify(execFile), AMPLO = { maxBuffer: 32 * 1024 * 1024 };
const docker = async (argumentos, opcoes = {}) => (await executar("docker", argumentos, { ...AMPLO, timeout: 300_000, ...opcoes })).stdout;
const openssl = argumentos => executar("openssl", argumentos, AMPLO);

/** O pacote que a nuvem de verdade entregaria, montado agora com o que está no repositório. Se nada mudou, o de antes serve. */
export async function montarPacote() {
  const pasta = process.env.PACOTE_DO_PARQUE || join(raiz, "dist/parque-teste");
  await executar("node", ["infra/parque/montar-pacote.mjs", "--saida", pasta], { ...AMPLO, cwd: raiz, env: { ...process.env, NEXT_PUBLIC_CLOUD_API_URL: NUVEM, NEXT_PUBLIC_PORTAL_URL: PORTAL }, timeout: 900_000 });
  return { pasta, ...JSON.parse(await readFile(join(pasta, "manifesto.json"), "utf8")) };
}
/** Outra versão do mesmo programa, com `mudar` podendo estragá-la, para provar a atualização e a volta. */
export async function outraVersao(pacote, destino, versao, mudar = async () => {}) {
  const oficina = await mkdtemp(join(destino, "..", "versao-")), arquivo = `campeira-parque-${versao}.tar.gz`;
  try {
    await executar("tar", ["-xzf", join(pacote.pasta, pacote.arquivo), "-C", oficina], AMPLO); await writeFile(join(oficina, "versao"), `${versao}\n`); await mudar(oficina);
    await mkdir(destino, { recursive: true }); await executar("tar", ["-I", "gzip -1", "--owner=0", "--group=0", "-cf", join(destino, arquivo), "-C", oficina, "."], AMPLO);
    const conteudo = await readFile(join(destino, arquivo));
    await writeFile(join(destino, "manifesto.json"), JSON.stringify({ versao, sistema: "linux-x64", arquivo, bytes: conteudo.length, sha256: createHash("sha256").update(conteudo).digest("hex") }));
  } finally { await rm(oficina, { recursive: true, force: true }); }
}
export const copiarPacote = async (pacote, destino) => { await mkdir(destino, { recursive: true }); for (const nome of [pacote.arquivo, "manifesto.json"]) await cp(join(pacote.pasta, nome), join(destino, nome)); };

/** A nuvem que roda nesta máquina, sem nada em volta, ganha aqui o endereço https que ela teria na internet. */
async function internetDoParque({ pasta, origemNuvem }) {
  const autoridade = join(pasta, "internet.crt"), chaveAutoridade = join(pasta, "internet.key"), chave = join(pasta, "nuvem.key"), pedido = join(pasta, "nuvem.csr"), certificado = join(pasta, "nuvem.crt"), extensao = join(pasta, "nuvem.ext");
  await openssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", chaveAutoridade, "-out", autoridade, "-days", "2", "-subj", "/CN=Internet de teste", "-addext", "basicConstraints=critical,CA:TRUE"]);
  await openssl(["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", chave, "-out", pedido, "-subj", "/CN=nuvem.teste"]); await writeFile(extensao, "subjectAltName=DNS:nuvem.teste\n");
  await openssl(["x509", "-req", "-in", pedido, "-CA", autoridade, "-CAkey", chaveAutoridade, "-CAcreateserial", "-days", "2", "-extfile", extensao, "-out", certificado]);

  // A internet do parque: some, volta e pode cair no meio de um arquivo grande.
  const alvo = new URL(origemNuvem), conexoes = new Set(), internet = { ligada: true, cairDepoisDe: null, pedidos: [] };
  const entrada = createServer({ key: await readFile(chave), cert: await readFile(certificado) }, (pedidoRecebido, resposta) => {
    internet.pedidos.push({ caminho: pedidoRecebido.url, faixa: pedidoRecebido.headers.range ?? null });
    const adiante = request({ host: alvo.hostname, port: alvo.port, method: pedidoRecebido.method, path: pedidoRecebido.url, headers: pedidoRecebido.headers }, origem => {
      resposta.writeHead(origem.statusCode, origem.headers); let enviados = 0;
      origem.on("data", parte => {
        enviados += parte.length;
        if (internet.cairDepoisDe !== null && enviados > internet.cairDepoisDe) { internet.cairDepoisDe = null; origem.destroy(); resposta.socket?.destroy(); return; }
        if (!resposta.write(parte)) { origem.pause(); resposta.once("drain", () => origem.resume()); }
      }).on("end", () => resposta.end()).on("error", () => resposta.socket?.destroy());
    });
    adiante.on("error", () => resposta.socket?.destroy()); pedidoRecebido.pipe(adiante);
  });
  entrada.on("connection", conexao => { if (!internet.ligada) { conexao.destroy(); return; } conexoes.add(conexao); conexao.on("close", () => conexoes.delete(conexao)).on("error", () => undefined); });
  await new Promise((resolve, reject) => { entrada.once("error", reject); entrada.listen(8443, "0.0.0.0", resolve); });
  const derrubar = () => { for (const conexao of conexoes) conexao.destroy(); };
  return {
    dominio: "nuvem.teste", autoridade, internet, cortarInternet: () => { internet.ligada = false; derrubar(); }, voltarInternet: () => { internet.ligada = true; },
    fechar: async () => { derrubar(); await new Promise(resolve => entrada.close(resolve)); },
  };
}

/** `publicada`: a nuvem que já atende em https nas portas desta máquina, com o domínio dela, o endereço em que ela atende e o arquivo da autoridade que assinou o certificado. */
export async function montarParque({ pasta, origemNuvem, publicada = null }) {
  const { dominio, endereco = ROTEADOR, autoridade, fechar: fecharInternet = async () => undefined, ...internet } = publicada ?? await internetDoParque({ pasta, origemNuvem });

  const marca = `campeira-${process.pid}`, maquinas = new Set(), soCgroup1 = (await docker(["info", "-f", "{{.CgroupVersion}}"])).trim() === "1";
  if (!process.env.IMAGEM_MAQUINA_LIMPA) await docker(["image", "inspect", IMAGEM]).catch(() => docker(["build", "-q", "-t", IMAGEM, join(raiz, "infra/parque/teste")], { timeout: 600_000 }));
  await docker(["network", "create", "--subnet", REDE, "--gateway", ROTEADOR, marca]);

  async function ligarMaquina(nome, ip) {
    const id = `${marca}-${nome}`;
    await docker(["run", "-d", "--name", id, "--hostname", nome, "--network", marca, "--ip", ip, "--add-host", `${dominio}:${endereco}`, "--privileged", "--tmpfs", "/run", "--tmpfs", "/tmp:exec", ...(soCgroup1 ? ["--cgroupns=host", "-v", "/sys/fs/cgroup:/sys/fs/cgroup:rw"] : ["--cgroupns=private"]), IMAGEM]);
    maquinas.add(id);
    const rodar = (comando, { usuario = "root", limite = 300_000 } = {}) => docker(["exec", "-u", usuario, id, "bash", "-c", comando], { timeout: limite });
    for (let vez = 0; ; vez++) { const estado = await rodar("systemctl is-system-running || true").catch(() => ""); if (/running|degraded/.test(estado)) break; assert.ok(vez < 60, `${nome} não ligou: ${estado}`); await new Promise(resolve => setTimeout(resolve, 500)); }
    // Só isto a máquina de teste tem a mais: acreditar no certificado da nuvem de mentira.
    await docker(["cp", autoridade, `${id}:/usr/local/share/ca-certificates/internet-de-teste.crt`]);
    await rodar("update-ca-certificates >/dev/null 2>&1; echo NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/internet-de-teste.crt >> /etc/environment; mkdir -p /etc/systemd/system.conf.d; printf '[Manager]\\nDefaultEnvironment=NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/internet-de-teste.crt\\n' > /etc/systemd/system.conf.d/teste.conf; systemctl daemon-reexec");
    /** Roda como quem usa o computador e devolve tudo o que apareceu, com o código de saída. Sem teclado, o programa não pergunta nada. */
    const digitar = async (comando, { limite = 600_000 } = {}) => {
      try { const { stdout, stderr } = await executar("docker", ["exec", "-u", "secretaria", "-w", "/home/secretaria", id, "bash", "-c", `${comando} 2>&1`], { ...AMPLO, timeout: limite }); return { codigo: 0, saida: stdout + stderr }; }
      catch (erro) { if (typeof erro.code !== "number") throw erro; return { codigo: erro.code, saida: `${erro.stdout}${erro.stderr}` }; }
    };
    /** O mesmo, com teclado: cada resposta é dada quando a pergunta aparece. */
    const conversar = (comando, respostas, { limite = 600_000 } = {}) => new Promise((resolve, reject) => {
      const processo = spawn("script", ["-qfec", `docker exec -it -u secretaria -w /home/secretaria ${id} bash -c '${comando}'`, "/dev/null"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, TERM: "xterm" } }), fila = [...respostas];
      let saida = "", lido = 0; const prazo = setTimeout(() => { processo.kill("SIGKILL"); reject(new Error(`Não terminou a tempo. Apareceu até aqui:\n${saida}`)); }, limite);
      processo.stdout.on("data", parte => { saida += parte.toString(); const [proxima] = fila; if (!proxima) return; const achado = saida.slice(lido).search(proxima[0]); if (achado < 0) return; lido = saida.length; fila.shift(); setTimeout(() => processo.stdin.write(`${proxima[1]}\n`), 150); });
      processo.once("error", reject).once("close", codigo => { clearTimeout(prazo); if (fila.length) reject(new Error(`Faltou perguntar ${fila[0][0]}:\n${saida}`)); else resolve({ codigo, saida }); });
    });
    /** Tirar da tomada é diferente de desligar: nada é avisado. */
    const puxarDaTomada = () => docker(["kill", "-s", "KILL", id]), religar = async () => { await docker(["start", id]); for (let vez = 0; vez < 60; vez++) { if (/running|degraded/.test(await rodar("systemctl is-system-running || true").catch(() => ""))) return; await new Promise(resolve => setTimeout(resolve, 500)); } throw new Error(`${nome} não voltou.`); };
    return { id, nome, ip, rodar, digitar, conversar, puxarDaTomada, religar, trocarNumero: async novo => { await docker(["network", "disconnect", marca, id]); await docker(["network", "connect", "--ip", novo, marca, id]); }, tirarDaRede: () => docker(["network", "disconnect", marca, id]), porNaRede: numero => docker(["network", "connect", "--ip", numero, marca, id]) };
  }
  /** Casa de um navegador que só acredita no certificado baixado do parque, como um tablet depois do passo a passo. */
  async function casaDoAparelho(nome, certificadoDer) {
    const casa = join(pasta, `aparelho-${nome}`), cofre = join(casa, ".pki/nssdb"), arquivo = join(pasta, `${nome}.crt`); await mkdir(cofre, { recursive: true }); await writeFile(arquivo, certificadoDer);
    await executar("certutil", ["-d", `sql:${cofre}`, "-N", "--empty-password"]); await executar("certutil", ["-d", `sql:${cofre}`, "-A", "-t", "C,,", "-n", nome, "-i", arquivo]); return casa;
  }
  /** Fala com o computador do parque como um aparelho que confia nele: pelo número da rede e pelo certificado dele, sem atalho. */
  const aparelhoConfiado = certificadoPem => (ip, caminho, { token, dados, metodo = dados ? "POST" : "GET" } = {}) => new Promise((resolve, reject) => {
    requestSeguro({ host: ip, path: caminho, method: metodo, ca: certificadoPem, agent: false, timeout: 15_000, headers: { ...(dados ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) } }, resposta => {
      let corpo = ""; resposta.setEncoding("utf8").on("data", parte => { corpo += parte; }).on("end", () => { resolve({ status: resposta.statusCode, corpo }); });
    }).once("timeout", function vencer() { this.destroy(new Error(`${ip} não respondeu.`)); }).once("error", reject).end(dados ? JSON.stringify(dados) : undefined);
  });
  /** Impressora de rede que guarda o que recebeu. Atende na mesma rede dos computadores, na porta das térmicas. */
  const papeis = [], impressora = escutar(conexao => { const partes = []; conexao.on("data", parte => partes.push(parte)).on("close", () => { if (partes.length) papeis.push(Buffer.concat(partes)); }).on("error", () => undefined); });
  const ligarImpressora = async () => { await new Promise((resolve, reject) => { impressora.once("error", reject); impressora.listen(9100, ROTEADOR, resolve); }); return papeis; };
  const fechar = async () => {
    if (impressora.listening) await new Promise(resolve => impressora.close(resolve));
    for (const id of maquinas) await docker(["rm", "-f", "-v", id]).catch(() => undefined);
    await docker(["network", "rm", marca]).catch(() => undefined); await fecharInternet();
  };
  return { ligarMaquina, casaDoAparelho, aparelhoConfiado, ligarImpressora, ...internet, diario: async ({ id }) => docker(["exec", id, "journalctl", "-u", "campeira-*", "-n", "60", "--no-pager", "-o", "cat"]).catch(erro => erro.message), fechar };
}
