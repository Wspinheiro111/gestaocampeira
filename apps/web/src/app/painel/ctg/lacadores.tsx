"use client";

import { useState } from "react";
import { v7 } from "uuid";
import { gestaoctgSalvoSchema } from "@gestao-campeira/contracts";
import type { GestaoCtg, LigacaoCtg } from "@gestao-campeira/contracts";
import { quando } from "../../../lib/painel";
import { usarTerminal } from "../../terminal";
import { Formulario, usarFormulario } from "../cadastro/formulario";

const semCampos = () => ({}), nadaALer = () => ({ dados: {}, erros: {} }), sempre = () => true;
const REPETIR = "Já autorizei, buscar de novo";
const numero = (quantidade: number) => quantidade.toLocaleString("pt-BR"), contar = (quantidade: number) => `${numero(quantidade)} ${quantidade === 1 ? "laçador" : "laçadores"}`;

function Parar({ aoVoltar, aoParar }: { aoVoltar: () => void; aoParar: () => void }) {
  const { estado, salvar } = usarFormulario({ gravado: null, montar: semCampos, ler: nadaALer, exigeMotivo: sempre });
  return <Formulario rotulo="Parar de trazer os laçadores" estado={estado} botao="Parar e apagar daqui" aoVoltar={aoVoltar} motivoTexto="Motivo" motivoExemplo="A patronagem decidiu digitar no balcão"
    aoSalvar={() => salvar(() => ({ caminho: "/api/v1/entidade/lacadores/parar", descricao: "retirada dos laçadores", corpo: {}, resposta: gestaoctgSalvoSchema }), aoParar)}>
    <p>A lista sai deste sistema e o balcão para de encontrar quem ainda não laçou aqui. Quem já foi inscrito em um rodeio continua, porque aquele registro é do rodeio. Nada muda no GestãoCTG.</p>
    <p>Do computador do parque que já carregou um rodeio, a lista sai assim que ele falar com a internet, ou no encerramento, se ficar sem ela.</p></Formulario>;
}

function Situacao({ buscando, atualizado_em, total, sem_cpf, sem_maioridade, sem_autorizacao_desde, falha }: NonNullable<LigacaoCtg["lacadores"]>) {
  if (sem_autorizacao_desde) return <div role="status"><p className="alerta">Falta a autorização do patrão no GestãoCTG.</p>
    <p>Entre no GestãoCTG como patrão, abra <strong>Configurações</strong>, depois <strong>Segurança</strong>, e aperte <strong>Autorizar o Gestão Campeira</strong>. Depois volte aqui e aperte <strong>{REPETIR}</strong>.</p>
    <p>Até lá, nenhum laçador do GestãoCTG fica guardado neste sistema.</p>
    {buscando ? <p>Perguntando ao GestãoCTG…</p> : falha && <p className="alerta">{falha}</p>}</div>;
  return <div role="status">
    {atualizado_em && <p><strong>{contar(total)}</strong> no balcão da secretaria, atualizados em {quando(atualizado_em)}.</p>}
    {buscando ? <p>Buscando no GestãoCTG…</p> : falha && <p className="alerta">{falha}{atualizado_em ? " Continua valendo a lista anterior." : ""}</p>}
    {sem_cpf > 0 && <p>{sem_cpf === 1 ? "Uma pessoa ficou de fora" : `${numero(sem_cpf)} pessoas ficaram de fora`} por não ter CPF válido no GestãoCTG. Complete o cadastro lá e {sem_cpf === 1 ? "ela vem" : "elas vêm"} na próxima atualização.</p>}
    {sem_maioridade > 0 && <p><strong>{contar(sem_maioridade)} para preencher à mão</strong> no balcão. O GestãoCTG só envia quem tem 18 anos confirmados: fica de fora o menor, o juvenil, quem está sem data de nascimento e quem tem uma data no cadastro de laçador e outra no de sócio. Corrigindo a data lá, quem é maior vem na próxima atualização.</p>}</div>;
}

/** Os laçadores são dados pessoais do quadro social: quem decide se eles vêm para cá é o patrão. */
export function Lacadores({ gestaoctg: { disponivel, ligacao }, aoMudar, aoAvisar }: { gestaoctg: GestaoCtg; aoMudar: () => void; aoAvisar: (texto: string) => void }) {
  const { enviar, ocupado, conectado } = usarTerminal(), [parando, setParando] = useState(false), [recusa, setRecusa] = useState("");
  const lacadores = ligacao?.lacadores ?? null;
  function trazer() {
    setRecusa("");
    enviar({ caminho: "/api/v1/entidade/lacadores/trazer", descricao: "pedido dos laçadores", corpo: { client_mutation_id: v7() }, resposta: gestaoctgSalvoSchema }, (resposta) => { if (resposta.tipo === "CONFIRMADO") aoMudar(); else setRecusa(resposta.mensagem); });
  }
  return <section className="bloco" aria-label="Laçadores do GestãoCTG"><h3>Laçadores do GestãoCTG</h3>
    {!ligacao ? <p>{disponivel ? "Se o CTG já usa o GestãoCTG, os laçadores de lá podem aparecer no balcão da secretaria, sem digitar tudo de novo. Peça à administração do sistema para ligar os dois." : "A ligação com o GestãoCTG ainda não está ativada neste sistema."}</p>
      : <><p>Este CTG está ligado a <strong>{ligacao.ctg}</strong>.</p>
        {lacadores ? <Situacao {...lacadores} /> : <><p>Você pode trazer os laçadores de lá. Na hora da inscrição, a secretaria acha a pessoa pelo nome ou CPF e os dados já vêm preenchidos.</p>
          <ul className="marcadores"><li>Antes, o patrão autoriza no GestãoCTG: <strong>Configurações</strong>, <strong>Segurança</strong>, <strong>Autorizar o Gestão Campeira</strong>.</li><li>Vêm só nome, CPF, data de nascimento e se é homem ou mulher. Só vem quem tem 18 anos confirmados pela data de nascimento. Os outros a secretaria preenche à mão no balcão.</li><li>Só a equipe do balcão deste CTG enxerga, durante o rodeio. Nada aparece na internet.</li><li>A lista se atualiza uma vez por dia. Você pode parar quando quiser, e ela é apagada daqui.</li></ul></>}
        {recusa && <p className="alerta" role="alert">{recusa}</p>}
        {parando && lacadores ? <Parar aoVoltar={() => setParando(false)} aoParar={() => { setParando(false); aoMudar(); aoAvisar("Laçadores do GestãoCTG apagados deste sistema."); }} />
          : <div className="botoes">{disponivel && <button type="button" className={lacadores && !lacadores.sem_autorizacao_desde ? undefined : "principal"} disabled={ocupado || !conectado || lacadores?.buscando === true} onClick={trazer}>{!lacadores ? "Trazer os laçadores" : lacadores.sem_autorizacao_desde ? REPETIR : "Atualizar agora"}</button>}
            {lacadores && <button type="button" className="link" disabled={ocupado} onClick={() => setParando(true)}>Parar de trazer…</button>}</div>}</>}</section>;
}
