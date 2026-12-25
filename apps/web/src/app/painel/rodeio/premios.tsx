"use client";

import { useMemo } from "react";
import { z } from "zod";
import { premiacaoListadaSchema } from "@gestao-campeira/contracts";
import { reais } from "../../../lib/balcao-secretaria";
import { quando } from "../../../lib/painel";
import { nomeForca } from "../../../lib/telas-midia";
import { Comprovante } from "../../comprovante";
import { usarTerminal } from "../../terminal";
import { usarConsulta } from "../../usar-consulta";

const listaSchema = z.object({ premiacoes: z.array(premiacaoListadaSchema) });
/** O que a comissão assinou e o que já foi pago. O pagamento é feito na secretaria, com caixa aberto. */
export function Premios() {
  const { rodeio, consultar } = usarTerminal();
  const ler = useMemo(() => (sinal: AbortSignal) => consultar(`/api/v1/rodeios/${rodeio}/premiacoes`, listaSchema, sinal), [consultar, rodeio]);
  const { dados, falha } = usarConsulta("premiacoes", ler, { intervaloMs: 8000 });
  if (!dados) return falha ? <p className="alerta" role="alert">{falha}</p> : <p role="status">Carregando os prêmios…</p>;
  const { premiacoes } = dados, aPagar = premiacoes.filter(({ pago_em, valor_centavos }) => !pago_em && valor_centavos > 0);
  return <section aria-label="Prêmios">{falha && <p className="alerta" role="alert">{falha}</p>}<h2>Prêmios assinados</h2>
    {premiacoes.length === 0 ? <p>Nenhuma premiação assinada ainda.</p> : <><p>{aPagar.length ? `Falta pagar ${reais(aPagar.reduce((soma, { valor_centavos }) => soma + valor_centavos, 0))} em ${aPagar.length === 1 ? "1 prêmio" : `${aPagar.length} prêmios`}.` : "Todos os prêmios em dinheiro foram pagos."} Quem paga é a secretaria ou a tesouraria, com o caixa aberto.</p>
      <ul>{premiacoes.map((premio) => <li key={premio.id} className="ficha"><div className="ficha-texto"><h3><span>{premio.codigo_formacao}</span> {premio.integrantes.join(" e ")}</h3>
          <p>{premio.colocacao}º lugar{premio.acordo_racha && " por acordo de racha"} em {[premio.modalidade_nome, nomeForca(premio.forca)].filter(Boolean).join(", ")}: <strong>{premio.valor_centavos ? reais(premio.valor_centavos) : "sem valor em dinheiro"}</strong></p>
          <p className="dica">Recibo {premio.recibo_codigo}. Assinado por {premio.homologada_por} em {quando(premio.homologada_em)}.</p></div>
        <span className={premio.pago_em ? "etiqueta etiqueta-ok" : "etiqueta"}>{premio.pago_em ? `Pago em ${quando(premio.pago_em)}` : premio.valor_centavos ? "A pagar" : "Nada a pagar"}</span>
        <Comprovante tipo="PREMIACAO" registroId={premio.id} nome={`recibo ${premio.recibo_codigo}`} /></li>)}</ul></>}
  </section>;
}
