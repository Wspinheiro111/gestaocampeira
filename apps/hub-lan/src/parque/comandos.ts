import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { v7 } from "uuid";
import { z } from "zod";
import { codigoDigitadoSchema, conferenciaParqueSchema, utcTimestampSchema } from "@gestao-campeira/contracts";
import type { ConferenciaParque, RodeiosDoComputador, SituacaoHub } from "@gestao-campeira/contracts";
import { pedirAoHub } from "../comando.js";
import { numeroDaRaiz } from "./certificado.js";
import { conferir, escrever, mesmaSituacao, temFalha } from "./conferencia.js";
import { ARQUIVOS, PAPEL_COMUM, SERVICOS, VIGIA, gravarSegredo, impressoraSchema, lerArquivo, lerConfiguracao, pedidoSchema } from "./configuracao.js";
import type { Configuracao, Impressora } from "./configuracao.js";
import { PORTA_IMPRESSORA, criarFilaUsb, imprimirTeste, nomeDaImpressora, procurarNaRede, procurarNoCabo } from "./impressora.js";
import { abrirFirewall, aplicar, confiarAqui, conferirPortas, copiarBanco, esvaziarBanco, gravarServicos, ligarVersao, limparVersoes, naoDormir, parar, prepararPastas, reiniciar, versaoLigada, voltarBanco } from "./maquina.js";
import { consultarNuvem, contarSituacao, pedirIdentidade, situacaoDoHub } from "./nuvem.js";
import { acertarRede, comoEndereco, escolherEndereco, gravarMemoria, lembrar, lerMemoria, listarPlacas, naFaixa, ocupado, placasUsaveis } from "./rede.js";
import type { MemoriaRede, RedeAcertada } from "./rede.js";
import { DADOS, ErroParque, PORTA_TELAS, esperar, gravar, rodar, tentar } from "./sistema.js";
import { confirmar, dizer, escolher, passo, perguntar, temGente } from "./terminal.js";

export type Opcoes = { nuvem?: string; placa?: string; impressora?: string; "impressora-usb"?: string; "sem-impressora"?: boolean; recomecar?: boolean; "usar-atual"?: boolean };
/** Pasta do pacote de onde este comando saiu: `app/apps/hub-lan/src/parque` fica cinco níveis abaixo dela. */
const PACOTE = fileURLToPath(new URL("../../../../../", import.meta.url)).replace(/\/$/, ""), DIA = 86_400_000;
const versaoDaqui = async () => (await readFile(join(PACOTE, "versao"), "utf8")).trim();
const impressao = (codigo: string) => createHash("sha256").update(codigo).digest("hex");
const nomes = (rodeios: readonly { nome: string }[]) => rodeios.map(({ nome }) => nome).join(" e ");

async function exigirConfiguracao(): Promise<Configuracao> {
  const configuracao = await lerConfiguracao();
  if (!configuracao) throw new ErroParque("Este computador ainda não foi instalado. Gere um código no painel, em Computadores do parque, e rode o comando que aparece lá.");
  return configuracao;
}
const emAndamento = (hub: SituacaoHub) => hub.trocado ? [] : hub.rodeios.filter(({ status }) => status === "EM_ANDAMENTO");
/** O Hub desligado ou quebrado não responde, e cada comando decide o que isso significa. */
const perguntarAoHub = async ({ computador }: Configuracao): Promise<SituacaoHub | null> => { try { return await situacaoDoHub(computador.token); } catch { return null; } };

async function escolherPlaca(memoria: MemoriaRede, pedida: string | undefined): Promise<MemoriaRede> {
  const usaveis = placasUsaveis(await listarPlacas(), memoria);
  if (!usaveis.length) throw new ErroParque("Este computador não está em nenhuma rede local. Ligue o cabo ou o Wi-Fi do parque e rode de novo.");
  if (pedida !== undefined) {
    if (!usaveis.some(({ nome }) => nome === pedida)) throw new ErroParque(`A placa ${pedida} não está em uso. Ligadas agora: ${nomes(usaveis)}.`);
    return { ...memoria, placa: pedida };
  }
  if (usaveis.some(({ nome }) => nome === memoria.placa)) return memoria;
  const opcoes = usaveis.map(({ nome, semFio, enderecos }) => ({ nome: `${semFio ? "Wi-Fi" : "Cabo"} (${nome}), com o número ${enderecos.map(({ ip }) => ip).join(", ")}`, valor: nome }));
  return { ...memoria, placa: await escolher("Este computador está em mais de uma rede. Em qual delas ficam os tablets?", opcoes, `Este computador está em mais de uma rede. Rode de novo com --placa e o nome de uma delas: ${usaveis.map(({ nome }) => nome).join(", ")}.`) };
}
/** Acerta o número da máquina e guarda. Sem rede, segue valendo o último número oficial. */
async function acertar(memoria: MemoriaRede): Promise<{ rede: RedeAcertada | null; oficial: string | null }> {
  const rede = await acertarRede(memoria);
  if (rede) await gravarMemoria(rede.memoria);
  return { rede, oficial: (rede?.memoria ?? memoria).oficial };
}
async function aplicarAgora(configuracao: Configuracao, memoria: MemoriaRede): Promise<{ raiz: string; rede: RedeAcertada | null; oficial: string }> {
  const { rede, oficial } = await acertar(memoria);
  if (oficial === null) throw new ErroParque("Este computador nunca esteve em uma rede local. Ligue o cabo ou o Wi-Fi do parque e rode de novo.");
  const { raiz, reiniciar: quais } = await aplicar(configuracao, oficial, rede);
  if (quais.length) { await reiniciar(quais); await esperarProgramas(configuracao); }
  return { raiz, rede, oficial };
}

async function esperarProgramas({ computador }: Configuracao, limiteMs = 120_000): Promise<void> {
  const limite = Date.now() + limiteMs, telasNoAr = async () => { try { return (await fetch(`http://127.0.0.1:${PORTA_TELAS}/`, { signal: AbortSignal.timeout(5_000) })).ok; } catch { return false; } };
  let hub = false, telas = false;
  while (Date.now() < limite) {
    hub ||= await situacaoDoHub(computador.token).then(() => true, () => false); telas ||= await telasNoAr();
    if (hub && telas) return;
    await esperar(1_000);
  }
  const parado = hub ? "campeira-telas.service" : "campeira-hub.service", { saida } = await tentar("journalctl", ["-u", parado, "-n", "15", "--no-pager", "-o", "cat"]);
  throw new Error(`${hub ? "As telas não abriram" : "O programa do rodeio não ligou"} em ${limiteMs / 60_000} minutos. Últimos registros:\n${saida.trim()}`);
}

const contadoSchema = z.strictObject({ em: utcTimestampSchema, versao: z.string(), endereco: z.string(), certificado: z.string(), conferencia: conferenciaParqueSchema }), ARQUIVO_CONTADO = `${DADOS}/contado.json`;
/** A nuvem só ouve quando há novidade, ou uma vez por dia para saber que o computador continua vivo. */
async function contar({ nuvem, computador, maquina }: Configuracao, { raiz, oficial, conferencia }: { raiz: string; oficial: string; conferencia: ConferenciaParque }): Promise<boolean> {
  if (!conferencia.some(({ item, situacao }) => item === "NUVEM" && situacao === "OK")) return false;
  const agora = { versao: await versaoDaqui(), endereco: comoEndereco(oficial), certificado: numeroDaRaiz(raiz), conferencia }, antes = await lerArquivo(ARQUIVO_CONTADO, contadoSchema);
  if (antes && Date.now() - Date.parse(antes.em) < DIA && antes.versao === agora.versao && antes.endereco === agora.endereco && antes.certificado === agora.certificado && mesmaSituacao(antes.conferencia, conferencia)) return true;
  await contarSituacao(nuvem, computador.token, { maquina, versao: agora.versao, endereco: agora.endereco, certificado_pem: raiz, conferencia });
  await gravar(ARQUIVO_CONTADO, `${JSON.stringify({ em: new Date().toISOString(), ...agora })}\n`);
  return true;
}
/** Confere, mostra e conta para a nuvem. Devolve se o computador está em condição de trabalhar. */
async function mostrarConferencia(configuracao: Configuracao, estado: { raiz: string; rede: RedeAcertada | null; oficial: string }): Promise<boolean> {
  passo("Conferência");
  const conferencia = await conferir({ configuracao, raiz: estado.raiz, rede: estado.rede, tocarImpressora: true });
  dizer(escrever(conferencia));
  try { if (await contar(configuracao, { ...estado, conferencia })) dizer("\nO painel já mostra esta conferência."); }
  catch (erro) { dizer(`\nA nuvem não recebeu esta conferência: ${erro instanceof Error ? erro.message : "falha desconhecida"} O vigia tenta de novo a cada minuto.`); }
  return !temFalha(conferencia);
}

function impressoraPedida(opcoes: Opcoes, posicional?: string): Impressora | null {
  const texto = opcoes.impressora ?? posicional;
  if (opcoes["sem-impressora"]) return { modo: "PREVIEW_ONLY" };
  if (opcoes["impressora-usb"] !== undefined) {
    const fila = impressoraSchema.safeParse({ modo: "SPOOLER", fila: opcoes["impressora-usb"] });
    if (!fila.success) throw new ErroParque("O nome da fila de impressão usa só letras, números, ponto, traço e sublinhado."); return fila.data;
  }
  if (texto === undefined) return null;
  const [host, porta, ...resto] = texto.split(":"), rede = impressoraSchema.safeParse({ modo: "TCP", host, porta: porta === undefined ? PORTA_IMPRESSORA : Number(porta) });
  if (!rede.success || resto.length) throw new ErroParque(`Não entendi o endereço da impressora: ${texto}. Use o número dela na rede, como 192.168.0.50.`);
  return rede.data;
}
/** Procura e pergunta. Nada é escolhido sozinho: a primeira que responder pode ser a impressora do escritório. */
async function procurarImpressora(rede: RedeAcertada | null): Promise<Impressora | null> {
  passo("Procurando a impressora");
  const [naRede, { filas, usb }] = await Promise.all([rede ? procurarNaRede(rede.endereco) : [], procurarNoCabo()]);
  if (!temGente()) {
    if (naRede.length) dizer(`Na rede: ${naRede.join(", ")}. Para usar uma delas: sudo campeira impressora ${naRede[0]}`);
    if (filas.length) dizer(`Neste computador: ${filas.join(", ")}. Para usar uma delas: sudo campeira impressora --impressora-usb ${filas[0]}`);
    if (!naRede.length && !filas.length) dizer("Nenhuma encontrada. Quando ela estiver ligada, rode: sudo campeira impressora");
    return null;
  }
  type Achado = { tipo: "PRONTA"; impressora: Impressora } | { tipo: "USB"; aparelho: string } | { tipo: "DIGITAR" } | { tipo: "SEM" };
  const opcoes: { nome: string; valor: Achado }[] = [
    ...naRede.map((host) => ({ nome: `Na rede, em ${host}`, valor: { tipo: "PRONTA", impressora: { modo: "TCP", host, porta: PORTA_IMPRESSORA } } } as const)),
    ...usb.map((aparelho) => ({ nome: `No cabo USB: ${decodeURIComponent(aparelho.slice("usb://".length).split("?")[0] ?? aparelho)}`, valor: { tipo: "USB", aparelho } } as const)),
    ...filas.map((fila) => ({ nome: `Já instalada neste computador: ${fila}`, valor: { tipo: "PRONTA", impressora: { modo: "SPOOLER", fila } } } as const)),
    { nome: "Outra, vou digitar o número dela na rede", valor: { tipo: "DIGITAR" } }, { nome: "Nenhuma por enquanto", valor: { tipo: "SEM" } }];
  const achado = await escolher(naRede.length + usb.length + filas.length ? "Qual é a impressora dos comprovantes?" : "Não encontrei impressora. Ela precisa estar ligada, com papel, na mesma rede ou no cabo USB.", opcoes, "");
  if (achado.tipo === "PRONTA") return achado.impressora;
  if (achado.tipo === "USB") return criarFilaUsb(achado.aparelho);
  return achado.tipo === "DIGITAR" ? impressoraPedida({ impressora: await perguntar("Número da impressora, como 192.168.0.50:") }) : { modo: "PREVIEW_ONLY" };
}
/** Só o olho de quem está ali diz se o papel saiu certo. A tabela de letras e a largura são acertadas até ficar bom. */
async function testarImpressora(configuracao: Configuracao): Promise<Configuracao> {
  let atual = configuracao;
  if (atual.impressora.modo === "PREVIEW_ONLY" || !await confirmar(`Imprimir um teste em ${nomeDaImpressora(atual.impressora)}?`, false)) return atual;
  for (;;) {
    try { await imprimirTeste(atual.impressora, atual.papel, atual.computador); }
    catch (erro) { if (!(erro instanceof ErroParque)) throw erro; dizer(erro.message); if (await confirmar("Tentar de novo?", false)) continue; return atual; }
    const papel = atual.papel, resposta = await escolher("Como saiu o papel?", [{ nome: "Certo", valor: "CERTO" }, { nome: "Com letras trocadas", valor: "LETRAS" }, { nome: "Cortado ou quebrado no meio da linha", valor: "LARGURA" }, { nome: "Não saiu nada", valor: "NADA" }], "");
    if (resposta === "CERTO") return atual;
    if (resposta === "LETRAS") atual = { ...atual, papel: { ...papel, codificacao: papel.codificacao === "cp860" ? "cp850" : "cp860" } };
    if (resposta === "LARGURA") atual = { ...atual, papel: { ...papel, larguraMm: papel.larguraMm === 80 ? 58 : 80 } };
    if (resposta === "NADA" && !await confirmar("Confira se ela está ligada, com papel e com a tampa fechada. Tentar de novo?", false)) return atual;
  }
}

/** Quem entra no lugar de outro atende no número que os aparelhos já conhecem. Enquanto o antigo responder, não dá para assumir. */
async function assumirEndereco(configuracao: Configuracao, anterior: string | null): Promise<void> {
  const memoria = await lerMemoria(), { rede } = await acertar(memoria), ip = anterior?.slice("https://".length);
  if (!rede || !ip || ip === rede.endereco.ip) return;
  const { endereco: { placa, faixa, doRoteador, ip: daqui } } = rede;
  if (!naFaixa(ip, faixa)) { dizer(`Os aparelhos procuram o rodeio em ${anterior}, que é de outra rede. Neles, abra o endereço novo: ${comoEndereco(daqui)}. Se este computador entrar na rede de antes, rode de novo: sudo campeira conferir`); return; }
  while (ip !== doRoteador && await ocupado(placa.nome, ip)) {
    const aviso = `Alguém ainda responde em ${anterior}. O computador antigo precisa sair da tomada e da rede.`;
    if (!temGente()) throw new ErroParque(`${aviso} Depois rode de novo: sudo campeira carregar`);
    dizer(aviso);
    if (!await confirmar("Já desligou? Responda n para usar outro endereço e abrir o rodeio de novo em cada aparelho.", false)) return;
  }
  await aplicarAgora(configuracao, lembrar(rede.memoria, { faixa, ip }));
  dizer(`Este computador agora atende em ${anterior}, o endereço que os aparelhos já conhecem.`);
}
type RodeioNaNuvem = RodeiosDoComputador["rodeios"][number];
async function trazer(configuracao: Configuracao, { id, nome, acao, endereco_anterior }: RodeioNaNuvem): Promise<void> {
  passo(acao === "RECUPERAR" ? `Refazendo o rodeio ${nome} com a cópia da nuvem` : `Carregando o rodeio ${nome}`);
  if (acao === "RECUPERAR") await assumirEndereco(configuracao, endereco_anterior);
  let resposta: unknown;
  try { resposta = await pedirAoHub(acao === "RECUPERAR" ? "recuperar" : "bootstrap", id, configuracao.computador.token); } catch (erro) { throw new ErroParque(erro instanceof Error ? erro.message : "O programa do rodeio recusou o pedido."); }
  if (acao !== "RECUPERAR") { dizer("Pronto. Este computador agora comanda o parque. Entre na secretaria e em um tablet de jurado antes de abrir a cancha."); return; }
  const { eventos, ultima_seq } = z.object({ eventos: z.number(), ultima_seq: z.number() }).parse(resposta);
  dizer(`Pronto. ${eventos} registros refeitos, até o nº ${ultima_seq}. Confira a última armada de cada cancha antes de seguir.`);
}
function porQueNenhum(rodeios: readonly RodeioNaNuvem[], aqui: ReadonlySet<string>): string {
  const de = (acao: RodeioNaNuvem["acao"]) => rodeios.filter((rodeio) => rodeio.acao === acao && !aqui.has(rodeio.id)), jaAqui = rodeios.filter(({ id }) => aqui.has(id));
  const frases = [
    ...(jaAqui.length ? [`Já está neste computador: ${nomes(jaAqui)}.`] : []),
    ...(de("AGUARDAR").length ? [`Ainda não começou: ${nomes(de("AGUARDAR"))}. No painel, faça o pré-voo e inicie a operação.`] : []),
    ...(de("OUTRO").length ? [`Está com outro computador: ${nomes(de("OUTRO"))}. Para pôr este no lugar, abra o rodeio no painel e vá em Computador do parque.`] : []),
  ];
  return frases.length ? `Não há rodeio para carregar agora. ${frases.join(" ")}` : "O CTG ainda não tem rodeio para este computador. Cadastre no painel.";
}

/** A direção já decidiu a troca no painel, então refazer é continuar o que ela pediu. Carregar põe este computador no comando, e isso alguém daqui confirma. */
async function trazerOQueFalta(configuracao: Configuracao): Promise<void> {
  const hub = await situacaoDoHub(configuracao.computador.token), aqui = new Set(hub.rodeios.map(({ id }) => id));
  const { rodeios } = await consultarNuvem(configuracao.nuvem, configuracao.computador.token), faltam = rodeios.filter(({ id }) => !aqui.has(id));
  const refazer = faltam.find(({ acao }) => acao === "RECUPERAR"), carregaveis = faltam.filter(({ acao }) => acao === "CARREGAR");
  if (refazer) { await trazer(configuracao, refazer); return; }
  for (const rodeio of carregaveis) {
    if (await confirmar(`\nO rodeio ${rodeio.nome} já começou no painel. Carregar neste computador, que passa a comandar o parque?`, false)) await trazer(configuracao, rodeio);
    else dizer(`Para carregar o rodeio ${rodeio.nome} quando for a hora: sudo campeira carregar`);
  }
}

/** O programa novo não ligou. A volta ao anterior roda depois que este comando solta a trava, com o próprio programa anterior. */
export class ProgramaNaoLigou extends Error { constructor(readonly anterior: string, readonly nuvem: string, causa: unknown) { super(causa instanceof Error ? causa.message : "O programa novo não ligou.", { cause: causa }); } }

async function podeRecomecar(atual: Configuracao): Promise<void> {
  const hub = await perguntarAoHub(atual);
  if (!hub) {
    if (await confirmar("O programa do rodeio não responde, e não dá para saber se a nuvem recebeu tudo. O banco de agora fica guardado neste computador. Recomeçar mesmo assim?", false)) return;
    throw new ErroParque("Nada foi mudado. Ligue o programa do rodeio e rode de novo.");
  }
  if (emAndamento(hub).length) throw new ErroParque(`Este computador comanda o rodeio ${nomes(emAndamento(hub))}, que ainda não terminou. Para pôr outro no lugar, faça a troca no painel.`);
  if (!hub.trocado && hub.por_enviar > 0) throw new ErroParque(`A nuvem ainda não recebeu ${hub.por_enviar} registros deste computador. Deixe-o ligado na internet até terminar e rode de novo.`);
}
async function podeAtualizar(atual: Configuracao): Promise<void> {
  const hub = await perguntarAoHub(atual);
  if (!hub) { dizer("O programa do rodeio não está respondendo. A atualização segue, com uma cópia do banco guardada antes."); return; }
  if (emAndamento(hub).length) throw new ErroParque(`O rodeio ${nomes(emAndamento(hub))} está em andamento neste computador. Atualize depois que ele terminar.`);
}
async function identificar(nuvem: string, codigo: string): Promise<{ nova: Configuracao; autoridade: string }> {
  const guardado = await lerArquivo(ARQUIVOS.pedido, pedidoSchema);
  const pedido = guardado?.codigo === codigo && guardado.nuvem === nuvem ? guardado : { client_mutation_id: v7(), nuvem, codigo, maquina: hostname().slice(0, 80) || "computador", versao: await versaoDaqui() };
  await gravarSegredo(ARQUIVOS.pedido, pedido);
  const { autoridade_pem: autoridade, ...computador } = await pedirIdentidade(pedido);
  return { autoridade, nova: { nuvem, computador, maquina: pedido.maquina, codigo: impressao(codigo), impressora: { modo: "PREVIEW_ONLY" }, papel: PAPEL_COMUM } };
}

export async function instalar(digitado: string | undefined, opcoes: Opcoes): Promise<boolean> {
  const { nuvem } = opcoes, lido = digitado === undefined ? null : codigoDigitadoSchema.safeParse(digitado);
  if (!nuvem) throw new ErroParque("Rode o comando de instalação que aparece no painel, em Computadores do parque.");
  if (lido && !lido.success) throw new ErroParque(lido.error.issues[0]?.message ?? "Confira o código.");
  const codigo = lido?.data ?? null, atual = await lerConfiguracao(), recomecar = atual !== null && codigo !== null && atual.codigo !== impressao(codigo), anterior = await versaoLigada(), mudaPrograma = anterior !== PACOTE;
  if (!atual && !codigo) throw new ErroParque("Falta o código. Gere um no painel, em Computadores do parque, e copie o comando inteiro.");
  if (recomecar && !opcoes.recomecar) throw new ErroParque(`Este computador já está instalado como ${atual.computador.nome}, de ${atual.computador.entidade}. Para dar a ele outra identificação, rode o mesmo comando com --recomecar no fim. O banco de agora fica guardado.`);

  passo("Conferindo este computador");
  const pedida = impressoraPedida(opcoes);
  await conferirPortas();
  const memoria = await escolherPlaca(await lerMemoria(), opcoes.placa);
  if (recomecar) await podeRecomecar(atual); else if (atual && anterior && mudaPrograma) await podeAtualizar(atual);
  await prepararPastas();

  let configuracao: Configuracao;
  if (!atual || recomecar) {
    if (!codigo) throw new Error("Código ausente.");
    passo("Pedindo a identificação à nuvem");
    const { nova, autoridade } = await identificar(nuvem, codigo);
    if (recomecar) { await parar(); const copia = await copiarBanco("recomeco"); if (copia) { await esvaziarBanco(copia); dizer(`O banco de antes ficou guardado em ${copia}.`); } }
    await gravar(ARQUIVOS.autoridade, autoridade, 0o600); await gravarSegredo(ARQUIVOS.configuracao, nova); await rm(ARQUIVOS.pedido, { force: true });
    configuracao = nova;
  } else {
    // O endereço da nuvem pode ter mudado. Só vale se ela reconhecer este computador.
    if (nuvem !== atual.nuvem) await consultarNuvem(nuvem, atual.computador.token);
    configuracao = { ...atual, nuvem };
  }
  dizer(`${configuracao.computador.nome}, de ${configuracao.computador.entidade}.`);

  passo("Preparando a rede e o certificado");
  const { rede, oficial } = await acertar(memoria);
  if (!rede || oficial === null) throw new ErroParque("A rede caiu no meio da instalação. Confira o cabo ou o Wi-Fi e rode de novo.");
  if (pedida) configuracao = { ...configuracao, impressora: pedida };
  await gravarSegredo(ARQUIVOS.configuracao, configuracao);
  const { raiz, reiniciar: quais } = await aplicar(configuracao, oficial, rede);
  for (const aviso of await confiarAqui(raiz)) dizer(aviso);
  await naoDormir(); await abrirFirewall();

  passo("Ligando os programas");
  let copia: string | null = null;
  if (anterior && mudaPrograma) { await parar(); copia = await copiarBanco("atualizacao"); }
  if (mudaPrograma) await ligarVersao(PACOTE);
  await gravarServicos();
  try {
    if (mudaPrograma || recomecar) await reiniciar(); else if (quais.length) await reiniciar(quais);
    await rodar("systemctl", ["enable", "--now", ...SERVICOS], { limiteMs: 180_000 });
    await esperarProgramas(configuracao);
  } catch (erro) {
    if (!atual || recomecar || !anterior || !mudaPrograma) throw erro;
    await parar(); if (copia) await voltarBanco(copia); await ligarVersao(anterior);
    throw new ProgramaNaoLigou(anterior, nuvem, erro);
  }
  await limparVersoes([PACOTE, anterior]);

  if (!pedida && configuracao.impressora.modo === "PREVIEW_ONLY") {
    const achada = await procurarImpressora(rede);
    if (achada) configuracao = await testarImpressora({ ...configuracao, impressora: achada });
    await gravarSegredo(ARQUIVOS.configuracao, configuracao);
  }
  let estado = await aplicarAgora(configuracao, await lerMemoria());
  try { await trazerOQueFalta(configuracao); estado = await aplicarAgora(configuracao, await lerMemoria()); }
  catch (erro) { if (!(erro instanceof ErroParque)) throw erro; dizer(erro.message); }
  await rodar("systemctl", ["enable", "--now", VIGIA]);
  const certo = await mostrarConferencia(configuracao, estado);
  passo(certo ? "Instalação pronta" : "A instalação terminou, mas a conferência achou falha");
  dizer(`Endereço para os aparelhos: ${comoEndereco(estado.oficial)}
Certificado para os aparelhos novos, mesmo sem internet: http://${estado.oficial}
Ele aparece como "Gestao Campeira - Parque ${numeroDaRaiz(estado.raiz)}".
Se um navegador já estava aberto neste computador, feche e abra de novo.
Para conferir a qualquer hora: sudo campeira conferir`);
  return certo;
}

export async function conferirAgora(): Promise<boolean> {
  const configuracao = await exigirConfiguracao();
  return mostrarConferencia(configuracao, await aplicarAgora(configuracao, await lerMemoria()));
}

export async function carregar(): Promise<boolean> {
  const configuracao = await exigirConfiguracao(), hub = await perguntarAoHub(configuracao);
  if (!hub) throw new ErroParque("O programa do rodeio não respondeu. Espere um minuto e rode de novo; se continuar, veja: sudo campeira registros");
  const aqui = new Set(hub.rodeios.map(({ id }) => id)), { rodeios } = await consultarNuvem(configuracao.nuvem, configuracao.computador.token);
  const prontos = rodeios.filter(({ id, acao }) => (acao === "CARREGAR" || acao === "RECUPERAR") && !aqui.has(id));
  if (!prontos.length) throw new ErroParque(porQueNenhum(rodeios, aqui));
  await trazer(configuracao, await escolher("Qual rodeio este computador vai comandar?", prontos.map((rodeio) => ({ nome: `${rodeio.nome}, de ${rodeio.data_inicio.split("-").reverse().join("/")}`, valor: rodeio })), "Há mais de um rodeio pronto. Rode o comando no terminal deste computador para escolher."));
  return mostrarConferencia(configuracao, await aplicarAgora(configuracao, await lerMemoria()));
}

export async function escolherImpressora(digitada: string | undefined, opcoes: Opcoes): Promise<boolean> {
  const configuracao = await exigirConfiguracao(), { rede } = await acertar(await lerMemoria()), escolhida = impressoraPedida(opcoes, digitada) ?? await procurarImpressora(rede);
  if (!escolhida) return false;
  const nova = await testarImpressora({ ...configuracao, impressora: escolhida });
  await gravarSegredo(ARQUIVOS.configuracao, nova);
  const estado = await aplicarAgora(nova, await lerMemoria());
  dizer(nova.impressora.modo === "PREVIEW_ONLY" ? "Este computador ficou sem impressora: os comprovantes saem na tela." : `Impressora dos comprovantes: ${nomeDaImpressora(nova.impressora)}.`);
  return mostrarConferencia(nova, estado);
}

/** Mostra o endereço ou, a pedido, passa a usar o número que o roteador deu. Os aparelhos precisam abrir o novo, e o que estiver guardado neles fica no antigo. */
export async function endereco(opcoes: Opcoes): Promise<boolean> {
  const configuracao = await exigirConfiguracao(), memoria = await escolherPlaca(await lerMemoria(), opcoes.placa), agora = escolherEndereco(await listarPlacas(), memoria);
  if (!agora) throw new ErroParque("Este computador não está em nenhuma rede local.");
  if (!opcoes["usar-atual"] || agora.ip === agora.doRoteador) {
    if (opcoes.placa) await aplicarAgora(configuracao, memoria);
    dizer(`Endereço para os aparelhos: ${comoEndereco(agora.ip)}`);
    if (agora.ip !== agora.doRoteador) dizer(`O roteador deu a este computador o número ${agora.doRoteador}. Para passar a usar esse: sudo campeira endereco --usar-atual`);
    return true;
  }
  if (!await confirmar(`Os aparelhos vão precisar abrir ${comoEndereco(agora.doRoteador)}, e armada guardada sem rede fica presa ao endereço antigo. Trocar?`, true)) return false;
  await aplicarAgora(configuracao, lembrar(memoria, { faixa: agora.faixa, ip: agora.doRoteador }));
  dizer(`Endereço para os aparelhos: ${comoEndereco(agora.doRoteador)}`);
  return true;
}

/** Roda a cada minuto pelo sistema. Não pergunta nada e só fala quando muda algo. */
export async function vigiar(): Promise<boolean> {
  const configuracao = await lerConfiguracao();
  if (!configuracao) return true;
  const { rede, oficial } = await acertar(await lerMemoria());
  if (oficial === null) return true;
  const { raiz, reiniciar: quais } = await aplicar(configuracao, oficial, rede);
  if (quais.length) { await reiniciar(quais); dizer(`Reiniciados por mudança de rede, certificado ou configuração: ${quais.join(", ")}.`); }
  const olhar = () => conferir({ configuracao, raiz, rede, tocarImpressora: false });
  let conferencia = await olhar();
  // Logo depois de ligar, os programas ainda estão subindo. Só vira aviso o que continua errado.
  for (let vez = 0; vez < 2 && temFalha(conferencia); vez++) { await esperar(10_000); conferencia = await olhar(); }
  if (temFalha(conferencia)) dizer(escrever(conferencia.filter(({ situacao }) => situacao === "FALHA")));
  await contar(configuracao, { raiz, oficial, conferencia });
  return true;
}

function comTerminal(programa: string, argumentos: string[]): Promise<boolean> {
  return new Promise((resolver, rejeitar) => { spawn(programa, argumentos, { stdio: "inherit" }).once("error", rejeitar).once("close", (codigo) => { resolver(codigo === 0); }); });
}
/** O mesmo caminho da instalação: a nuvem entrega o roteiro e o pacote de agora. */
export async function atualizar(): Promise<boolean> {
  const { nuvem } = await exigirConfiguracao(), pasta = await mkdtemp(join(tmpdir(), "campeira-atualizar-"));
  try {
    const resposta = await fetch(new URL("/instalar", nuvem), { redirect: "error", signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (!resposta?.ok) throw new ErroParque("A nuvem não entregou a atualização. Confira a internet e rode de novo.");
    const roteiro = join(pasta, "instalar.sh"); await writeFile(roteiro, await resposta.text(), { mode: 0o700 });
    return await comTerminal("bash", [roteiro]);
  } finally { await rm(pasta, { recursive: true, force: true }); }
}
/** Religa a versão anterior com os arquivos de serviço dela. */
export const religarAnterior = ({ anterior, nuvem }: ProgramaNaoLigou): Promise<boolean> => comTerminal(join(anterior, "campeira"), ["instalar", "--nuvem", nuvem, "--sem-perguntas"]);
export const registros = (): Promise<boolean> => comTerminal("journalctl", [...SERVICOS.flatMap((servico) => ["-u", servico]), "-u", "campeira-vigia.service", "-n", "200", "--no-pager"]);
