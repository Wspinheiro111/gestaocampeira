"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { impressaoSchema } from "@gestao-campeira/contracts";
import { ErroHttp } from "../lib/api";
import { enviarAoHub, identificar } from "../lib/balcao-secretaria";
import { buscarArquivo, salvarArquivo } from "../lib/contingencia-narrador";
import { usarTerminal } from "./terminal";

type Situacao = "PARADO" | "ENVIANDO" | "ENVIADO" | "PREVIA" | "INCERTO" | "SEM_RESPOSTA" | "RECUSADO";
const textos: Record<Situacao, string> = {
  PARADO: "", ENVIANDO: "Imprimindo…", ENVIADO: "Enviado à impressora", PREVIA: "Sem impressora no Hub: baixe o PDF",
  INCERTO: "Confira o papel. Se não saiu, peça outra via", SEM_RESPOSTA: "O Hub não respondeu sobre a impressão", RECUSADO: "Impressão recusada",
};

/** Cada via é um pedido próprio. Repetir o mesmo pedido nunca imprime de novo, por isso a tela só cria outro quando alguém pede outra via. */
export function Comprovante({ tipo, registroId, nome, automatico = false }: { tipo: "INSCRICAO" | "TURNO_CAIXA" | "PREMIACAO"; registroId: string; nome: string; automatico?: boolean }) {
  const { rodeio, sessao, dispositivo } = usarTerminal();
  const [situacao, setSituacao] = useState<Situacao>("PARADO");
  const [erro, setErro] = useState("");
  const atual = useRef(sessao); atual.current = sessao;
  const pedido = useRef<ReturnType<typeof identificar> | null>(null), trava = useRef(false);
  const imprimir = useCallback(async (outraVia: boolean) => {
    if (trava.current) return;
    trava.current = true; setSituacao("ENVIANDO"); setErro("");
    if (outraVia || !pedido.current) pedido.current = identificar(dispositivo);
    // A impressora pode levar alguns segundos para aceitar os dados, daí o prazo maior.
    const resposta = await enviarAoHub({ caminho: `/api/v1/rodeios/${rodeio}/impressoes`, descricao: nome, corpo: { ...pedido.current, tipo, registro_id: registroId }, resposta: impressaoSchema }, atual.current.token, atual.current.base, 20_000);
    trava.current = false;
    if (resposta.tipo === "INCERTO") { setSituacao("SEM_RESPOSTA"); return; }
    if (resposta.tipo === "RECUSADO") { setSituacao("RECUSADO"); setErro(resposta.mensagem); return; }
    setSituacao(resposta.dados.estado === "EM_ENVIO" ? "SEM_RESPOSTA" : resposta.dados.estado);
  }, [dispositivo, nome, registroId, rodeio, tipo]);
  useEffect(() => { if (automatico) void imprimir(false); }, [automatico, imprimir]);
  async function baixar() {
    setErro("");
    try { salvarArquivo(await buscarArquivo(`/api/v1/rodeios/${rodeio}/impressoes/pdf?tipo=${tipo}&registro_id=${registroId}`, "pdf", sessao.token, sessao.base), `comprovante-${nome.toLowerCase()}.pdf`); }
    catch (falha) { setErro(falha instanceof ErroHttp || falha instanceof Error ? falha.message : "Não foi possível baixar o PDF."); }
  }
  return <div className="comprovante">
    <span role="status" className={["INCERTO", "SEM_RESPOSTA", "RECUSADO"].includes(situacao) ? "comprovante-alerta" : ""}>{textos[situacao]}{erro && ` ${erro}`}</span>
    {situacao === "SEM_RESPOSTA" ? <button type="button" onClick={() => void imprimir(false)} aria-label={`Confirmar a impressão de ${nome}`}>Confirmar impressão</button>
      : <button type="button" disabled={situacao === "ENVIANDO"} onClick={() => void imprimir(true)} aria-label={`${situacao === "PARADO" ? "Imprimir" : "Outra via de"} ${nome}`}>{situacao === "PARADO" ? "Imprimir" : "Outra via"}</button>}
    <button type="button" onClick={() => void baixar()} aria-label={`Baixar PDF de ${nome}`}>PDF</button>
  </div>;
}
