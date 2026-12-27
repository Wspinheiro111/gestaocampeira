import { X509Certificate, createPrivateKey, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { numeroAutoridade } from "@gestao-campeira/api/autoridade";
import { rodar } from "./sistema.js";

/*
 * O navegador só guarda armada sem rede em endereço HTTPS, e só abre HTTPS sem susto se confiar em quem assinou o certificado. Quem assina aqui é a
 * autoridade do CTG, com uma chave que a nuvem entrega na instalação: a mesma em todos os computadores do CTG, para o tablet que confia em um aceitar o reserva.
 *
 * As datas são folgadas de propósito, porque tablet que ficou meses na gaveta liga com o relógio atrasado. A do certificado do computador fica abaixo dos
 * 398 dias que os navegadores aceitam, e o vigia renova sozinho.
 */
const DIA = 86_400_000, INICIO_RAIZ = "20250101000000Z", FIM_RAIZ = "20491231235959Z";
const ATRASO_DIAS = 30, VALIDADE_DIAS = 360, RENOVAR_DIAS = 60;
export const NOMES = ["campeira.local", "localhost"];

const comoData = (data: Date) => `${data.toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`;
const nomeAutoridade = (chave: string) => `/O=Gestao Campeira/CN=Gestao Campeira - Parque ${numeroAutoridade(chave)}`;
const configuracao = (pasta: string, ips: readonly string[]) => `[ca]
default_ca = parque
[parque]
database = ${pasta}/indice
new_certs_dir = ${pasta}
rand_serial = yes
unique_subject = no
default_md = sha256
policy = livre
preserve = yes
copy_extensions = none
[livre]
organizationName = supplied
commonName = supplied
[req]
distinguished_name = vazio
[vazio]
[raiz]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
nameConstraints = @faixas
[faixas]
permitted;IP.1 = 10.0.0.0/255.0.0.0
permitted;IP.2 = 172.16.0.0/255.240.0.0
permitted;IP.3 = 192.168.0.0/255.255.0.0
permitted;IP.4 = 127.0.0.0/255.0.0.0
${NOMES.map((nome, i) => `permitted;DNS.${i + 1} = ${nome}`).join("\n")}
[folha]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always
subjectAltName = @nomes
[nomes]
${[...new Set([...ips, "127.0.0.1"])].map((ip, i) => `IP.${i + 1} = ${ip}`).join("\n")}
${NOMES.map((nome, i) => `DNS.${i + 1} = ${nome}`).join("\n")}
`;

/** O `openssl` trabalha com arquivos. Eles ficam numa pasta que só o dono lê e somem no fim, dê certo ou não. */
async function comOpenssl<T>(ips: readonly string[], usar: (pasta: string, conf: string) => Promise<T>): Promise<T> {
  const pasta = await mkdtemp(join(tmpdir(), "campeira-certificado-")), conf = join(pasta, "openssl.cnf");
  try { await writeFile(conf, configuracao(pasta, ips)); await writeFile(join(pasta, "indice"), ""); return await usar(pasta, conf); }
  finally { await rm(pasta, { recursive: true, force: true }); }
}
/** O certificado que os aparelhos instalam. `chave` é o texto da chave da autoridade. */
export const criarRaiz = (chave: string): Promise<string> => comOpenssl([], async (pasta, conf) => {
  const arquivoChave = join(pasta, "autoridade.key"), pedido = join(pasta, "raiz.csr"), pronto = join(pasta, "raiz.crt");
  await writeFile(arquivoChave, chave, { mode: 0o600 });
  await rodar("openssl", ["req", "-new", "-config", conf, "-key", arquivoChave, "-subj", nomeAutoridade(chave), "-out", pedido]);
  await rodar("openssl", ["ca", "-batch", "-notext", "-config", conf, "-selfsign", "-keyfile", arquivoChave, "-in", pedido, "-out", pronto, "-extensions", "raiz", "-startdate", INICIO_RAIZ, "-enddate", FIM_RAIZ]);
  return new X509Certificate(await readFile(pronto)).toString();
});
export type Folha = { chave: string; certificado: string };
/** O certificado deste computador, para os números em que ele atende. */
export const criarFolha = ({ autoridade, raiz, ips, agora = new Date() }: { autoridade: string; raiz: string; ips: readonly string[]; agora?: Date }): Promise<Folha> => comOpenssl(ips, async (pasta, conf) => {
  const { privateKey: chave } = generateKeyPairSync("ec", { namedCurve: "prime256v1", publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  const em = (nome: string) => join(pasta, nome);
  await writeFile(em("autoridade.key"), autoridade, { mode: 0o600 }); await writeFile(em("raiz.crt"), raiz); await writeFile(em("folha.key"), chave, { mode: 0o600 });
  await rodar("openssl", ["req", "-new", "-config", conf, "-key", em("folha.key"), "-subj", "/O=Gestao Campeira/CN=Computador do parque", "-out", em("folha.csr")]);
  await rodar("openssl", ["ca", "-batch", "-notext", "-config", conf, "-keyfile", em("autoridade.key"), "-cert", em("raiz.crt"), "-in", em("folha.csr"), "-out", em("folha.crt"), "-extensions", "folha",
    "-startdate", comoData(new Date(agora.getTime() - ATRASO_DIAS * DIA)), "-enddate", comoData(new Date(agora.getTime() + VALIDADE_DIAS * DIA))]);
  return { chave, certificado: new X509Certificate(await readFile(em("folha.crt"))).toString() };
});

/** O par serve para atender nestes números hoje, assinado por esta raiz e longe de vencer? */
export function folhaServe(folha: Folha | null, raiz: string, ips: readonly string[], agora = new Date()): boolean {
  if (!folha) return false;
  try {
    const certificado = new X509Certificate(folha.certificado), daRaiz = new X509Certificate(raiz);
    return certificado.checkIssued(daRaiz) && certificado.verify(daRaiz.publicKey) && certificado.checkPrivateKey(createPrivateKey(folha.chave)) && ips.every((ip) => certificado.checkIP(ip) === ip)
      && Date.parse(certificado.validFrom) <= agora.getTime() && Date.parse(certificado.validTo) - agora.getTime() > RENOVAR_DIAS * DIA;
  } catch { return false; }
}
/** A raiz guardada foi feita com esta chave? Se não foi, os aparelhos recusariam o que ela assina. */
export function raizServe(raiz: string | null, chave: string): raiz is string {
  try { return raiz !== null && new X509Certificate(raiz).checkPrivateKey(createPrivateKey(chave)); } catch { return false; }
}
export const numeroDaRaiz = (raiz: string): string => numeroAutoridade(new X509Certificate(raiz).publicKey);
