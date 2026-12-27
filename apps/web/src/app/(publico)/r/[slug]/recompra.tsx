"use client";

import { useRef, useState } from "react";
import { cpfSchema, recompraPublicaRespostaSchema } from "@gestao-campeira/contracts";
import type { RodeioPublico } from "@gestao-campeira/contracts";
import type { z } from "zod";
import { reais } from "../../../../lib/balcao-secretaria";
import { caminhoPublico, codigoDaInscricao, enviarAoPortal, insistir, momento, pedidoPortal } from "../../../../lib/portal";
import type { PedidoPortal } from "../../../../lib/portal";
import { CampoCpf, CodigoGigante } from "./campos";

type Codigo = z.infer<typeof recompraPublicaRespostaSchema>;

/** Recompra de quem caiu na volta. Aqui sai só o código: a vaga existe depois que a secretaria recebe. */
export function Recompra({ slug, base, rodeio }: { slug: string; base: string; rodeio: RodeioPublico }) {
  const [codigo, setCodigo] = useState(""), [cpf, setCpf] = useState(""), [aceitou, setAceitou] = useState(false);
  const [recado, setRecado] = useState(""), [enviando, setEnviando] = useState(false), [pronto, setPronto] = useState<Codigo | null>(null);
  const pedido = useRef<PedidoPortal<Codigo> | null>(null);
  const mudar = (aplicar: () => void) => { pedido.current = null; setRecado(""); aplicar(); };
  async function pedir() {
    const codigo_formacao = codigoDaInscricao(codigo);
    if (!codigo_formacao) { setRecado("Confira o código da inscrição, como SEC-0012 ou ON-0012."); return; }
    if (!cpfSchema.safeParse(cpf).success) { setRecado("Informe o CPF de um laçador da equipe."); return; }
    if (!aceitou) { setRecado("Leia e aceite o termo de inscrição."); return; }
    const atual = pedido.current ??= pedidoPortal(caminhoPublico(slug, "/recompra"), { codigo_formacao, cpf, termo_aceite_versao: rodeio.termo.versao }, recompraPublicaRespostaSchema);
    setEnviando(true); setRecado("");
    const resposta = await insistir(() => enviarAoPortal(atual, base));
    setEnviando(false);
    if (resposta.tipo === "CONFIRMADO") { setPronto(resposta.dados); return; }
    if (resposta.tipo === "RECUSADO") pedido.current = null;
    setRecado(resposta.mensagem);
  }
  if (pronto) return <CodigoGigante codigo={pronto.codigo_curto}><p>Recompra de {reais(pronto.valor_centavos)}, paga na secretaria. A equipe só volta para a prova depois do pagamento.</p><p>Vale até {momento(pronto.expira_em, Date.now()).replace(/^(às|em) /, "")}.</p></CodigoGigante>;
  return <form className="cartao" aria-label="Recompra" noValidate onSubmit={(evento) => { evento.preventDefault(); void pedir(); }}><h2>Recompra</h2>
    <p>{rodeio.modalidades.flatMap(({ nome, recompra }) => recompra ? [`${nome}: ${reais(recompra.valor_centavos)}`] : []).join(". ")}. A equipe que caiu na volta pode comprar de novo enquanto a volta não termina.</p>
    <fieldset className="semborda" disabled={enviando}>
      <label>Código da inscrição<input autoCapitalize="characters" autoComplete="off" placeholder="SEC-0012" value={codigo} onChange={(evento) => mudar(() => setCodigo(evento.target.value))} /></label>
      <CampoCpf rotulo="CPF de um laçador da equipe" valor={cpf} aoMudar={(novo) => mudar(() => setCpf(novo))} />
      <p id="termo-recompra">{rodeio.termo.texto}</p>
      <label className="marcar"><input type="checkbox" aria-describedby="termo-recompra" checked={aceitou} onChange={(evento) => mudar(() => setAceitou(evento.target.checked))} />Li e aceito o termo de inscrição</label>
    </fieldset>
    {recado && <p className="aviso aviso-atencao" role="alert">{recado}</p>}
    <button type="submit" className="principal enviar" disabled={enviando}>{enviando ? "Gerando o código…" : "Gerar código da recompra"}</button>
  </form>;
}
