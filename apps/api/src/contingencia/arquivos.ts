import { readFile } from "node:fs/promises";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, rgb } from "pdf-lib";
import { strToU8, zipSync } from "fflate";
import type { Contingencia } from "./dados.js";

const nomes: Record<string, string> = { CLASSIFICATORIA: "Classificatória", FORCA_FINAL: "Final por força", MATA_MATA: "Mata-mata", DESEMPATE: "Desempate", PENDENTE: "Pendente", EM_ANDAMENTO: "Em andamento", PAUSADA: "Pausada", ENCERRADA: "Encerrada", HOMOLOGADA: "Homologada", AGUARDANDO: "Aguardando", NA_BRETE: "Na brete", CONCLUIDO: "Concluído", PULADO: "Pulado", POSITIVA: "Positiva", NEGATIVA: "Negativa", REPETICAO: "Repetição", FALTA: "Falta", WO: "W.O.", ATIVA: "Ativa", ATIVA_COM_CONFLITO: "Ativa com conflito", CONFLITO: "Conflito pendente" };
const rotulo = (valor: string | null) => valor ? (nomes[valor] ?? valor) : "";
const limpar = (valor: string) => valor.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/gu, " ").trim();
// O apóstrofo impede fórmulas ao abrir o arquivo em planilhas.
function celula(valor: string | number | null): string {
  let texto = limpar(String(valor ?? ""));
  if (/^[\s]*[=+\-@]/u.test(texto)) texto = `'${texto}`;
  return `"${texto.replace(/"/gu, '""')}"`;
}

export function gerarCsv(dados: Contingencia): Uint8Array {
  const linhas: (string | number | null)[][] = [["Gerado em UTC", "Rodeio", "Cancha", "Modalidade", "Fase", "Força", "Volta", "Situação da volta", "Posição", "Inscrição", "Situação na fila", "Ordem do integrante", "Laçador", "Na brete", "Tentativa", "Resultado", "Versão", "Ocorrida em UTC", "Positivas da equipe", "Conflitos pendentes"]];
  const cabecalho = [dados.gerado_em, dados.rodeio, dados.cancha, dados.modalidade, rotulo(dados.fase), dados.forca, dados.numero_volta, rotulo(dados.status_volta)];
  for (const item of dados.inscricoes) for (const membro of item.membros) {
    const armadas = membro.armadas.length ? membro.armadas : [null];
    for (const armada of armadas) linhas.push([...cabecalho, item.posicao, item.codigo, rotulo(item.situacao), membro.ordem, membro.nome, membro.na_brete ? "Sim" : "Não", armada?.tentativa ?? null, rotulo(armada?.resultado ?? null), rotulo(armada?.versao ?? null), armada?.ocorrida_em ?? null, item.positivas, item.conflitos]);
  }
  if (linhas.length === 1) linhas.push([...cabecalho, null, null, null, null, null, null, null, null, null, null, null, null]);
  return strToU8(`\uFEFF${linhas.map((linha) => linha.map(celula).join(";")).join("\r\n")}\r\n`);
}

let fonte: Promise<Uint8Array> | undefined;
function carregarFonte() {
  return fonte ??= readFile(new URL("../../assets/DejaVuSans.ttf", import.meta.url)).catch((erro: unknown) => { fonte = undefined; throw erro; });
}

export async function gerarPdf(dados: Contingencia): Promise<Uint8Array> {
  const documento = await PDFDocument.create();
  documento.registerFontkit(fontkit);
  const letra = await documento.embedFont(await carregarFonte(), { subset: true });
  const caracteres = new Set(letra.getCharacterSet());
  const textoSeguro = (texto: string) => Array.from(limpar(texto), (letra) => caracteres.has(letra.codePointAt(0) ?? 0) ? letra : "�").join("");
  const tamanho = 9, margem = 36, altura = 841.89, largura = 595.28, passo = 13;
  const larguras = new Map<string, number>();
  const medir = (texto: string, tamanhoFonte: number) => {
    const chave = `${tamanhoFonte}:${texto}`;
    const guardada = larguras.get(chave);
    if (guardada !== undefined) return guardada;
    const valor = letra.widthOfTextAtSize(texto, tamanhoFonte);
    larguras.set(chave, valor);
    return valor;
  };
  let pagina = documento.addPage([largura, altura]);
  let numeroPagina = 1;
  let y = altura - margem;
  const escrever = (texto: string, destaque = false) => {
    const seguro = textoSeguro(texto);
    let linha = "", larguraLinha = 0;
    const tamanhoFonte = destaque ? 10 : tamanho;
    const limite = largura - 2 * margem;
    const desenhar = (valor: string) => {
      if (y < margem + passo) {
        pagina = documento.addPage([largura, altura]); y = altura - margem;
        pagina.drawText(textoSeguro(`GESTÃO CAMPEIRA — CONTINGÊNCIA | Continuação — Página ${++numeroPagina}`), { x: margem, y, size: 9, font: letra, color: rgb(0.05, 0.25, 0.12) });
        y -= passo * 2;
      }
      pagina.drawText(valor || " ", { x: margem, y, size: destaque ? 10 : tamanho, font: letra, color: destaque ? rgb(0.05, 0.25, 0.12) : rgb(0, 0, 0) });
      y -= passo;
    };
    for (const palavra of seguro.split(/\s+/u)) {
      const larguraPalavra = medir(palavra, tamanhoFonte);
      const espaco = linha ? medir(" ", tamanhoFonte) : 0;
      if (linha && larguraLinha + espaco + larguraPalavra > limite) { desenhar(linha); linha = ""; larguraLinha = 0; }
      if (larguraPalavra > limite) {
        for (const caractere of palavra) {
          const larguraCaractere = medir(caractere, tamanhoFonte);
          if (linha && larguraLinha + larguraCaractere > limite) { desenhar(linha); linha = ""; larguraLinha = 0; }
          linha += caractere; larguraLinha += larguraCaractere;
        }
      } else {
        if (linha) { linha += " "; larguraLinha += medir(" ", tamanhoFonte); }
        linha += palavra; larguraLinha += larguraPalavra;
      }
    }
    desenhar(linha);
  };
  escrever("GESTÃO CAMPEIRA — CONTINGÊNCIA", true);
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
  return documento.save({ useObjectStreams: true });
}

export async function gerarArquivo(dados: Contingencia, formato: "zip" | "pdf" | "csv") {
  if (formato === "csv") return { tipo: "text/csv; charset=utf-8", nome: "contingencia.csv", bytes: gerarCsv(dados) };
  const pdf = await gerarPdf(dados);
  if (formato === "pdf") return { tipo: "application/pdf", nome: "contingencia.pdf", bytes: pdf };
  return { tipo: "application/zip", nome: "contingencia.zip", bytes: zipSync({ "contingencia.pdf": pdf, "contingencia.csv": gerarCsv(dados) }, { level: 0 }) };
}
