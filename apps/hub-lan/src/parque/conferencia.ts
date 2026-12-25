import { readdir, statfs } from "node:fs/promises";
import { join } from "node:path";
import { ITENS_CONFERENCIA, itemConferenciaSchema, situacaoHubSchema } from "@gestao-campeira/contracts";
import type { ConferenciaParque, ItemConferencia } from "@gestao-campeira/contracts";
import { nomeDaImpressora, portaAberta } from "./impressora.js";
import type { Configuracao } from "./configuracao.js";
import { Recusa, SemResposta, consultarNuvem, pedirComoTablet } from "./nuvem.js";
import type { RedeAcertada } from "./rede.js";
import { ocupado } from "./rede.js";
import { DADOS, lerSeExiste, tentar } from "./sistema.js";

/*
 * O que precisa estar certo para o rodeio sair, conferido do jeito que o parque usa: pelo número da rede, com HTTPS e o certificado que os tablets têm.
 * As frases não levam número que muda sozinho, como espaço livre ou segundos: a nuvem só é avisada quando a situação muda de verdade.
 */
type Situacao = ConferenciaParque[number]["situacao"];
type Resultado = readonly [Situacao, string];
const OK = (detalhe: string): Resultado => ["OK", detalhe], ATENCAO = (detalhe: string): Resultado => ["ATENCAO", detalhe], FALHA = (detalhe: string): Resultado => ["FALHA", detalhe];
const MINUTO = 60_000, GB = 1024 ** 3;

export function avaliarRede(rede: RedeAcertada | null): Resultado {
  if (!rede) return FALHA("Sem rede local. Ligue o cabo ou o Wi-Fi do parque neste computador.");
  const { endereco: { ip, doRoteador, placa }, conflito } = rede;
  if (conflito) return FALHA(`Outro aparelho está usando o endereço do parque, ${ip}. Se for o computador antigo, desligue-o. Enquanto isso os aparelhos não chegam aqui.`);
  return placa.semFio ? ATENCAO(`Atendendo em https://${ip} pelo Wi-Fi. Funciona, mas no cabo a rede do parque fica mais firme.`) : OK(`Atendendo em https://${ip} pelo cabo.${ip === doRoteador ? "" : " O roteador mudou o número, e este computador manteve o que os aparelhos conhecem."}`);
}
export function avaliarRelogio(adiantadoMs: number | null, acertado: boolean): Resultado {
  if (adiantadoMs === null) return acertado ? OK("Certo com a hora da internet.") : ATENCAO("Sem internet para conferir. Compare a hora deste computador com a de um celular.");
  const erro = Math.abs(adiantadoMs), lado = adiantadoMs > 0 ? "adiantado" : "atrasado";
  return erro > 5 * MINUTO ? FALHA(`Mais de 5 minutos ${lado}. As armadas ficariam com a hora errada: acerte a data e a hora.`) : erro > MINUTO ? ATENCAO(`Mais de um minuto ${lado}. Acerte a data e a hora.`) : OK("Certo com a hora da nuvem.");
}
export function avaliarDisco(livres: number): Resultado {
  return livres < GB / 2 ? FALHA("Quase sem espaço. Apague arquivos que não são do rodeio antes de começar.") : livres < 3 * GB ? ATENCAO("Menos de 3 GB livres. Abra espaço antes do rodeio.") : OK("Há espaço de sobra.");
}
export type Fonte = { tipo: string; ligada: boolean };
export function avaliarEnergia(fontes: readonly Fonte[], descansa: boolean): Resultado {
  const tomada = fontes.filter(({ tipo }) => tipo === "Mains" || tipo === "USB"), bateria = fontes.some(({ tipo }) => tipo === "Battery");
  if (bateria && tomada.length > 0 && !tomada.some(({ ligada }) => ligada)) return ATENCAO("Fora da tomada, só com a bateria. Ligue o carregador.");
  return descansa ? ATENCAO("Este computador pode dormir sozinho. Desligue a suspensão nas configurações de energia.") : OK(bateria ? "Na tomada, com bateria para uma queda de luz, e sem dormir sozinho." : "Na tomada e sem dormir sozinho. Sem bateria: se faltar luz, ele desliga na hora.");
}

async function lerFontes(): Promise<Fonte[]> {
  const pasta = "/sys/class/power_supply", nomes = await readdir(pasta).catch(() => []);
  const fontes = await Promise.all(nomes.map(async (nome) => {
    // Mouse e fone sem fio também aparecem aqui, com a bateria deles.
    if ((await lerSeExiste(join(pasta, nome, "scope")))?.trim() === "Device") return [];
    return [{ tipo: ((await lerSeExiste(join(pasta, nome, "type"))) ?? "").trim(), ligada: (await lerSeExiste(join(pasta, nome, "online")))?.trim() === "1" }];
  }));
  return fontes.flat();
}
const motivo = (erro: unknown): string => {
  const codigo = erro instanceof Error && "code" in erro && typeof erro.code === "string" ? erro.code : "";
  if (/CERT|ALTNAME|SELF_SIGNED|SIGNATURE|ISSUER/.test(codigo)) return "o certificado foi recusado";
  return codigo === "ECONNREFUSED" ? "a porta está fechada" : "ele não respondeu";
};

export type Pedido = { configuracao: Configuracao; raiz: string; rede: RedeAcertada | null; /** Toca de verdade na impressora. O vigia não faz isso, porque ela atende um por vez e a secretaria pode estar imprimindo. */ tocarImpressora: boolean };
export async function conferir({ configuracao: { nuvem, computador, impressora }, raiz, rede, tocarImpressora }: Pedido): Promise<ConferenciaParque> {
  const ip = rede ? rede.conflito ? rede.endereco.doRoteador : rede.endereco.ip : "127.0.0.1", tablet = (caminho: string, token?: string) => pedirComoTablet(ip, caminho, { raiz, ...(token ? { token } : {}) });

  async function entrada(): Promise<{ CERTIFICADO: Resultado; TELAS: Resultado }> {
    let pagina: { status: number; corpo: string };
    try { pagina = await tablet("/"); }
    catch (erro) { const porque = motivo(erro); return { CERTIFICADO: FALHA(`Ao abrir https://${ip}, ${porque}.`), TELAS: FALHA("Não deu para abrir a primeira tela.") }; }
    const CERTIFICADO = OK("Aceito por quem instalou o certificado do parque."), peca = /\/_next\/static\/[^"'\\ ]+\.js/.exec(pagina.corpo)?.[0];
    if (pagina.status !== 200 || !peca) return { CERTIFICADO, TELAS: FALHA("As telas não abriram neste computador.") };
    const arquivo = await tablet(peca).catch(() => null);
    return { CERTIFICADO, TELAS: arquivo?.status === 200 ? OK("Abrindo pela rede do parque.") : FALHA("A tela abre pela metade: faltam arquivos do programa.") };
  }
  async function hub(): Promise<Resultado> {
    let resposta: { status: number; corpo: string };
    try { resposta = await tablet("/api/v1/sync/situacao", computador.token); } catch { return FALHA("O programa do rodeio não respondeu pela rede."); }
    if (resposta.status !== 200) return FALHA("O programa do rodeio respondeu com erro.");
    const { trocado, rodeios } = situacaoHubSchema.parse(JSON.parse(resposta.corpo)), aqui = rodeios.filter(({ status }) => status === "EM_ANDAMENTO").map(({ nome }) => nome);
    if (trocado) return FALHA("A direção pôs outro computador no lugar deste. Desligue-o depois de conferir o que ficou para trás.");
    return OK(aqui.length ? `Funcionando, com o rodeio ${aqui.join(" e ")}.` : "Funcionando, à espera de um rodeio.");
  }
  async function naNuvem(): Promise<{ NUVEM: Resultado; adiantadoMs: number | null }> {
    try { const { adiantadoMs } = await consultarNuvem(nuvem, computador.token); return { NUVEM: OK("Conversando com a nuvem."), adiantadoMs }; }
    catch (erro) {
      if (erro instanceof Recusa && (erro.status === 401 || erro.status === 403)) return { NUVEM: FALHA("A nuvem não aceita mais este computador. Se ele foi retirado, instale de novo com um código novo."), adiantadoMs: null };
      return { NUVEM: ATENCAO(erro instanceof SemResposta ? "Sem internet. O rodeio segue aqui, e o que for feito sobe quando ela voltar." : "A nuvem respondeu com erro. O rodeio segue aqui, e o envio será tentado de novo."), adiantadoMs: null };
    }
  }
  async function daImpressora(): Promise<Resultado> {
    const nome = nomeDaImpressora(impressora);
    if (impressora.modo === "PREVIEW_ONLY") return ATENCAO("Nenhuma impressora escolhida. Os comprovantes saem só na tela.");
    if (impressora.modo === "SPOOLER") {
      const { codigo, saida } = await tentar("lpstat", ["-p", impressora.fila]);
      return codigo !== 0 ? ATENCAO(`A ${nome} não existe mais neste computador. Escolha a impressora de novo.`) : /disabled/.test(saida) ? ATENCAO(`A ${nome} está parada. Confira o cabo e o papel.`) : OK(`Pronta: ${nome}.`);
    }
    const responde = tocarImpressora ? await portaAberta(impressora.host, impressora.porta, 3_000) : rede ? await ocupado(rede.endereco.placa.nome, impressora.host) : false;
    return responde ? OK(`Respondendo em ${nome}.`) : ATENCAO(`A impressora ${nome} não responde. Confira se está ligada e na mesma rede.`);
  }
  const [daEntrada, doHub, { NUVEM, adiantadoMs }, IMPRESSORA, fontes, dorme, disco, hora] = await Promise.all([entrada(), hub(), naNuvem(), daImpressora(), lerFontes(),
    tentar("systemctl", ["is-enabled", "sleep.target"]), statfs(DADOS), tentar("timedatectl", ["show", "-p", "NTPSynchronized", "--value"])]);
  const resultados: Record<ItemConferencia, Resultado> = { REDE: avaliarRede(rede), ...daEntrada, HUB: doHub, NUVEM, RELOGIO: avaliarRelogio(adiantadoMs, hora.saida.trim() === "yes"), IMPRESSORA,
    ENERGIA: avaliarEnergia(fontes, !dorme.saida.startsWith("masked")), DISCO: avaliarDisco(disco.bavail * disco.bsize) };
  return itemConferenciaSchema.options.map((item) => { const [situacao, detalhe] = resultados[item]; return { item, situacao, detalhe: detalhe.slice(0, 400) }; });
}

const MARCA: Record<Situacao, string> = { OK: "  certo  ", ATENCAO: " atenção ", FALHA: "  FALHA  " };
export const escrever = (conferencia: ConferenciaParque): string => conferencia.map(({ item, situacao, detalhe }) => `[${MARCA[situacao]}] ${ITENS_CONFERENCIA[item]}: ${detalhe}`).join("\n");
export const temFalha = (conferencia: ConferenciaParque): boolean => conferencia.some(({ situacao }) => situacao === "FALHA");
/** Conferências que dizem a mesma coisa não precisam ser contadas de novo. */
export const mesmaSituacao = (a: ConferenciaParque, b: ConferenciaParque): boolean => JSON.stringify(a) === JSON.stringify(b);
