"use client";

import { useState } from "react";
import { recebimentoSalvoSchema } from "@gestao-campeira/contracts";
import type { ContaRecebimento, Recebimento as Dados } from "@gestao-campeira/contracts";
import { etapasDaConta, lembretesDaConta, podeConfirmar, resumoDaConta, taxaDoTeste } from "../../lib/recebimento";
import { Formulario, usarFormulario } from "../painel/cadastro/formulario";
import { Etapas } from "../painel/ctg/recebimento";

const semCampos = () => ({}), nadaALer = () => ({ dados: {}, erros: {} }), sempre = () => true;
function Confirmar({ base, conta, aoVoltar, aoSalvar }: { base: string; conta: ContaRecebimento; aoVoltar: () => void; aoSalvar: (texto: string) => void }) {
  const { estado, salvar } = usarFormulario({ gravado: null, montar: semCampos, ler: nadaALer, exigeMotivo: sempre });
  return <Formulario rotulo="Confirmar a conta de recebimento" estado={estado} botao="Confirmar a conta" aoVoltar={aoVoltar} motivoTexto="O que você conferiu" motivoExemplo="No painel do Asaas a conta aparece aprovada, no CNPJ do CTG"
    aoSalvar={() => salvar(() => ({ caminho: `${base}/recebimento/confirmar`, descricao: "confirmação da conta", corpo: { conta_id: conta.id }, resposta: recebimentoSalvoSchema }), () => aoSalvar("Conta confirmada. O CTG já pode cobrar pela internet."))}>
    <p>Use só quando o Asaas já aprovou a conta e o aviso dele não chegou aqui. A partir daí, a inscrição pela internet passa a cobrar e a parte do CTG vai para esta conta.</p></Formulario>;
}
/** A administração acompanha a conta que o patrão ligou. Escolher a conta é só dele. */
export function RecebimentoCtg({ base, recebimento: { modo, recebe, conta, teste }, aoSalvar }: { base: string; recebimento: Dados; aoSalvar: (texto: string) => void }) {
  const [aberta, setAberta] = useState(false), taxa = teste && conta && taxaDoTeste(teste, conta.provedor);
  if (modo !== "CONTA") return null;
  return <section className="bloco" aria-label="Recebimento"><h3>Recebimento</h3>
    <p>{resumoDaConta(conta)} {conta?.pedido === "PRONTA" && <span className={recebe ? "etiqueta etiqueta-ok" : "etiqueta"}>{recebe ? "Já recebe pela internet" : "Ainda não recebe"}</span>}</p>
    {conta?.pedido === "PRONTA" && <>{conta.carteira && <p className="dica">{conta.provedor === "ASAAS" ? "Wallet ID" : "Conta no Mercado Pago"} <span className="endereco">{conta.carteira}</span></p>}
      {lembretesDaConta(conta).map((texto) => <p key={texto} className="aviso-comissao">{texto}</p>)}<Etapas etapas={etapasDaConta(conta)} />
      {taxa && <p className={taxa.faltou ? "aviso-comissao" : undefined}>{taxa.texto}</p>}
      {podeConfirmar(conta) && (aberta ? <Confirmar base={base} conta={conta} aoVoltar={() => setAberta(false)} aoSalvar={(texto) => { setAberta(false); aoSalvar(texto); }} /> : <button type="button" onClick={() => setAberta(true)}>O Asaas já aprovou…</button>)}</>}</section>;
}
