"use client";

import { useState } from "react";
import { v7 } from "uuid";
import { computadoresSchema, gerarCodigoSchema } from "@gestao-campeira/contracts";
import type { CodigoInstalacao, Computadores } from "@gestao-campeira/contracts";
import { conferir } from "../../../lib/cadastro";
import { quando } from "../../../lib/painel";
import { usarTerminal } from "../../terminal";
import { Formulario, Texto, usarFormulario } from "../cadastro/formulario";
import { Copiavel } from "../copiavel";

const BASE = "/api/v1/entidade/computadores", nomeSchema = gerarCodigoSchema.pick({ nome: true });
const vazio = () => ({ nome: "" }), lerNome = (valores: { nome: string }) => conferir(nomeSchema, valores);

/** `device_id` só vem quando a direção já registrou uma troca: o computador instalado com este código assume aquele lugar. */
export function NovoCodigo({ device_id, sugestao, aoGerar }: { device_id?: string; sugestao: string; aoGerar: (lista: Computadores) => void }) {
  const { estado, valores, mudar, adotar, salvar } = usarFormulario({ gravado: null, montar: vazio, ler: lerNome });
  return <Formulario rotulo="Gerar código de instalação" estado={estado} botao="Gerar o código"
    aoSalvar={() => salvar((dados) => ({ caminho: `${BASE}/codigo`, descricao: "geração do código", corpo: { ...dados, ...(device_id ? { device_id } : {}) }, resposta: computadoresSchema }), (lista) => { adotar(null); aoGerar(lista); })}>
    <div className="grade"><Texto rotulo="Nome do computador" caminho="nome" maxLength={60} placeholder={sugestao} valor={valores.nome} aoMudar={(nome) => mudar({ nome })} dica="Como a equipe vai chamar este computador no dia." /></div></Formulario>;
}

/** O código aberto e o que fazer com ele no computador do parque. */
export function CodigoAberto({ codigo: { id, nome, codigo, comando, expira_em }, aoMudar, aoAvisar }: { codigo: CodigoInstalacao; aoMudar: (lista: Computadores) => void; aoAvisar: (texto: string) => void }) {
  const { enviar, ocupado, conectado } = usarTerminal(), [recusa, setRecusa] = useState("");
  function cancelar() {
    setRecusa("");
    enviar({ caminho: `${BASE}/cancelar-codigo`, descricao: "retirada do código", corpo: { client_mutation_id: v7(), codigo_id: id }, resposta: computadoresSchema }, (resposta) => {
      if (resposta.tipo === "RECUSADO") { setRecusa(resposta.mensagem); return; }
      aoMudar(resposta.dados); aoAvisar(`Código cancelado: ${nome}.`);
    });
  }
  return <section className="bloco" aria-label={`Instalar ${nome}`}><h3>Instalar: {nome}</h3><p>Vale para um computador só, até {quando(expira_em)}. Código <strong className="endereco">{codigo}</strong>.</p>
    <ol className="passos"><li className="ficha"><div className="ficha-texto"><h4>Prepare o computador</h4><p>Notebook ou computador com Ubuntu 24.04, ligado na tomada, na rede que os tablets vão usar e com internet. Se a impressora de tíquetes for usada, deixe ligada também.</p></div></li>
      <li className="ficha"><div className="ficha-texto"><h4>Cole este comando no Terminal</h4><p>No computador do parque, abra o Terminal (Ctrl, Alt e T juntos), cole e aperte Enter. Ele pede a senha daquele computador. Se depois dela não aparecer nada, confira a internet e cole de novo.</p><Copiavel rotulo={`comando para instalar ${nome}`} valor={comando} aoAvisar={aoAvisar} /></div></li>
      <li className="ficha"><div className="ficha-texto"><h4>Espere a conferência</h4><p>O comando baixa o programa, instala e confere rede, certificado e impressora. Quando terminar, o computador aparece nesta página com o resultado.</p></div></li></ol>
    {recusa && <p className="alerta" role="alert">{recusa}</p>}
    <div className="botoes"><button type="button" className="link" disabled={ocupado || !conectado} onClick={cancelar}>Cancelar este código</button></div></section>;
}
