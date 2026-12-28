"use client";

import { useState } from "react";
import { cobrancaPublicaSchema } from "@gestao-campeira/contracts";
import type { CobrancaPublica } from "@gestao-campeira/contracts";
import { requisitar } from "../../../../lib/api";
import { dataBrasileira, reais } from "../../../../lib/balcao-secretaria";
import { SITUACAO_DA_PARTE, SITUACOES, aindaMuda, caminhoPublico, nomeDaParte } from "../../../../lib/portal";
import { MarcaProvedor, Pix } from "../../../pix";
import { usarPublico } from "../../usar-publico";

const Pagina = ({ url, provedor }: { url: string; provedor: CobrancaPublica["provedor"] }) => <p><a className="principal enviar" href={url} target="_blank" rel="noopener noreferrer">{provedor === "MERCADO_PAGO" ? "Pagar no Mercado Pago" : "Abrir a página de pagamento"}</a></p>;

/** Cada código em seu bloco. Fica aberto o primeiro que falta, para quem fez a inscrição não procurar. */
function Partes({ cobranca }: { cobranca: CobrancaPublica }) {
  const { partes, forma } = cobranca, [recado, setRecado] = useState(""), primeira = partes.find(({ situacao }) => situacao === "AGUARDANDO_PAGAMENTO")?.numero;
  async function copiar() {
    try { await navigator.clipboard.writeText(location.href); setRecado("Endereço copiado. Mande para quem vai pagar as outras partes."); } catch { setRecado("Copie o endereço que aparece no alto do navegador."); }
  }
  return <section className="partes" aria-label={forma === "PIX_PARCELADO" ? "Parcelas" : "Partes do pagamento"}>
    {forma === "PIX_DIVIDIDO" && primeira !== undefined && <><p>Cada pessoa abre esta página e paga a parte dela.</p><button type="button" className="secundario" onClick={() => void copiar()}>Copiar o endereço desta página</button><p role="status">{recado}</p></>}
    {partes.map((parte) => <details key={parte.numero} className={`parte parte-${parte.situacao.toLowerCase()}`} open={parte.numero === primeira}>
      <summary><strong>{nomeDaParte(cobranca, parte)}</strong><span>{reais(parte.valor_total_centavos)}</span><span>{SITUACAO_DA_PARTE[parte.situacao]}</span></summary>
      {parte.situacao === "AGUARDANDO_PAGAMENTO" ? <><p>Pague até <strong>{dataBrasileira(parte.vence_em)}</strong>.</p>{parte.pix_copia_e_cola ? <Pix codigo={parte.pix_copia_e_cola} /> : parte.url_pagamento && <Pagina url={parte.url_pagamento} provedor={cobranca.provedor} />}</> : <p>{parte.situacao === "PAGA" ? "Pagamento confirmado." : parte.situacao === "EM_PREPARACAO" ? "Se o código não aparecer em alguns minutos, procure a secretaria." : "Não pague este código."}</p>}</details>)}
  </section>;
}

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
  const { titulo, texto, tom } = SITUACOES[cobranca.situacao], pagar = cobranca.situacao === "AGUARDANDO_PAGAMENTO" || cobranca.situacao === "PAGA_EM_PARTE", dividida = cobranca.partes.length > 1, vezes = cobranca.partes[0]?.parcelas ?? 1;
  return <section className="cartao cobranca" aria-label="Pagamento da inscrição">
    <div className={`situacao situacao-${tom}`} role="status"><h2>{titulo}</h2><p>{texto}</p></div>
    {estado === "ANTIGO" && <p className="aviso aviso-atencao" role="alert">Sem conexão agora. A situação pode ter mudado desde a última consulta.</p>}
    {cobranca.demonstracao && <p className="aviso aviso-atencao">Demonstração: esta cobrança não tem valor. Não pague.</p>}
    <dl><div><dt>Código da inscrição</dt><dd className="codigo">{cobranca.codigo_formacao}</dd></div><div><dt>Prova</dt><dd>{cobranca.modalidade}</dd></div><div><dt>Total</dt><dd>{reais(cobranca.valor_total_centavos)}</dd></div>{vezes > 1 && <div><dt>No cartão</dt><dd>{vezes} parcelas</dd></div>}{pagar && !dividida && <div><dt>Pague até</dt><dd>{dataBrasileira(cobranca.vence_em)}</dd></div>}</dl>
    {dividida && <Partes cobranca={cobranca} />}
    {pagar && !dividida && cobranca.pix_copia_e_cola && <Pix codigo={cobranca.pix_copia_e_cola} />}
    {pagar && !dividida && cobranca.url_pagamento && <Pagina url={cobranca.url_pagamento} provedor={cobranca.provedor} />}
    {pagar && <p className="nota">Pode fechar esta página: a inscrição fica guardada neste aparelho e abre de novo pelo mesmo endereço.</p>}
    {!cobranca.demonstracao && <MarcaProvedor provedor={cobranca.provedor} />}
    {voltar}
  </section>;
}
