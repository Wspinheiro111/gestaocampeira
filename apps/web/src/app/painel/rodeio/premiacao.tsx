"use client";

import { useMemo, useState } from "react";
import { AVISO_HOMOLOGACAO, previaPremiacaoSchema, resultadoPremiacaoSchema } from "@gestao-campeira/contracts";
import type { PreviaPremiacao, ProvaPainel, VoltaPainel } from "@gestao-campeira/contracts";
import { identificar, reais } from "../../../lib/balcao-secretaria";
import { equipes, lerPremiacao, tituloVolta } from "../../../lib/painel";
import type { CampoPremio } from "../../../lib/painel";
import { nomeForca } from "../../../lib/telas-midia";
import { usarTerminal } from "../../terminal";
import { usarConsulta } from "../../usar-consulta";
import { Assinatura } from "../assinatura";
import { Voltar } from "../voltar";

const VAZIO: CampoPremio = { colocacao: "", valor: "" };
const emCampo = (centavos: number) => (centavos / 100).toFixed(2).replace(".", ",");

function Lembrete({ referencia }: { referencia: PreviaPremiacao["referencia"] }) {
  if (!referencia) return <p className="dica">O cadastro desta prova não tem prêmio definido. Digite os valores combinados.</p>;
  const { colocacoes, tipo, pote_centavos: pote, arrecadado_liquido_centavos: arrecadado, quantidade_forcas: forcas } = referencia;
  return <div className="lembrete"><p><strong>No cadastro da prova:</strong> {tipo === "VALOR_FIXO" ? "prêmio em valor fixo" : "prêmio sobre o que foi arrecadado"}{arrecadado !== null && `, ${reais(arrecadado)} líquidos até agora`}{pote !== null && `, pote de ${reais(pote)}`}.</p>
    {colocacoes.length > 0 && <p>{colocacoes.map(({ colocacao, valor_centavos }) => `${colocacao}º ${reais(valor_centavos)}`).join(" · ")}</p>}
    {forcas > 1 && <p>A prova tem {forcas} forças e o cadastro não diz como dividir o pote entre elas. Quem decide é a comissão.</p>}</div>;
}

export function Premiacao({ volta, prova, aoMudar, aoAssinado, aoVoltar }: { volta: VoltaPainel; prova: ProvaPainel; aoMudar: () => void; aoAssinado: (texto: string) => void; aoVoltar: () => void }) {
  const { dispositivo, ocupado, consultar, enviar } = usarTerminal();
  const [campos, setCampos] = useState<Readonly<Record<string, CampoPremio | undefined>>>({}), [recusa, setRecusa] = useState("");
  const caminho = `/api/v1/canchas/${volta.cancha_id}/voltas/${volta.id}/premiacao`;
  const ler = useMemo(() => (sinal: AbortSignal) => consultar(caminho, previaPremiacaoSchema, sinal), [consultar, caminho]);
  const { dados, falha, atualizar } = usarConsulta(`premiacao:${volta.id}`, ler, { intervaloMs: 10_000 });
  const titulo = `Premiação: ${prova.nome}, ${tituloVolta(volta)}`;
  if (!dados) return <section aria-label="Premiação"><Voltar aoVoltar={aoVoltar} titulo={titulo} />{falha ? <p className="alerta" role="alert">{falha}</p> : <p role="status">Carregando as equipes…</p>}</section>;
  const { colocacoes, erros } = lerPremiacao(dados, campos), total = colocacoes.reduce((soma, { valor_centavos }) => soma + valor_centavos, 0);
  const comecou = Object.values(campos).some((campo) => campo && (campo.colocacao || campo.valor.trim())), faltam = dados.equipes.some(({ premiacao }) => !premiacao);
  function mudar(id: string, campo: Partial<CampoPremio>) {
    setRecusa("");
    setCampos((atual) => {
      const novo = { ...(atual[id] ?? VAZIO), ...campo };
      // O valor do cadastro entra como sugestão ao escolher a colocação, e só onde nada foi digitado.
      const sugerido = campo.colocacao && !novo.valor.trim() ? dados?.referencia?.colocacoes.find(({ colocacao }) => colocacao === Number(campo.colocacao)) : undefined;
      return { ...atual, [id]: sugerido ? { ...novo, valor: emCampo(sugerido.valor_centavos) } : novo };
    });
  }
  return <section aria-label="Premiação" className="conferencia-volta"><Voltar aoVoltar={aoVoltar} titulo={titulo} />
    <p className="aviso-comissao">{AVISO_HOMOLOGACAO}</p>{falha && <p className="alerta" role="alert">{falha}</p>}
    <Lembrete referencia={dados.referencia} />
    <p>Preencha só as equipes que recebem prêmio. Para troféu sem dinheiro, digite 0. {dados.campeao_inscricao_id ? "O primeiro lugar é sempre da campeã homologada." : "O primeiro lugar já foi dividido no acordo de racha."}</p>
    <table className="premiacao"><thead><tr><th scope="col">Equipe</th><th scope="col">Colocação</th><th scope="col">Prêmio em reais</th></tr></thead><tbody>{dados.equipes.map(({ inscricao_id: id, codigo_formacao, integrantes, premiacao }) => {
      const campo = campos[id] ?? VAZIO;
      return <tr key={id}><th scope="row"><span className="codigo-equipe">{codigo_formacao}</span> {integrantes.join(" e ")}{id === dados.campeao_inscricao_id && <span className="etiqueta etiqueta-ok">Campeã</span>}</th>
        {premiacao ? <><td>{premiacao.colocacao}º lugar{premiacao.acordo_racha && " (racha)"}</td><td>{premiacao.valor_centavos ? reais(premiacao.valor_centavos) : "Sem valor em dinheiro"}, já assinado</td></> : <>
          <td><select aria-label={`Colocação de ${codigo_formacao}`} value={campo.colocacao} disabled={ocupado} onChange={(evento) => mudar(id, { colocacao: evento.target.value })}><option value="">Sem prêmio</option>{dados.equipes.map((_, indice) => <option key={indice} value={indice + 1}>{indice + 1}º lugar</option>)}</select></td>
          <td><input aria-label={`Prêmio de ${codigo_formacao} em reais`} value={campo.valor} inputMode="decimal" autoComplete="off" placeholder="0,00" disabled={ocupado} onChange={(evento) => mudar(id, { valor: evento.target.value })} /></td></>}</tr>;
    })}</tbody></table>
    {faltam && <Assinatura botao="Assinar a premiação" exemplo="Premiação conferida com a tesouraria" pronto={comecou && !erros.length} recusa={recusa} falta="Preencha a colocação e o valor das equipes premiadas."
      aoAssinar={({ pin, motivo }) => { setRecusa(""); enviar({ caminho, descricao: "assinatura da premiação", comPin: true, corpo: { ...identificar(dispositivo), pin, motivo, colocacoes }, resposta: resultadoPremiacaoSchema }, (resposta) => {
        aoMudar(); atualizar();
        if (resposta.tipo === "RECUSADO") { setRecusa(resposta.mensagem); return; }
        const forca = nomeForca(resposta.dados.forca);
        aoAssinado(`${prova.nome}${forca ? `, ${forca}` : ""}: premiação assinada para ${equipes(resposta.dados.premiacoes.length)}. Os recibos estão em Prêmios.`);
      }); }}>
      {comecou && erros.length > 0 && <ul className="faltas">{erros.map((erro) => <li key={erro}>{erro}</li>)}</ul>}
      {comecou && !erros.length && <div className="efeito"><p><strong>{equipes(colocacoes.length)}, total de {reais(total)}.</strong> Depois de assinada, a premiação não pode ser alterada.</p></div>}
    </Assinatura>}
  </section>;
}
