"use client";

import { useState } from "react";
import type { LinkAcesso } from "@gestao-campeira/contracts";
import { origemDoPortal } from "../lib/api";
import { convite } from "../lib/entidade";
import { quando } from "../lib/painel";

/** O link aparece só aqui, uma vez, para quem vai entregá-lo. Quem abrir primeiro é que cria a senha, então ele vai para uma pessoa só. */
export function LinkDeAcesso({ link, nome, aoEntregar }: { link: LinkAcesso; nome: string; aoEntregar: () => void }) {
  const [aviso, setAviso] = useState(""), url = `${origemDoPortal()}${link.caminho}`, ate = quando(link.expira_em), mensagem = convite(link, nome, url, ate);
  async function copiar() {
    try { await navigator.clipboard.writeText(mensagem); setAviso("Mensagem copiada, com o link."); }
    catch { setAviso("Não deu para copiar. Selecione o endereço acima e copie à mão."); }
  }
  return <div className="confirmacao" role="group" aria-label={`Link de ${nome}`}>
    <p>{link.tipo === "CONVITE" ? "Convite" : "Link para senha nova"} de <strong>{nome}</strong> pronto. Mande agora, ele não aparece de novo:</p><p className="endereco">{url}</p>
    <p className="dica">Mande só para {nome}: quem abrir primeiro é que cria a senha. Serve uma vez e vale até {ate}.</p>
    <div className="botoes"><button type="button" className="principal" autoFocus onClick={() => { void copiar(); }}>Copiar a mensagem</button>
      <a href={`https://wa.me/?text=${encodeURIComponent(mensagem)}`} target="_blank" rel="noopener noreferrer">Mandar pelo WhatsApp</a><button type="button" onClick={aoEntregar}>Já mandei</button></div>
    <p role="status">{aviso}</p></div>;
}
