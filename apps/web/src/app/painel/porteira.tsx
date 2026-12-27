"use client";

import { useState } from "react";
import { porteiraEventoSchema } from "@gestao-campeira/contracts";
import { identificar } from "../../lib/balcao-secretaria";
import { podeFazer } from "../../lib/painel";
import { usarTerminal } from "../terminal";
import { Assinatura } from "./assinatura";

/** Antes do início quem recebe inscrição é a página do rodeio; depois, a secretaria. */
const TEXTO = {
  HUB: { fechar: "Com a porteira fechada, a secretaria não recebe inscrição nem recompra desta prova. As voltas em andamento seguem normalmente.", reabrir: "A secretaria volta a receber inscrições e recompras desta prova.",
    fechada: "fechada. A secretaria não recebe mais inscrição nem recompra desta prova.", aberta: "reaberta." },
  NUVEM: { fechar: "Com a porteira fechada, a página do rodeio não recebe inscrição nem pré-fila desta prova. Quem já se inscreveu continua inscrito.", reabrir: "A página do rodeio volta a receber inscrições desta prova.",
    fechada: "fechada. A página do rodeio não recebe mais inscrição desta prova.", aberta: "reaberta. A página do rodeio volta a receber inscrições." },
} as const;

/** Situação da porteira de uma prova. `muda` diz se o serviço que atende a tela aceita a mudança agora. */
export function Porteira({ prova, aberta, muda, aoMudar, aoAvisar }: { prova: { id: string; nome: string }; aberta: boolean; muda: boolean; aoMudar: () => void; aoAvisar: (texto: string) => void }) {
  const { sessao, dispositivo, ocupado, enviar } = usarTerminal(), textos = TEXTO[sessao.servico];
  const [aberto, setAberto] = useState(false), [recusa, setRecusa] = useState("");
  const acao = aberta ? "FECHAR" : "REABRIR";
  return <div className="porteira-prova"><p><span className={aberta ? "etiqueta etiqueta-ok" : "etiqueta"}>{aberta ? "Porteira aberta" : "Porteira fechada"}</span>
    {muda && podeFazer(sessao.papel, "PORTEIRA") && !aberto && <button type="button" className="link" disabled={ocupado} aria-label={`${aberta ? "Fechar" : "Reabrir"} a porteira de ${prova.nome}`} onClick={() => { setRecusa(""); setAberto(true); }}>{aberta ? "Fechar porteira…" : "Reabrir porteira…"}</button>}</p>
    {aberto && <Assinatura semPin focar botao={aberta ? "Fechar a porteira" : "Reabrir a porteira"} exemplo={aberta ? "Prazo de inscrição encerrado" : "Equipe na fila antes do prazo"} recusa={recusa} aoVoltar={() => setAberto(false)}
      aoAssinar={({ motivo }) => { setRecusa(""); enviar({ caminho: `/api/v1/modalidades/${prova.id}/porteira`, descricao: "mudança da porteira", corpo: { ...identificar(dispositivo), acao, motivo }, resposta: porteiraEventoSchema }, (resposta) => {
        aoMudar();
        if (resposta.tipo === "RECUSADO") { setRecusa(resposta.mensagem); return; }
        setAberto(false); aoAvisar(`${prova.nome}: porteira ${acao === "FECHAR" ? textos.fechada : textos.aberta}`);
      }); }}><p>{aberta ? textos.fechar : textos.reabrir}</p></Assinatura>}
  </div>;
}
