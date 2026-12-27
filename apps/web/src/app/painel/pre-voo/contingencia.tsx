"use client";

import { useRef, useState } from "react";
import type { FormEvent } from "react";
import { FileText } from "lucide-react";
import { v7 } from "uuid";
import { ehRegistro, origem, requisitar } from "../../../lib/api";
import { salvarArquivo } from "../../../lib/contingencia-narrador";

type Arquivos = { prova: Record<string, unknown>; confirmacao_id: string; pdf: Blob; csv: Blob };
type Props = { rodeio: string; token: string; pronto: boolean; aoConfirmar: (mensagem: string) => void };

async function conferirArquivo(base64: unknown, sha256: unknown, tipo: string, inicio: string): Promise<Blob> {
  if (typeof base64 !== "string" || typeof sha256 !== "string") throw new Error("O Hub não devolveu os arquivos de contingência.");
  const bytes = Uint8Array.from(atob(base64), (letra) => letra.charCodeAt(0));
  const resumo = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
  if (resumo !== sha256 || !new TextDecoder().decode(bytes.subarray(0, 64)).startsWith(inicio)) throw new Error("Um arquivo de contingência chegou incompleto ou alterado. Gere os arquivos novamente.");
  return new Blob([bytes], { type: tipo });
}

/** Quem monta o componente usa o rodeio como chave: trocar de rodeio descarta os arquivos do anterior. */
export function TesteContingencia({ rodeio, token, pronto, aoConfirmar }: Props) {
  const [arquivos, setArquivos] = useState<Arquivos | null>(null); const [codigo, setCodigo] = useState("");
  const [ocupado, setOcupado] = useState(false); const [erro, setErro] = useState("");
  const emAndamento = useRef(false);
  async function executar(acao: () => Promise<void>) {
    if (emAndamento.current) return;
    emAndamento.current = true; setErro(""); setOcupado(true);
    try { await acao(); }
    catch (e) { setErro(e instanceof Error ? e.message : "Não foi possível concluir o teste de contingência."); }
    finally { emAndamento.current = false; setOcupado(false); }
  }
  const gerar = () => executar(async () => {
    if (!crypto.subtle) throw new Error("Use um navegador atualizado em conexão segura para conferir os arquivos.");
    setArquivos(null); setCodigo("");
    const hub = origem(process.env.NEXT_PUBLIC_HUB_API_URL, true);
    const identidade = await requisitar("/api/v1/preflight/identidade", undefined, undefined, hub);
    if (!ehRegistro(identidade) || typeof identidade.hub_device_id !== "string") throw new Error("Identidade do Hub inválida.");
    const provaId = v7();
    const autorizacao = await requisitar(`/api/v1/rodeios/${encodeURIComponent(rodeio)}/preflight/autorizar-coleta`, token, { client_mutation_id: v7(), coleta_id: provaId, hub_device_id: identidade.hub_device_id });
    if (!ehRegistro(autorizacao)) throw new Error("Autorização do teste inválida.");
    const resultado = await requisitar("/api/v1/preflight/contingencia/operador", undefined, autorizacao, hub);
    if (!ehRegistro(resultado) || resultado.aprova_preflight !== false || !ehRegistro(resultado.prova) || !ehRegistro(resultado.prova.conteudo) || resultado.prova.conteudo.client_mutation_id !== provaId || resultado.prova.conteudo.rodeio_id !== rodeio) throw new Error("O Hub não devolveu uma prova válida; gere os arquivos novamente.");
    const { conteudo } = resultado.prova;
    const pdf = await conferirArquivo(resultado.pdf_base64, conteudo.pdf_sha256, "application/pdf", "%PDF-");
    const csv = await conferirArquivo(resultado.csv_base64, conteudo.csv_sha256, "text/csv;charset=utf-8", '"Gerado em UTC"');
    setArquivos({ prova: resultado.prova, confirmacao_id: v7(), pdf, csv });
  });
  const confirmar = (evento: FormEvent<HTMLFormElement>) => {
    evento.preventDefault();
    if (!arquivos) return;
    void executar(async () => {
      const confirmado = await requisitar(`/api/v1/rodeios/${encodeURIComponent(rodeio)}/preflight/confirmar-contingencia`, token, { client_mutation_id: arquivos.confirmacao_id, prova: arquivos.prova, codigo_arquivo: codigo });
      if (!ehRegistro(confirmado) || confirmado.rodeio_id !== rodeio || confirmado.contingencia_confirmada !== true) throw new Error("Confirmação inválida; repita com o mesmo código.");
      setArquivos(null); setCodigo("");
      aoConfirmar("Arquivos de contingência conferidos. Confira os demais itens antes da abertura.");
    });
  };
  return <section className="impressora" aria-label="Teste de contingência"><h2>Teste do botão de pânico</h2>
    <p>O Hub gera o PDF e o CSV de contingência com as cinco armadas do ensaio. Baixe e abra os dois neste computador e informe o código que aparece no nome do rodeio.</p>
    <button className="secundario" type="button" disabled={!pronto || ocupado} onClick={() => void gerar()}><FileText size={19} aria-hidden /> {arquivos ? "Gerar arquivos novamente" : "Gerar arquivos de contingência"}</button>
    {!pronto && <p>Conclua primeiro o teste de banco e ensaio.</p>}
    {arquivos && <><div className="acoes-linha"><button className="secundario" type="button" onClick={() => salvarArquivo(arquivos.pdf, "teste-de-contingencia.pdf")}>Baixar PDF de teste</button>
      <button className="secundario" type="button" onClick={() => salvarArquivo(arquivos.csv, "teste-de-contingencia.csv")}>Baixar CSV de teste</button></div>
      <form onSubmit={confirmar} className="confirmar"><label>Código do arquivo<input value={codigo} onChange={(e) => setCodigo(e.target.value.toUpperCase())} pattern="CG-[0-9A-Fa-f]{16}" placeholder="CG-0000000000000000" autoComplete="off" required /></label><button className="principal" disabled={ocupado}>Confirmar arquivos</button></form></>}
    {erro && <p className="erro" role="alert">{erro}</p>}
  </section>;
}
