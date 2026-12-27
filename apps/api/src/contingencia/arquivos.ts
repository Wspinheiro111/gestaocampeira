import { zipSync } from "fflate";
import { escreverCsv } from "../documentos/csv.js";
import type { Celula } from "../documentos/csv.js";
import { criarFolha } from "../documentos/pdf.js";
import type { Contingencia } from "./dados.js";

const nomes: Record<string, string> = { CLASSIFICATORIA: "Classificatória", FORCA_FINAL: "Final por força", MATA_MATA: "Mata-mata", DESEMPATE: "Desempate", PENDENTE: "Pendente", EM_ANDAMENTO: "Em andamento", PAUSADA: "Pausada", ENCERRADA: "Encerrada", HOMOLOGADA: "Homologada", AGUARDANDO: "Aguardando", NA_BRETE: "Na brete", CONCLUIDO: "Concluído", PULADO: "Pulado", POSITIVA: "Positiva", NEGATIVA: "Negativa", REPETICAO: "Repetição", FALTA: "Falta", WO: "W.O.", ATIVA: "Ativa", ATIVA_COM_CONFLITO: "Ativa com conflito", CONFLITO: "Conflito pendente" };
const rotulo = (valor: string | null) => valor ? (nomes[valor] ?? valor) : "";

export function gerarCsv(dados: Contingencia): Uint8Array {
  const linhas: Celula[][] = [["Gerado em UTC", "Rodeio", "Cancha", "Modalidade", "Fase", "Força", "Volta", "Situação da volta", "Posição", "Inscrição", "Situação na fila", "Ordem do integrante", "Laçador", "Na brete", "Tentativa", "Resultado", "Versão", "Ocorrida em UTC", "Positivas da equipe", "Conflitos pendentes"]];
  const cabecalho = [dados.gerado_em, dados.rodeio, dados.cancha, dados.modalidade, rotulo(dados.fase), dados.forca, dados.numero_volta, rotulo(dados.status_volta)];
  for (const item of dados.inscricoes) for (const membro of item.membros) {
    const armadas = membro.armadas.length ? membro.armadas : [null];
    for (const armada of armadas) linhas.push([...cabecalho, item.posicao, item.codigo, rotulo(item.situacao), membro.ordem, membro.nome, membro.na_brete ? "Sim" : "Não", armada?.tentativa ?? null, rotulo(armada?.resultado ?? null), rotulo(armada?.versao ?? null), armada?.ocorrida_em ?? null, item.positivas, item.conflitos]);
  }
  if (linhas.length === 1) linhas.push([...cabecalho, null, null, null, null, null, null, null, null, null, null, null, null]);
  return escreverCsv(linhas);
}

export async function gerarPdf(dados: Contingencia): Promise<Uint8Array> {
  const { escrever, salvar } = await criarFolha("GESTÃO CAMPEIRA — CONTINGÊNCIA");
  escrever(`Rodeio: ${dados.rodeio} | Cancha: ${dados.cancha}`);
  escrever(`Gerado em UTC: ${dados.gerado_em}`);
  escrever(dados.modalidade ? `Modalidade: ${dados.modalidade} | ${rotulo(dados.fase)} ${dados.numero_volta ?? ""}${dados.forca ? ` | Força ${dados.forca}` : ""} | Situação: ${rotulo(dados.status_volta)}` : "Nenhuma volta ativa nesta cancha.");
  escrever("Positivas contam somente decisões ativas. Conflitos exigem revisão da comissão.");
  escrever("Caractere não disponível na fonte aparece como �; consulte o CSV para mais detalhes.");
  if (dados.modalidade && !dados.inscricoes.length) escrever("Nenhuma inscrição na fila.");
  for (const item of dados.inscricoes) {
    escrever(`${item.posicao}. ${item.codigo} | ${rotulo(item.situacao)} | Positivas: ${item.positivas} | Conflitos: ${item.conflitos}`, true);
    for (const membro of item.membros) {
      const armadas = membro.armadas.length ? membro.armadas.map((armada) => `${armada.tentativa}: ${rotulo(armada.resultado)} (${rotulo(armada.versao)})`).join("; ") : "Sem armadas registradas";
      escrever(`${membro.ordem}º laçador: ${membro.nome}${membro.na_brete ? " — NA BRETE" : ""} | ${armadas}`);
    }
  }
  return salvar();
}

export async function gerarArquivo(dados: Contingencia, formato: "zip" | "pdf" | "csv") {
  if (formato === "csv") return { tipo: "text/csv; charset=utf-8", nome: "contingencia.csv", bytes: gerarCsv(dados) };
  const pdf = await gerarPdf(dados);
  if (formato === "pdf") return { tipo: "application/pdf", nome: "contingencia.pdf", bytes: pdf };
  return { tipo: "application/zip", nome: "contingencia.zip", bytes: zipSync({ "contingencia.pdf": pdf, "contingencia.csv": gerarCsv(dados) }, { level: 0 }) };
}
