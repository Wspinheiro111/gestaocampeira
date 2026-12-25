import { X509Certificate, generateKeyPairSync } from "node:crypto";
import { createServer, get } from "node:https";
import { v7 } from "uuid";
import { describe, expect, it } from "vitest";
import { criarFolha, criarRaiz, folhaServe, numeroDaRaiz, raizServe } from "../src/parque/certificado.js";
import { avaliarDisco, avaliarEnergia, avaliarRede, avaliarRelogio } from "../src/parque/conferencia.js";
import { ambienteDoHub, comoAmbiente, paginaDoParque } from "../src/parque/configuracao.js";
import type { Configuracao } from "../src/parque/configuracao.js";
import { SEM_MEMORIA, comoEndereco, escolherEndereco, faixa, lembrar, lerPlacas, naFaixa, placasUsaveis, vizinhos } from "../src/parque/rede.js";
import type { MemoriaRede, Placa } from "../src/parque/rede.js";

const placa = (nome: string, enderecos: Placa["enderecos"], extra: Partial<Placa> = {}): Placa => ({ nome, semFio: false, ativa: true, enderecos, ...extra });
const CASA = [{ ip: "192.168.0.23", prefixo: 24 }], GB = 1024 ** 3;

describe("endereço do parque", () => {
  it("calcula a rede e os números dela", () => {
    expect([faixa("192.168.77.200", 24), faixa("10.7.255.1", 8), faixa("172.16.5.130", 25)]).toEqual(["192.168.77.0/24", "10.0.0.0/8", "172.16.5.128/25"]);
    expect([naFaixa("192.168.77.9", "192.168.77.0/24"), naFaixa("192.168.78.9", "192.168.77.0/24")]).toEqual([true, false]);
    expect(vizinhos("192.168.1.248/29")).toEqual(["192.168.1.249", "192.168.1.250", "192.168.1.251", "192.168.1.252", "192.168.1.253", "192.168.1.254"]);
  });

  it("lê as placas do Linux e deixa de fora as que não chegam nos tablets", () => {
    const comum = { flags: ["BROADCAST", "UP", "LOWER_UP"] }, em = (local: string, prefixlen = 24, family = "inet") => ({ family, local, prefixlen });
    const lidas = lerPlacas(JSON.stringify([
      { ifname: "lo", ...comum, addr_info: [em("127.0.0.1", 8)] }, { ifname: "docker0", ...comum, addr_info: [em("172.17.0.1", 16)] }, { ifname: "tailscale0", ...comum, addr_info: [em("10.9.0.1", 32)] },
      { ifname: "enp3s0", ...comum, addr_info: [em("192.168.0.23"), em("fe80::1", 64, "inet6")] }, { ifname: "wlp2s0", ...comum, addr_info: [em("192.168.0.40")] },
      { ifname: "enp4s0", flags: ["BROADCAST", "UP"], addr_info: [] }, { ifname: "wwan0", ...comum, addr_info: [em("177.20.1.9", 24)] },
    ]), new Set(["wlp2s0"]));
    expect(lidas).toEqual([placa("enp3s0", CASA), placa("wlp2s0", [{ ip: "192.168.0.40", prefixo: 24 }], { semFio: true }), placa("enp4s0", [], { ativa: false }), placa("wwan0", [])]);
    expect(placasUsaveis([...lidas].reverse(), SEM_MEMORIA).map(({ nome }) => nome)).toEqual(["enp3s0", "wlp2s0"]);
    expect(placasUsaveis(lidas, { ...SEM_MEMORIA, placa: "wlp2s0" }).map(({ nome }) => nome)).toEqual(["wlp2s0", "enp3s0"]);
  });

  it("mantém o primeiro número da rede quando o roteador dá outro, e volta a ele depois de passar por outra rede", () => {
    const primeiro = escolherEndereco([placa("enp3s0", CASA)], SEM_MEMORIA);
    expect(primeiro).toMatchObject({ ip: "192.168.0.23", doRoteador: "192.168.0.23", faixa: "192.168.0.0/24" });
    if (!primeiro) throw new Error("Sem endereço.");
    const memoria = lembrar(SEM_MEMORIA, primeiro), mudado = [placa("enp3s0", [{ ip: "192.168.0.99", prefixo: 24 }])];
    expect(escolherEndereco(mudado, memoria)).toMatchObject({ ip: "192.168.0.23", doRoteador: "192.168.0.99" });
    const noSitio = escolherEndereco([placa("enp3s0", [{ ip: "10.0.0.5", prefixo: 24 }])], memoria);
    expect(noSitio).toMatchObject({ ip: "10.0.0.5", doRoteador: "10.0.0.5" });
    if (!noSitio) throw new Error("Sem endereço.");
    expect(escolherEndereco(mudado, lembrar(memoria, noSitio))?.ip).toBe("192.168.0.23");
  });

  it("não confunde com o do roteador o número que ele mesmo acrescentou", () => {
    const memoria: MemoriaRede = { ...SEM_MEMORIA, oficial: "192.168.0.23", manter: { "192.168.0.0/24": "192.168.0.23" }, acrescentado: { placa: "enp3s0", ip: "192.168.0.23", prefixo: 24 } };
    expect(escolherEndereco([placa("enp3s0", [...CASA, { ip: "192.168.0.99", prefixo: 24 }])], memoria)).toMatchObject({ ip: "192.168.0.23", doRoteador: "192.168.0.99" });
    // Só o que ele acrescentou não prova que a rede está de pé.
    expect(escolherEndereco([placa("enp3s0", CASA)], memoria)).toBeNull();
    expect(escolherEndereco([placa("enp3s0", CASA, { ativa: false })], SEM_MEMORIA)).toBeNull();
  });

  it("só aceita endereço de rede local", () => {
    expect(comoEndereco("192.168.0.23")).toBe("https://192.168.0.23");
    expect(() => comoEndereco("177.20.1.9")).toThrow();
  });
});

describe("certificado do parque", () => {
  const novaChave = () => generateKeyPairSync("ec", { namedCurve: "prime256v1", publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } }).privateKey;
  const DIA = 86_400_000;

  it("a mesma chave faz no reserva uma raiz que aceita o que o principal assinou, e o contrário", async () => {
    const autoridade = novaChave(), [principal, reserva] = [await criarRaiz(autoridade), await criarRaiz(autoridade)], ips = ["192.168.0.23"];
    expect([raizServe(principal, autoridade), raizServe(principal, novaChave()), raizServe(null, autoridade), raizServe("estragada", autoridade)]).toEqual([true, false, false, false]);
    expect(numeroDaRaiz(principal)).toBe(numeroDaRaiz(reserva));
    const folha = await criarFolha({ autoridade, raiz: principal, ips });
    expect([folhaServe(folha, principal, ips), folhaServe(folha, reserva, ips), folhaServe(folha, await criarRaiz(novaChave()), ips)]).toEqual([true, true, false]);

    // Quem confere é o próprio TLS, como no tablet: o número certo passa, o de fora não.
    const servidor = createServer({ key: folha.chave, cert: folha.certificado }, (_pedido, resposta) => { resposta.end("ok"); });
    await new Promise<void>((resolve) => { servidor.listen(0, "127.0.0.1", resolve); });
    try {
      const endereco = servidor.address();
      if (!endereco || typeof endereco === "string") throw new Error("Servidor de teste sem porta.");
      const { port } = endereco;
      const abrir = (raiz: string) => new Promise<number | undefined>((resolve, reject) => { get({ host: "127.0.0.1", port, ca: raiz, agent: false }, (resposta) => { resposta.resume(); resolve(resposta.statusCode); }).once("error", reject); });
      await expect(abrir(reserva)).resolves.toBe(200);
      await expect(abrir(await criarRaiz(novaChave()))).rejects.toThrow();
    } finally { await new Promise((resolve) => { servidor.close(resolve); }); }
  });

  it("renova antes de vencer, quando muda o número e quando a chave não é a dele", async () => {
    const autoridade = novaChave(), raiz = await criarRaiz(autoridade), agora = new Date(), folha = await criarFolha({ autoridade, raiz, ips: ["192.168.0.23"], agora });
    const daqui = (dias: number) => folhaServe(folha, raiz, ["192.168.0.23"], new Date(agora.getTime() + dias * DIA));
    expect([daqui(0), daqui(-29), daqui(299), daqui(-31), daqui(301)]).toEqual([true, true, true, false, false]);
    expect([folhaServe(folha, raiz, ["192.168.0.24"]), folhaServe({ ...folha, chave: novaChave() }, raiz, ["192.168.0.23"]), folhaServe(null, raiz, [])]).toEqual([false, false, false]);
    const { validFrom, validTo } = new X509Certificate(folha.certificado);
    expect((Date.parse(validTo) - Date.parse(validFrom)) / DIA).toBeLessThanOrEqual(398);
  });
});

describe("configuração dos programas", () => {
  const configuracao: Configuracao = {
    nuvem: "https://api.rodeio.example", maquina: "secretaria-01", codigo: "x", impressora: { modo: "TCP", host: "192.168.0.50", porta: 9100 }, papel: { larguraMm: 58, codificacao: "cp850" },
    computador: { device_id: v7(), nome: "Notebook", entidade: "CTG de Teste", token: "senha-deste-computador-com-mais-de-32", jwt_secret: "segredo-das-sessoes-com-mais-de-32-caracteres", portal_url: "https://rodeio.example" },
  };

  it("entrega ao Hub o mesmo que uma instalação à mão", () => {
    const texto = ambienteDoHub(configuracao, "https://192.168.0.23");
    for (const linha of [`HUB_SYNC_TOKEN="${configuracao.computador.token}"`, `HUB_DEVICE_ID="${configuracao.computador.device_id}"`, 'WEB_ORIGIN="https://192.168.0.23"', 'PRINTER_MODE="TCP"', 'PRINTER_TCP_HOST="192.168.0.50"', 'PRINTER_WIDTH_MM="58"', 'NODE_ENV="production"']) expect(texto.split("\n")).toContain(linha);
    expect(ambienteDoHub({ ...configuracao, impressora: { modo: "PREVIEW_ONLY" } }, "https://192.168.0.23")).not.toContain("PRINTER_TCP");
  });
  it.each(['a"b', "a\\b", "a$b", "a`b", "a\nb", "ação"])("recusa valor que o systemd leria de outro jeito: %j", (valor) => { expect(() => comoAmbiente({ SENHA: valor })).toThrow("SENHA"); });
  it("a página do certificado mostra o nome do CTG como texto", () => {
    const pagina = paginaDoParque({ endereco: "https://192.168.0.23", entidade: `CTG <script>alert("x")</script> & Cia`, numero: "24E9518A" });
    expect(pagina).not.toContain("<script>"); expect(pagina).toContain("Gestao Campeira - Parque 24E9518A"); expect(pagina).toContain('href="https://192.168.0.23"');
  });
});

describe("conferência", () => {
  const rede = (doRoteador: string, extra: Partial<Placa> = {}, conflito = false) => ({ endereco: { placa: placa("enp3s0", CASA, extra), ip: "192.168.0.23", prefixo: 24, faixa: "192.168.0.0/24", doRoteador }, memoria: SEM_MEMORIA, conflito });
  it("a rede: cabo, Wi-Fi, número mudado, endereço tomado e rede caída", () => {
    expect([avaliarRede(rede("192.168.0.23")), avaliarRede(rede("192.168.0.23", { semFio: true })), avaliarRede(rede("192.168.0.99", {}, true)), avaliarRede(null)].map(([situacao]) => situacao)).toEqual(["OK", "ATENCAO", "FALHA", "FALHA"]);
    expect(avaliarRede(rede("192.168.0.99"))).toEqual(["OK", expect.stringContaining("manteve o que os aparelhos conhecem")]);
  });
  it("o relógio, com e sem internet", () => {
    expect([avaliarRelogio(0, false), avaliarRelogio(-90_000, true), avaliarRelogio(6 * 60_000, true), avaliarRelogio(null, true), avaliarRelogio(null, false)].map(([situacao]) => situacao)).toEqual(["OK", "ATENCAO", "FALHA", "OK", "ATENCAO"]);
    expect([avaliarRelogio(-90_000, true)[1], avaliarRelogio(6 * 60_000, true)[1]]).toEqual([expect.stringContaining("atrasado"), expect.stringContaining("adiantado")]);
  });
  it("o disco e a energia", () => {
    expect([avaliarDisco(0.4 * GB), avaliarDisco(2 * GB), avaliarDisco(20 * GB)].map(([situacao]) => situacao)).toEqual(["FALHA", "ATENCAO", "OK"]);
    const bateria = { tipo: "Battery", ligada: false }, tomada = (ligada: boolean) => ({ tipo: "Mains", ligada });
    expect([avaliarEnergia([bateria, tomada(true)], false), avaliarEnergia([bateria, tomada(false)], false), avaliarEnergia([bateria, tomada(true)], true)].map(([situacao]) => situacao)).toEqual(["OK", "ATENCAO", "ATENCAO"]);
    expect(avaliarEnergia([], false)).toEqual(["OK", expect.stringContaining("Sem bateria")]);
  });
});
