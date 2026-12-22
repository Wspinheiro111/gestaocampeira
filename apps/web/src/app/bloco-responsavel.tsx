"use client";

import { TERMO_RESPONSAVEL, cpfSchema } from "@gestao-campeira/contracts";
import { cpfFormatado, somenteDigitos } from "../lib/balcao-secretaria";
import type { Responsavel } from "../lib/balcao-secretaria";

/** Autorização do responsável por menor de 18 anos (LGPD, art. 14). `aceite` é o texto da caixa: no balcão fala o atendente; na internet, o próprio responsável. */
export function BlocoResponsavel({ prefixo, aceite, responsavel, aoMudar }: { prefixo: string; aceite: string; responsavel: Responsavel; aoMudar: (novo: Responsavel) => void }) {
  const mudar = (parte: Partial<Responsavel>) => aoMudar({ ...responsavel, ...parte });
  return <fieldset className="responsavel"><legend>Responsável legal (LGPD)</legend>
    <label>Nome do responsável<input data-exigido={!responsavel.nome.trim() || undefined} value={responsavel.nome} maxLength={200} autoComplete="off" onChange={(evento) => mudar({ nome: evento.target.value })} /></label>
    <label>CPF do responsável<input data-exigido={!cpfSchema.safeParse(responsavel.cpf).success || undefined} value={cpfFormatado(responsavel.cpf)} inputMode="numeric" autoComplete="off" onChange={(evento) => mudar({ cpf: somenteDigitos(evento.target.value).slice(0, 11) })} /></label>
    <label>Telefone (opcional)<input value={responsavel.telefone} maxLength={30} inputMode="tel" autoComplete="off" onChange={(evento) => mudar({ telefone: evento.target.value })} /></label>
    <p id={`${prefixo}-termo`} className="termo">“{TERMO_RESPONSAVEL.texto}”</p>
    <label className="marcar"><input type="checkbox" data-exigido={!responsavel.aceite_em || undefined} aria-describedby={`${prefixo}-termo`} checked={responsavel.aceite_em !== null} onChange={(evento) => mudar({ aceite_em: evento.target.checked ? new Date().toISOString() : null })} />{aceite}</label>
    <label className="marcar"><input type="checkbox" checked={responsavel.mascarar} onChange={(evento) => mudar({ mascarar: evento.target.checked })} />Em público, mostrar só o primeiro nome e as iniciais</label>
  </fieldset>;
}
