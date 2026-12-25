import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import "../terminal.css";
import "./painel.css";

export const metadata: Metadata = { title: "Painel | Gestão Campeira", description: "Entrada da patronagem, da comissão campeira e da tesouraria", robots: { index: false, follow: false } };

/** Duas portas: antes do rodeio quem guarda o cadastro é a nuvem; com o rodeio correndo, é o Hub do parque. */
export default async function PaginaPainel({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { rodeio } = await searchParams, informado = uuidV7Schema.safeParse(rodeio), destino = informado.success ? `?rodeio=${informado.data}` : "";
  // Endereço com rodeio que não é um rodeio: tira o que está errado em vez de repassar.
  if (rodeio !== undefined && !informado.success) redirect("/painel");
  return <><header className="topo terminal-topo"><div className="marca"><strong>Gestão Campeira</strong><span>Painel da patronagem</span></div></header>
    <main className="terminal painel"><h1>O que você vai fazer?</h1><p className="desenvolvimento">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa.</p>
      <ul className="entradas">
        <li><a href={`/painel/cadastro${destino}`}><strong>Preparar o rodeio</strong>Dados, canchas, provas, patrocinadores, equipe, cartaz e abertura das inscrições. Depois do rodeio, o fechamento financeiro. Entrada com e-mail e senha.</a></li>
        <li><a href={`/painel/pre-voo${destino}`}><strong>Pré-voo no parque</strong>Conferência do Hub, da impressora e dos tablets antes de começar. Sem ela aprovada, o rodeio não começa. Entrada com e-mail e senha.</a></li>
        <li><a href={`/painel/rodeio${destino}`}><strong>Conduzir o rodeio</strong>Sorteio, porteira, conferência das voltas, final, premiação e encerramento. Entrada com PIN, na rede do parque.</a></li>
        <li><a href="/painel/computadores"><strong>Computadores do parque</strong>Instalar o computador que comanda o rodeio, ver a última conferência e pegar o certificado para os aparelhos. Entrada com e-mail e senha.</a></li>
        <li><a href="/painel/ctg"><strong>Meu CTG</strong>O que vale para todos os rodeios, como trazer os laçadores do GestãoCTG para o balcão. Só o patrão, com e-mail e senha.</a></li>
      </ul></main></>;
}
