"use client";

import { useMemo, useState } from "react";
import { AVISO_HOMOLOGACAO, previaRachaSchema, resultadoRachaSchema } from "@gestao-campeira/contracts";
import type { ProvaPainel, VoltaPainel } from "@gestao-campeira/contracts";
import { centavosDe, identificar, reais } from "../../../lib/balcao-secretaria";
import { equipes, tituloVolta } from "../../../lib/painel";
import { usarTerminal } from "../../terminal";
import { usarConsulta } from "../../usar-consulta";
import { Assinatura } from "../assinatura";
import { Voltar } from "../voltar";

/** Acordo entre finalistas. O pote é sempre digitado por quem assina; o cadastro serve só de lembrete. */
export function Racha({ volta, prova, aoMudar, aoAssinado, aoVoltar }: { volta: VoltaPainel; prova: ProvaPainel; aoMudar: () => void; aoAssinado: (texto: string) => void; aoVoltar: () => void }) {
  const { dispositivo, ocupado, consultar, enviar } = usarTerminal();
  const [pote, setPote] = useState(""), [recusa, setRecusa] = useState(""), [aceito, setAceito] = useState<string | null>(null);
  const centavos = centavosDe(pote), valor = centavos && centavos > 0 ? centavos : null;
  const caminho = `/api/v1/canchas/${volta.cancha_id}/voltas/${volta.id}/acordo-racha`;
  const ler = useMemo(() => (sinal: AbortSignal) => consultar(valor ? `${caminho}?valor_pote_centavos=${valor}` : caminho, previaRachaSchema, sinal), [consultar, caminho, valor]);
  const { dados, falha, atualizar } = usarConsulta(`racha:${volta.id}:${valor}`, ler, { intervaloMs: 5000, atrasoMs: valor ? 300 : 0 });
  const chave = `${dados?.versao}:${valor}`, divisao = dados?.divisao;
  return <section aria-label="Acordo de racha" className="conferencia-volta"><Voltar aoVoltar={aoVoltar} titulo={`Acordo de racha: ${prova.nome}, ${tituloVolta(volta)}`} />
    <p className="aviso-comissao">{AVISO_HOMOLOGACAO}</p>
    <p>O acordo encerra a final agora, sem campeã. Todas as finalistas ficam em primeiro lugar e dividem o pote.</p>
    {falha && <p className="alerta" role="alert">{falha}</p>}
    <label className="campo-valor">Valor total a dividir<input value={pote} inputMode="decimal" autoComplete="off" placeholder="0,00" disabled={ocupado} onChange={(evento) => { setPote(evento.target.value); setRecusa(""); }} /></label>
    {pote.trim() && !valor && <p className="busca-aviso">Digite o valor em reais, como 1500 ou 1500,50.</p>}
    {dados?.referencia_cadastro_centavos && <p className="dica">No cadastro da prova, os prêmios destas colocações somam {reais(dados.referencia_cadastro_centavos)}.</p>}
    {dados && <><h3>{equipes(dados.finalistas.length)} no acordo</h3><table><thead><tr><th scope="col">Equipe</th><th scope="col">Recebe</th></tr></thead><tbody>{dados.finalistas.map(({ inscricao_id, codigo_formacao, integrantes }) => {
      const parcela = divisao?.find((item) => item.inscricao_id === inscricao_id);
      return <tr key={inscricao_id}><th scope="row"><span className="codigo-equipe">{codigo_formacao}</span> {integrantes.join(" e ")}</th><td className="numero">{parcela ? reais(parcela.valor_centavos) : "–"}</td></tr>;
    })}</tbody></table></>}
    {dados && divisao && valor && <Assinatura botao="Assinar o acordo" exemplo="Acordo entre as finalistas, feito na cancha" pronto={aceito === chave} falta="Confirme que todas as finalistas aceitaram." recusa={recusa}
      aoAssinar={({ pin, motivo }) => { setRecusa(""); enviar({ caminho, descricao: "assinatura do acordo", comPin: true, corpo: { ...identificar(dispositivo), pin, motivo, versao_previa: dados.versao, valor_pote_centavos: valor }, resposta: resultadoRachaSchema }, (resposta) => {
        aoMudar(); atualizar();
        if (resposta.tipo === "RECUSADO") setRecusa(resposta.mensagem);
        else aoAssinado(`${prova.nome}: acordo assinado. ${reais(resposta.dados.valor_pote_centavos)} divididos entre ${equipes(resposta.dados.premiacoes.length)}. Os recibos estão em Prêmios.`);
      }); }}><label className="marcar"><input type="checkbox" disabled={ocupado} checked={aceito === chave} onChange={(evento) => setAceito(evento.target.checked ? chave : null)} />Todas as finalistas aceitaram dividir {reais(valor)} desta forma</label></Assinatura>}
  </section>;
}
