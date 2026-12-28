import type { DecisaoComissao, PainelRodeio, PreviaHomologacao, PreviaPremiacao, ProvaPainel, VoltaPainel, roleSchema } from "@gestao-campeira/contracts";
import type { z } from "zod";
import { centavosDe, reais } from "./balcao-secretaria";
import { nomeForca } from "./telas-midia";

export type Papel = z.infer<typeof roleSchema>;
const COMISSAO = ["DIRETOR_CAMPEIRO", "JUIZ_CHEFE"] as const, DIRECAO = ["PATRAO", "DIRETOR_CAMPEIRO"] as const, TESOURARIA = ["PATRAO", "TESOUREIRO"] as const;
/** Quem pode o quê. A API confere de novo em cada pedido; aqui serve para a tela dizer quem chamar em vez de oferecer um botão que será recusado. */
const QUEM = {
  SORTEAR: ["DIRETOR_CAMPEIRO"], CONFERIR: COMISSAO, PREMIAR: COMISSAO, RACHA: DIRECAO, PORTEIRA: DIRECAO, ENCERRAR: DIRECAO,
  CHUVA: TESOURARIA, FECHAMENTO: TESOURARIA, AUDITORIA: DIRECAO, ACESSOS: [...DIRECAO, "JUIZ_CHEFE"], CADASTRO: DIRECAO, EQUIPE: ["PATRAO"],
} as const satisfies Record<string, readonly Papel[]>;
export type Acao = keyof typeof QUEM;
export const PAPEIS_PAINEL = ["PATRAO", "DIRETOR_CAMPEIRO", "JUIZ_CHEFE", "TESOUREIRO"] as const satisfies readonly Papel[];
export const NOME_PAPEL: Record<Papel, string> = { SUPER_ADMIN: "administração do sistema", PATRAO: "patrão", DIRETOR_CAMPEIRO: "diretor campeiro", TESOUREIRO: "tesoureiro", SECRETARIA: "secretaria", JUIZ_CHEFE: "juiz chefe", JUIZ: "jurado", NARRADOR: "narrador", MIDIA: "mídia" };
export const podeFazer = (papel: Papel, acao: Acao): boolean => QUEM[acao].some((permitido) => permitido === papel);
export const quemFaz = (acao: Acao): string => QUEM[acao].map((papel) => NOME_PAPEL[papel]).join(" ou ");

const plural = (quantidade: number, um: string, varios: string) => `${quantidade} ${quantidade === 1 ? um : varios}`;
export const equipes = (quantidade: number) => plural(quantidade, "equipe", "equipes");

export function tituloVolta({ fase, forca, numero_volta: numero }: Pick<VoltaPainel, "fase" | "forca" | "numero_volta">): string {
  const nome = nomeForca(forca), daForca = nome ? ` da ${nome}` : "";
  if (fase === "CLASSIFICATORIA") return `${numero}ª volta classificatória`;
  // O mata-mata tem quantas rodadas precisar: só o número da volta diz de qual se fala.
  return fase === "FORCA_FINAL" ? `Final${daForca}` : `${fase === "MATA_MATA" ? "Mata-mata" : "Desempate"}${daForca}, volta ${numero}`;
}

/** O que falta para a prova andar. `ACOMPANHAR` e `NADA` não esperam decisão de ninguém. */
export type Passo = { tipo: "SORTEAR" | "CONFERIR" | "PREMIAR" | "SECRETARIA" | "ACOMPANHAR" | "NADA"; texto: string };
type Contexto = Pick<PainelRodeio, "canchas" | "provas">;
const CORRENDO: readonly VoltaPainel["status"][] = ["EM_ANDAMENTO", "PAUSADA"];

/** Qual prova ocupa a cancha. Uma cancha só recebe outra volta depois que a atual é homologada. */
export function ocupacaoDaCancha({ canchas, provas }: Contexto, canchaId: string): { prova: ProvaPainel; volta: VoltaPainel } | null {
  const ativa = canchas.find(({ id }) => id === canchaId)?.volta_ativa_id;
  for (const prova of provas) for (const volta of prova.voltas) if (volta.id === ativa) return { prova, volta };
  return null;
}
export const canchasLivres = ({ canchas }: Pick<PainelRodeio, "canchas">) => canchas.filter(({ ativa, volta_ativa_id }) => ativa && !volta_ativa_id);

/** Primeiro passo de uma prova que ainda não teve sorteio. */
export function passoDaProva(prova: ProvaPainel, painel: Contexto): Passo {
  if (!prova.inscricoes) return { tipo: "NADA", texto: "Nenhuma equipe inscrita e paga." };
  if (prova.pagamentos_a_decidir) return { tipo: "SECRETARIA", texto: `${plural(prova.pagamentos_a_decidir, "pagamento online espera", "pagamentos online esperam")} decisão na secretaria antes do sorteio.` };
  if (!canchasLivres(painel).length) return { tipo: "NADA", texto: `${equipes(prova.inscricoes)}. Espera uma cancha ficar livre para o sorteio.` };
  return { tipo: "SORTEAR", texto: `${equipes(prova.inscricoes)}. Falta sortear a ordem de chamada.` };
}

export function passoDaVolta(volta: VoltaPainel, prova: ProvaPainel, painel: Contexto): Passo {
  if (volta.status === "HOMOLOGADA") {
    if (volta.desfecho === "CAMPEA" && !volta.premio_assinado) return { tipo: "PREMIAR", texto: "Campeã homologada. Falta assinar a premiação." };
    return { tipo: "NADA", texto: volta.desfecho === "RACHA" ? "Encerrada por acordo de racha." : volta.desfecho === "CAMPEA" ? "Campeã homologada e premiação assinada." : "Volta homologada." };
  }
  if (volta.status === "PENDENTE") {
    if (volta.fase !== "CLASSIFICATORIA" && volta.equipes === 1) return { tipo: "CONFERIR", texto: "Restou uma equipe na disputa. A comissão confere e declara a campeã." };
    const cancha = painel.canchas.find(({ id }) => id === volta.cancha_id), ocupacao = ocupacaoDaCancha(painel, volta.cancha_id);
    const outra = prova.voltas.find((item) => item.id !== volta.id && CORRENDO.includes(item.status));
    if (outra) return { tipo: "NADA", texto: `${equipes(volta.equipes)}. Espera terminar: ${tituloVolta(outra)}.` };
    if (ocupacao) return { tipo: "NADA", texto: `${equipes(volta.equipes)}. A cancha ${cancha?.nome ?? ""} está com ${ocupacao.prova.nome}, ${tituloVolta(ocupacao.volta)}.` };
    if (!cancha?.ativa) return { tipo: "NADA", texto: "A cancha desta volta está desativada." };
    return { tipo: "SORTEAR", texto: `${equipes(volta.equipes)} na disputa. Falta sortear a ordem de chamada.` };
  }
  const andamento = `${volta.concluidas} de ${equipes(volta.equipes)} ${volta.concluidas === 1 ? "concluiu" : "concluíram"}`;
  const pendencias = [volta.conflitos ? plural(volta.conflitos, "armada com resultado divergente", "armadas com resultado divergente") : "", volta.puladas ? plural(volta.puladas, "equipe pulada", "equipes puladas") : ""].filter(Boolean);
  if (pendencias.length) return { tipo: "CONFERIR", texto: `${andamento}. A comissão precisa decidir: ${pendencias.join(" e ")}.` };
  if (volta.equipes > 0 && volta.concluidas === volta.equipes) return { tipo: "CONFERIR", texto: "Todas as armadas foram lançadas. Falta conferir e homologar." };
  return { tipo: "ACOMPANHAR", texto: `${andamento}.` };
}
/** Permissão que o passo exige. Nulo quando não há decisão a tomar no painel. */
export const acaoDoPasso = ({ tipo }: Passo) => tipo === "SORTEAR" || tipo === "CONFERIR" || tipo === "PREMIAR" ? tipo : null;
/** O acordo é feito entre finalistas. Se a rodada estiver pela metade, quem recusa é o Hub, com o motivo. */
export const aceitaRacha = (volta: VoltaPainel, prova: Pick<ProvaPainel, "permite_racha">) => prova.permite_racha && volta.status !== "HOMOLOGADA" && (volta.fase === "FORCA_FINAL" || volta.fase === "MATA_MATA") && volta.equipes > 1;

export const DECISOES: Record<DecisaoComissao, string> = {
  DECLARAR_CAMPEA: "Declarar campeã a única equipe que restou", SEGUIR_DISPUTA: "Seguir para a próxima volta com a equipe que restou", MANTER_TODAS: "Manter na disputa todas as equipes desta volta",
};
export type Efeito = {
  /** O que a assinatura provoca, em frases. */
  frases: string[]; campea: string | null;
  /** Ficam fora das finais e exigem confirmação própria. */
  semForca: string[];
  /** Escolhas que o regulamento não resolve. Com alguma aqui, a homologação só sai depois da escolha. */
  decisoes: readonly DecisaoComissao[]; situacao: "EQUIPE_UNICA" | "NINGUEM_PASSOU" | null;
};
/** Traduz a prévia do Hub no que vai acontecer quando a volta for homologada. Nulo enquanto a volta não está pronta. */
export function efeitoDaHomologacao(previa: PreviaHomologacao, escolha: DecisaoComissao | null): Efeito | null {
  const { resultados, apuracao_final_sugerida: apuracao, desfecho_sugerido: desfecho } = previa;
  if (previa.status === "HOMOLOGADA" || !(previa.pronta_para_conferencia || desfecho?.situacao === "EQUIPE_UNICA")) return null;
  const base = { campea: null, semForca: [], decisoes: [], situacao: null };
  if (desfecho?.decisoes.length && desfecho.situacao !== "SEGUE") {
    const [unica] = desfecho.inscricoes, total = desfecho.inscricoes.length;
    const frases = { DECLARAR_CAMPEA: "A disputa termina e a equipe fica registrada como campeã.", SEGUIR_DISPUTA: "Fica pronta a próxima volta, só com esta equipe.", MANTER_TODAS: `Fica pronta uma nova volta com ${equipes(total)}.` };
    return { ...base, decisoes: desfecho.decisoes, situacao: desfecho.situacao, frases: escolha ? [frases[escolha]] : [], campea: escolha === "DECLARAR_CAMPEA" ? unica ?? null : null };
  }
  if (apuracao) {
    const [primeira] = apuracao.finalistas, seguem = apuracao.finalistas.length;
    if (apuracao.status === "CAMPEAO_DEFINIDO") return { ...base, frases: ["A disputa termina e a equipe fica registrada como campeã."], campea: primeira ?? null };
    return { ...base, frases: [apuracao.status === "MATA_MATA_CONTINUA" ? `${equipes(seguem)} acertaram e seguem em nova rodada de mata-mata.` : `Todas erraram. A rodada se repete com as mesmas ${equipes(seguem)}.`] };
  }
  if (desfecho) return { ...base, frases: [`${equipes(desfecho.inscricoes.length)} seguem na disputa.`, ...saida(resultados.length - desfecho.inscricoes.length)] };
  const distribuidas = resultados.filter(({ situacao_forca_sugerida }) => situacao_forca_sugerida !== null);
  if (distribuidas.length) {
    const forcas = new Map<string, number>();
    for (const { forca_sugerida: forca } of distribuidas) if (forca) forcas.set(forca, (forcas.get(forca) ?? 0) + 1);
    return { ...base, frases: [...forcas].sort(([a], [b]) => a.localeCompare(b, "pt-BR")).map(([forca, total]) => `Final da ${nomeForca(forca)} com ${equipes(total)}.`), semForca: distribuidas.filter(({ forca_sugerida }) => !forca_sugerida).map(({ inscricao_id }) => inscricao_id) };
  }
  return { ...base, frases: [`Fica pronta a próxima volta classificatória com ${equipes(resultados.length)}.`] };
}
const saida = (saem: number) => saem > 0 ? [`${equipes(saem)} ${saem === 1 ? "sai" : "saem"} da disputa.`] : [];

export const CLASSIFICACAO = { AGUARDANDO: "Falta concluir", CLASSIFICA: "Passa", NAO_CLASSIFICA: "Não passa", PONTUA: "Soma pontos" } as const;
export function situacaoSugerida(linha: PreviaHomologacao["resultados"][number]): string {
  if (linha.situacao_forca_sugerida) return linha.forca_sugerida ? nomeForca(linha.forca_sugerida) ?? "" : "Sem força";
  return CLASSIFICACAO[linha.classificacao_sugerida];
}

/** O que está digitado para cada equipe na premiação. */
export type CampoPremio = { colocacao: string; valor: string };
export type Colocacao = { inscricao_id: string; colocacao: number; valor_centavos: number };
/** Confere a premiação digitada antes de pedir o PIN. As regras são as mesmas do Hub; a mensagem sai com o código da equipe. */
export function lerPremiacao({ equipes: lista, campeao_inscricao_id: campea }: Pick<PreviaPremiacao, "equipes" | "campeao_inscricao_id">, campos: Readonly<Record<string, CampoPremio | undefined>>): { colocacoes: Colocacao[]; erros: string[] } {
  const colocacoes: Colocacao[] = [], erros: string[] = [];
  for (const { inscricao_id, codigo_formacao: codigo, premiacao } of lista) {
    const campo = campos[inscricao_id];
    if (premiacao || !campo || (!campo.colocacao && !campo.valor.trim())) continue;
    const colocacao = Number(campo.colocacao), valor_centavos = centavosDe(campo.valor);
    if (!campo.colocacao) { erros.push(`${codigo}: escolha a colocação.`); continue; }
    if (valor_centavos === null) { erros.push(`${codigo}: digite o valor em reais, como 500 ou 500,00. Só troféu? Digite 0.`); continue; }
    if (colocacao === 1 && inscricao_id !== campea) erros.push(campea ? `${codigo}: o primeiro lugar é da equipe campeã.` : `${codigo}: o primeiro lugar já foi dividido no acordo de racha.`);
    if (colocacao !== 1 && inscricao_id === campea) erros.push(`${codigo}: a campeã precisa ficar em primeiro lugar.`);
    colocacoes.push({ inscricao_id, colocacao, valor_centavos });
  }
  const premiada = lista.some(({ inscricao_id, premiacao }) => inscricao_id === campea && premiacao);
  if (campea && !premiada && !colocacoes.some(({ inscricao_id }) => inscricao_id === campea)) erros.push("Inclua a equipe campeã.");
  if (!colocacoes.length && !erros.length) erros.push("Informe pelo menos uma equipe.");
  return { colocacoes, erros };
}

export const quando = (instante: string) => new Date(instante).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
export const SITUACAO_RODEIO: Record<PainelRodeio["rodeio"]["status"], string> = { RASCUNHO: "Em preparação", INSCRICOES_ABERTAS: "Inscrições abertas", EM_ANDAMENTO: "Em andamento", ENCERRADO: "Encerrado", CANCELADO_CHUVA: "Cancelado por chuva", ARQUIVADO: "Arquivado" };

const CAMPOS: Record<string, string> = {
  resultado_binario: "resultado", valor_inscricao_centavos: "inscrição", valor_recompra_centavos: "recompra", valor_pote_centavos: "pote", valor_centavos: "valor", numero_voltas: "voltas", armadas_por_volta: "armadas por volta", cancha_padrao: "cancha padrão", nome_empresa: "empresa", porteira_aberta: "porteira aberta",
  data_inicio: "início", data_fim: "fim", decisao_comissao: "decisão da comissão", posicao: "posição", colocacao: "colocação", premiacoes: "prêmios", situacao: "situação", confirmar_sem_forca: "equipes sem força confirmadas", encerrado_em: "encerrado em", homologada_em: "homologada em", ativo: "ativo", papel: "função", forca: "força", acao: "ação", inscricao_online_ate: "inscrição online até",
  nome_entidade: "nome", slug: "identificador", cnpj: "CNPJ", regiao_tradicionalista: "região tradicionalista", uf: "estado", modelo_cobranca_padrao: "forma de cobrança", piso_minimo_rodeio_centavos: "mínimo por evento", taxa_split_padrao_bps: "taxa por inscrição", repassar_taxa_competidor: "competidor paga a taxa", tem_senha: "tem senha", expira_em: "vale até", email: "e-mail", ctg_no_gestaoctg: "CTG no GestãoCTG", codigo_no_gestaoctg: "código no GestãoCTG", lacadores: "laçadores",
  carteira: "Wallet ID", origem_conta: "origem da conta", dados_comerciais: "dados do CTG", conta_bancaria: "conta bancária", documentos: "documentos", confirmacao_anual: "confirmação anual", encerra_em: "encerramento marcado", repasse_centavos: "parte do CTG",
};
const SIM_OU_NAO = new Set(["ativo", "repassar_taxa_competidor"]), DA_CONTA = new Set(["origem_conta", "situacao", "dados_comerciais", "conta_bancaria", "documentos", "confirmacao_anual"]);
/** Nome legível de um campo da auditoria. Item de lista vem numerado a partir de 1. */
export const nomeCampo = (campo: string) => campo.split(".").map((parte) => /^\d+$/.test(parte) ? String(Number(parte) + 1) : CAMPOS[parte] ?? parte.replace(/_centavos$/, "").replace(/_json$/, "").replaceAll("_", " ")).join(" › ");
export function valorCampo(campo: string, valor: string | null): string {
  if (valor === null) return "vazio";
  if (/_centavos$/.test(campo) && /^-?\d+$/.test(valor)) return reais(Number(valor));
  if (/_bps$/.test(campo) && /^\d+$/.test(valor)) return `${String(Number(valor) / 100).replace(".", ",")}%`;
  if (SIM_OU_NAO.has(campo) && (valor === "1" || valor === "0")) return valor === "1" ? "sim" : "não";
  if (valor === "true" || valor === "false") return valor === "true" ? "sim" : "não";
  if (DA_CONTA.has(campo)) return valor === "EM_ANALISE" ? "em análise" : valor.toLowerCase().replaceAll("_", " ");
  if (/^\d{4}-\d{2}-\d{2}T/.test(valor) && !Number.isNaN(Date.parse(valor))) return quando(valor);
  return /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(valor) ? valor.toLowerCase().replaceAll("_", " ") : valor;
}
