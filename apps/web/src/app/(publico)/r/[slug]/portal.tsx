"use client";

import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { origem } from "../../../../lib/api";
import { abaDe, lerRodeio, periodo } from "../../../../lib/portal";
import type { Aba } from "../../../../lib/portal";
import { usarPublico } from "../../usar-publico";
import { Cobranca } from "./cobranca";
import { Inscricao } from "./inscricao";
import { Placar } from "./placar";

const ABAS: readonly { aba: Aba; nome: string }[] = [{ aba: "inscricao", nome: "Inscrição" }, { aba: "placar", nome: "Placar" }];
const DIA_MS = 86_400_000;

export function Portal({ slug }: { slug: string }) {
  const busca = useSearchParams();
  const [base, setBase] = useState<string | null>(null);
  const [semEndereco, setSemEndereco] = useState(false);
  useEffect(() => { try { setBase(origem(process.env.NEXT_PUBLIC_CLOUD_API_URL, true)); } catch { setSemEndereco(true); } }, []);
  // Preço, porteira e prazo do cartão mudam enquanto a página está aberta.
  const { retrato: rodeio, estado, atualizar } = usarPublico(`rodeio:${slug}`, (sinal) => lerRodeio(slug, base ?? "", sinal), { intervaloMs: 60_000, validadeMs: DIA_MS, ligado: base !== null });
  if (semEndereco) return <Recado titulo="Página fora do ar" texto="O endereço do serviço não está configurado." />;
  if (estado === "NAO_ENCONTRADA") return <Recado titulo="Rodeio não encontrado" texto="Confira o endereço ou peça o link certo para a organização." />;
  if (!rodeio || base === null) return <Recado titulo={estado === "ABRINDO" ? "Abrindo o rodeio…" : "Sem conexão com o serviço"} texto={estado === "ABRINDO" ? "" : "Confira a internet do aparelho. A página tenta de novo sozinha."} />;
  const inscricaoId = busca.get("inscricao"), aba = inscricaoId ? "inscricao" : abaDe(rodeio, busca.get("aba"));
  const irPara = (endereco: string) => { window.history.pushState(null, "", endereco); window.scrollTo({ top: 0 }); };
  return <div className="portal">
    <header className="portal-topo"><p>{rodeio.entidade}</p><h1>{rodeio.nome}</h1><p>{periodo(rodeio.data_inicio, rodeio.data_fim)} · {rodeio.local_parque}, {rodeio.cidade}/{rodeio.uf}</p></header>
    <nav className="portal-abas" aria-label="Partes da página">{ABAS.map((item) => <a key={item.aba} href={`?aba=${item.aba}`} aria-current={aba === item.aba ? "page" : undefined} onClick={(evento) => { evento.preventDefault(); irPara(`?aba=${item.aba}`); }}>{item.nome}</a>)}</nav>
    <main>
      {aba === "placar" ? <Placar slug={slug} base={base} rodeio={rodeio} />
        : inscricaoId ? <Cobranca key={inscricaoId} slug={slug} base={base} inscricaoId={inscricaoId} aoVoltar={() => irPara("?aba=inscricao")} />
          : <Inscricao slug={slug} base={base} rodeio={rodeio} aoRecusar={atualizar} aoInscrever={(id) => irPara(`?inscricao=${id}`)} />}
    </main>
    <footer className="portal-rodape"><p>Gestão Campeira. Dúvidas sobre a prova ou a inscrição, fale com a organização do rodeio.</p></footer>
  </div>;
}
function Recado({ titulo, texto }: { titulo: string; texto: string }) { return <div className="portal"><main className="portal-recado"><h1>{titulo}</h1><p role="status">{texto}</p></main></div>; }
