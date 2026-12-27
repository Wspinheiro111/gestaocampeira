"use client";

import { useState } from "react";
import { v7 } from "uuid";
import { z } from "zod";
import { configuracaoRodeioSchema } from "@gestao-campeira/contracts";
import { usarRascunho } from "../../rascunho";
import { usarTerminal } from "../../terminal";
import { Assinatura } from "../assinatura";
import { EstadoLeitura, usarCadastro, usarLeitura } from "./contexto";

const servidorSchema = z.object({ servidor: z.string().nullable() });

/** O link do sistema de contabilidade costuma trazer uma chave: depois de gravado, só o nome do servidor volta à tela. */
export function EnderecoErp() {
  const { rodeio, ocupado, conectado, enviar } = usarTerminal(), { avisar } = usarCadastro(), consulta = usarLeitura("configuracao", configuracaoRodeioSchema), servidor = consulta.dados?.erp_servidor ?? null;
  const [tela, setTela] = useState<"DEFINIR" | "RETIRAR" | null>(null), [url, setUrl] = useState(""), [recusa, setRecusa] = useState("");
  usarRascunho(url !== "");
  function abrir(qual: typeof tela) { setTela(qual); setUrl(""); setRecusa(""); }
  return <section className="bloco" aria-label="Endereço da contabilidade"><h3>Endereço da contabilidade</h3><EstadoLeitura consultas={[consulta]}>
    <p>{servidor ? <>O fechamento pode ser enviado para <strong>{servidor}</strong>.</> : "Informe o endereço para enviar o fechamento direto ao sistema do contador."}</p>
    {tela === null ? <div className="botoes"><button type="button" disabled={ocupado || !conectado} onClick={() => abrir("DEFINIR")}>{servidor ? "Trocar o endereço" : "Informar o endereço"}</button>{servidor && <button type="button" className="link" disabled={ocupado || !conectado} onClick={() => abrir("RETIRAR")}>Retirar…</button>}</div>
      : <Assinatura semPin focar={tela === "RETIRAR"} botao={tela === "DEFINIR" ? "Gravar o endereço" : "Retirar o endereço"} exemplo={tela === "DEFINIR" ? "Contador novo, sistema trocado em março" : "Contador não usa mais este sistema"} pronto={tela === "RETIRAR" || url.trim() !== ""} recusa={recusa} aoVoltar={() => abrir(null)}
        aoAssinar={({ motivo }) => { setRecusa(""); enviar({ caminho: `/api/v1/rodeios/${rodeio}/erp`, descricao: "mudança do endereço da contabilidade", corpo: { client_mutation_id: v7(), url: tela === "DEFINIR" ? url.trim() : null, motivo }, resposta: servidorSchema }, (resposta) => {
          if (resposta.tipo === "RECUSADO") { setRecusa(resposta.campos[0]?.mensagem ?? resposta.mensagem); return; }
          abrir(null); consulta.atualizar(); avisar(resposta.dados.servidor ? `Fechamento configurado para ${resposta.dados.servidor}.` : "Endereço da contabilidade retirado.");
        }); }}>
        {tela === "DEFINIR" ? <><label>Endereço que recebe o fechamento<input autoFocus type="url" inputMode="url" autoComplete="off" spellCheck={false} maxLength={2000} value={url} disabled={ocupado} placeholder="https://" onChange={(evento) => setUrl(evento.target.value)} /></label><p className="dica">Quem fornece é o contador ou o sistema dele. Se o link tiver uma chave, ela não aparece mais depois de gravada.</p></> : <p>O fechamento deixa de poder ser enviado para {servidor}. O que já foi enviado continua lá.</p>}</Assinatura>}
  </EstadoLeitura></section>;
}
