"use client";

import { useRef, useState } from "react";
import { cobrancaPublicaSchema } from "@gestao-campeira/contracts";
import { requisitar } from "../../../../lib/api";
import { dataBrasileira, reais } from "../../../../lib/balcao-secretaria";
import { SITUACOES, aindaMuda, caminhoPublico } from "../../../../lib/portal";
import { Qr } from "../../../qr";
import { usarPublico } from "../../usar-publico";

/** Situação do pagamento, sempre lida do serviço: a página nunca se dá por paga sozinha. */
export function Cobranca({ slug, base, inscricaoId, aoVoltar }: { slug: string; base: string; inscricaoId: string; aoVoltar: () => void }) {
  const [definitiva, setDefinitiva] = useState(false);
  const { retrato: cobranca, estado } = usarPublico(`cobranca:${inscricaoId}`, async (sinal) => {
    const lida = cobrancaPublicaSchema.parse(await requisitar(caminhoPublico(slug, `/cobrancas/${encodeURIComponent(inscricaoId)}`), undefined, undefined, base, sinal));
    if (!aindaMuda(lida.situacao)) setDefinitiva(true);
    return lida;
  }, { intervaloMs: definitiva ? 300_000 : 8000, validadeMs: 30_000 });
  const voltar = <button type="button" className="link" onClick={aoVoltar}>Fazer outra inscrição</button>;
  if (estado === "NAO_ENCONTRADA") return <section className="cartao"><h2>Inscrição não encontrada</h2><p>Confira o endereço. Se você pagou, procure a secretaria com o comprovante.</p>{voltar}</section>;
  if (!cobranca) return <p className="cartao" role="status">{estado === "ABRINDO" ? "Abrindo a inscrição…" : "Sem conexão com o serviço. A página tenta de novo sozinha."}</p>;
  const { titulo, texto, tom } = SITUACOES[cobranca.situacao], pagar = cobranca.situacao === "AGUARDANDO_PAGAMENTO";
  return <section className="cartao cobranca" aria-label="Pagamento da inscrição">
    <div className={`situacao situacao-${tom}`} role="status"><h2>{titulo}</h2><p>{texto}</p></div>
    {estado === "ANTIGO" && <p className="aviso aviso-atencao" role="alert">Sem conexão agora. A situação pode ter mudado desde a última consulta.</p>}
    {cobranca.demonstracao && <p className="aviso aviso-atencao">Demonstração: esta cobrança não tem valor. Não pague.</p>}
    <dl><div><dt>Código da inscrição</dt><dd className="codigo">{cobranca.codigo_formacao}</dd></div><div><dt>Prova</dt><dd>{cobranca.modalidade}</dd></div><div><dt>Total</dt><dd>{reais(cobranca.valor_total_centavos)}</dd></div>{pagar && <div><dt>Pague até</dt><dd>{dataBrasileira(cobranca.vence_em)}</dd></div>}</dl>
    {pagar && cobranca.pix_copia_e_cola && <Pix codigo={cobranca.pix_copia_e_cola} />}
    {pagar && cobranca.url_pagamento && <p><a className="principal enviar" href={cobranca.url_pagamento} target="_blank" rel="noopener noreferrer">Abrir a página de pagamento</a></p>}
    {pagar && <p className="nota">Pode fechar esta página: a inscrição fica guardada neste aparelho e abre de novo pelo mesmo endereço.</p>}
    {voltar}
  </section>;
}

function Pix({ codigo }: { codigo: string }) {
  const campo = useRef<HTMLTextAreaElement>(null), [recado, setRecado] = useState("");
  async function copiar() {
    try { await navigator.clipboard.writeText(codigo); setRecado("Código copiado. Abra o aplicativo do banco e escolha Pix copia e cola."); }
    catch { campo.current?.focus(); campo.current?.select(); setRecado("Selecione o código e copie pelo menu do aparelho."); }
  }
  return <div className="pix"><label>Pix copia e cola<textarea ref={campo} readOnly rows={3} value={codigo} onFocus={(evento) => evento.target.select()} /></label>
    <button type="button" className="principal enviar" onClick={() => void copiar()}>Copiar código Pix</button><p role="status">{recado}</p>
    <figure><Qr conteudo={codigo} rotulo="QR Code do Pix" /><figcaption>Em outro aparelho, aponte a câmera do aplicativo do banco.</figcaption></figure></div>;
}
