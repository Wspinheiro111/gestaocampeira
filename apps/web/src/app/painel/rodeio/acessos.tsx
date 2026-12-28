"use client";

import { useMemo, useState } from "react";
import { acessoParqueEventoSchema, acessosParqueSchema } from "@gestao-campeira/contracts";
import type { AcessosParque } from "@gestao-campeira/contracts";
import { identificar } from "../../../lib/balcao-secretaria";
import { quando } from "../../../lib/painel";
import { usarTerminal } from "../../terminal";
import { usarConsulta } from "../../usar-consulta";
import { Assinatura } from "../assinatura";

type Jurado = AcessosParque["jurados"][number];

function Decisao({ jurado, aoTerminar, aoVoltar }: { jurado: Jurado; aoTerminar: (texto: string) => void; aoVoltar: () => void }) {
  const { rodeio, dispositivo, enviar } = usarTerminal(), [recusa, setRecusa] = useState("");
  const acao = jurado.ativo ? "RETIRAR" : "DEVOLVER";
  return <Assinatura focar botao={acao === "RETIRAR" ? "Tirar o acesso agora" : "Devolver o acesso"} exemplo={acao === "RETIRAR" ? "Deixou a cancha e não volta hoje" : "Voltou a trabalhar na cancha"} recusa={recusa} aoVoltar={aoVoltar}
    aoAssinar={({ pin, motivo }) => { setRecusa(""); enviar({ caminho: `/api/v1/rodeios/${rodeio}/acessos/${jurado.id}`, descricao: acao === "RETIRAR" ? "retirada do acesso" : "devolução do acesso", comPin: true, corpo: { ...identificar(dispositivo), acao, motivo, pin }, resposta: acessoParqueEventoSchema }, (resposta) => {
      if (resposta.tipo === "RECUSADO") setRecusa(resposta.mensagem);
      else aoTerminar(acao === "RETIRAR" ? `${jurado.nome} está sem acesso, em qualquer aparelho deste parque.` : `${jurado.nome} já pode entrar de novo, com o mesmo PIN.`);
    }); }}>
    {acao === "RETIRAR" ? <><p>{jurado.nome} sai do sistema agora, em qualquer aparelho deste parque, e fica de fora até alguém devolver o acesso.</p>
      <p>As armadas que este computador já recebeu continuam valendo. Para corrigir uma delas, a comissão revisa na tela de conferência.</p>
      <p>As que ficaram guardadas no tablet sem enviar só chegam se o acesso for devolvido.</p>
      <p>A cancha não para: outra pessoa com PIN de jurado entra e segue. Se o tablet ficou com armadas guardadas, ela usa outro aparelho.</p></>
      : <p>{jurado.nome} volta a entrar com o mesmo PIN. O que ficou guardado no tablet pode ser enviado depois da entrada.</p>}</Assinatura>;
}

/** Tirar um jurado do sistema no meio do rodeio, na hora e sem internet. Os demais acessos o patrão muda pela internet, no cadastro da equipe. */
export function Acessos({ emAndamento, aoAvisar }: { emAndamento: boolean; aoAvisar: (texto: string) => void }) {
  const { rodeio, ocupado, conectado, consultar } = usarTerminal(), [aberto, setAberto] = useState("");
  const ler = useMemo(() => (sinal: AbortSignal) => consultar(`/api/v1/rodeios/${rodeio}/acessos`, acessosParqueSchema, sinal), [consultar, rodeio]);
  const { dados, falha, atualizar } = usarConsulta("acessos", ler, { intervaloMs: 8000 });
  const terminar = (texto: string) => { setAberto(""); atualizar(); aoAvisar(texto); };
  return <section aria-label="Jurados"><h2>Jurados</h2>
    <p>Aqui se tira do sistema, na hora, um jurado que não deve mais lançar. O acesso das outras funções quem muda é o patrão, pela internet, no cadastro da equipe.</p>
    {!emAndamento && <p className="aviso-comissao">O acesso só muda por aqui com o rodeio em andamento.</p>}
    {falha && <p className="alerta" role="alert">{falha}</p>}
    {!dados ? !falha && <p role="status">Carregando os jurados…</p> : dados.jurados.length === 0 ? <p>Nenhum jurado na equipe.</p> : <ul>{dados.jurados.map((jurado) => {
      const { id, nome, ativo, tem_pin, corte } = jurado, muda = emAndamento && (ativo === 1 || corte !== null);
      return <li key={id} className="ficha ficha-alta"><div className="ficha-texto"><h3>{nome}</h3>
          <p><span className={ativo ? "etiqueta etiqueta-ok" : "etiqueta"}>{ativo ? "Com acesso" : "Sem acesso"}</span>{!tem_pin && <> <span className="etiqueta">Sem PIN</span></>}</p>
          {ativo === 0 && <p className="dica">{corte ? <>Tirado por {corte.responsavel} em {quando(corte.em)}: “{corte.motivo}”</> : "Tirado pelo patrão, no cadastro da equipe. Só o patrão devolve, pela internet."}</p>}</div>
        {muda && aberto === "" && <div className="botoes"><button type="button" disabled={ocupado || !conectado} aria-label={`${ativo ? "Tirar" : "Devolver"} o acesso de ${nome}`} onClick={() => setAberto(id)}>{ativo ? "Tirar o acesso…" : "Devolver o acesso…"}</button></div>}
        {muda && aberto === id && <Decisao key={ativo} jurado={jurado} aoTerminar={terminar} aoVoltar={() => setAberto("")} />}</li>; })}</ul>}
  </section>;
}
