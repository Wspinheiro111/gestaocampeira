"use client";

import { useMemo, useState } from "react";
import { z } from "zod";
import { premiacaoListadaSchema, resultadoPagamentoPremioSchema } from "@gestao-campeira/contracts";
import type { Balcao, PremiacaoListada } from "@gestao-campeira/contracts";
import { identificar, reais } from "../../lib/balcao-secretaria";
import { quando } from "../../lib/painel";
import { nomeForca } from "../../lib/telas-midia";
import { Comprovante } from "../comprovante";
import { usarTerminal } from "../terminal";
import type { Consulta } from "../usar-consulta";

export const premiacoesSchema = z.object({ premiacoes: z.array(premiacaoListadaSchema) });
export type Premiacoes = z.infer<typeof premiacoesSchema>;
export const premioAPagar = ({ pago_em, valor_centavos }: PremiacaoListada) => !pago_em && valor_centavos > 0;
const FORMAS = [["DINHEIRO", "Dinheiro da gaveta"], ["PIX", "Pix já enviado"]] as const;

function Premio({ premio, balcao, aoMudar, aoIrAoCaixa }: { premio: PremiacaoListada; balcao: Balcao; aoMudar: () => void; aoIrAoCaixa: () => void }) {
  const { rodeio, dispositivo, ocupado, conectado, enviar } = usarTerminal();
  const [aberto, setAberto] = useState(false), [metodo, setMetodo] = useState<(typeof FORMAS)[number][0] | null>(null), [recusa, setRecusa] = useState(""), [pagoAgora, setPagoAgora] = useState(false);
  const { turno } = balcao, nomes = premio.integrantes.join(" e "), valor = reais(premio.valor_centavos);
  function pagar() {
    if (!turno || !metodo) return;
    setRecusa("");
    enviar({ caminho: `/api/v1/rodeios/${rodeio}/premiacoes/${premio.id}/pagar`, descricao: "saída do prêmio", corpo: { ...identificar(dispositivo), sessao_caixa_id: turno.sessao_id, metodo }, resposta: resultadoPagamentoPremioSchema }, (resposta) => {
      aoMudar();
      if (resposta.tipo === "RECUSADO") { setRecusa(resposta.mensagem); return; }
      setPagoAgora(true); setAberto(false);
    });
  }
  const pago = premio.pago_em !== null || pagoAgora;
  return <li className={pago ? "ficha decidida" : "ficha ficha-alta"}><div className="ficha-texto"><h3><span>{premio.codigo_formacao}</span> {nomes}</h3>
      <p>{premio.colocacao}º lugar{premio.acordo_racha && " por acordo de racha"} em {[premio.modalidade_nome, nomeForca(premio.forca)].filter(Boolean).join(", ")}: <strong>{valor}</strong></p>
      <p className="dica">Recibo {premio.recibo_codigo}. Assinado por {premio.homologada_por}{premio.pago_em && `. Pago em ${quando(premio.pago_em)}`}.</p>
      {aberto && !pago && <form className="devolver" onSubmit={(evento) => { evento.preventDefault(); pagar(); }}><fieldset className="metodos" disabled={ocupado}><legend>Como o prêmio está sendo pago?</legend>{FORMAS.map(([id, nome], indice) => <label key={id} className={metodo === id ? "metodo metodo-ativo" : "metodo"}><input type="radio" name={`metodo-${premio.id}`} autoFocus={indice === 0} checked={metodo === id} onChange={() => setMetodo(id)} />{nome}</label>)}</fieldset>
        <p className="dica">{metodo === "PIX" ? "Confirme só depois de o banco mostrar o Pix como enviado." : "O valor sai do seu caixa. Peça a assinatura no recibo."} O pagamento não pode ser desfeito aqui.</p>
        {recusa && <p className="alerta" role="alert">{recusa}</p>}
        <div className="botoes"><button className="principal" disabled={ocupado || !conectado || !metodo}>Registrar pagamento de {valor}</button><button type="button" className="link" disabled={ocupado} onClick={() => setAberto(false)}>Voltar</button></div></form>}</div>
    {!pago && !aberto && (turno ? <button type="button" className="principal" disabled={ocupado || !conectado} aria-label={`Pagar o prêmio de ${premio.codigo_formacao}`} onClick={() => { setRecusa(""); setMetodo(null); setAberto(true); }}>Pagar {valor}…</button> : <button type="button" onClick={aoIrAoCaixa}>Abrir o caixa para pagar</button>)}
    {pago && <strong>Pago</strong>}<Comprovante tipo="PREMIACAO" registroId={premio.id} nome={`recibo ${premio.recibo_codigo}`} /></li>;
}

/** Entrega do prêmio que a comissão já assinou. O valor vem da premiação e não pode ser mudado no balcão. */
export function Premios({ premiacoes: { dados, falha, atualizar }, balcao, aoMudar, aoIrAoCaixa }: { premiacoes: Consulta<Premiacoes>; balcao: Balcao; aoMudar: () => void; aoIrAoCaixa: () => void }) {
  if (!dados) return falha ? <p className="alerta" role="alert">{falha}</p> : <p role="status">Carregando os prêmios…</p>;
  // A ordem não muda quando um prêmio é pago: a ficha que a pessoa acabou de usar fica onde estava.
  const emDinheiro = dados.premiacoes.filter(({ valor_centavos }) => valor_centavos > 0), faltam = emDinheiro.filter(premioAPagar);
  return <section aria-label="Prêmios">{falha && <p className="alerta" role="alert">{falha}</p>}<h2>Prêmios em dinheiro</h2>
    <p>{emDinheiro.length === 0 ? "Nenhum prêmio em dinheiro assinado pela comissão ainda." : faltam.length ? `Falta pagar ${reais(faltam.reduce((soma, { valor_centavos }) => soma + valor_centavos, 0))} em ${faltam.length === 1 ? "1 prêmio" : `${faltam.length} prêmios`}.` : "Todos os prêmios em dinheiro foram pagos."}</p>
    <ul>{emDinheiro.map((premio) => <Premio key={premio.id} premio={premio} balcao={balcao} aoMudar={() => { atualizar(); aoMudar(); }} aoIrAoCaixa={aoIrAoCaixa} />)}</ul></section>;
}
