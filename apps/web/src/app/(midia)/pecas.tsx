"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { EquipeMidia, PatrocinadorMidia, RetratoOverlay } from "@gestao-campeira/contracts";
import { armadaNova, enderecoImagem, marcasDoIntegrante, sequenciaPatrocinadores } from "../../lib/telas-midia";
import type { Marca } from "../../lib/telas-midia";
import { usarDestaque, usarVez } from "./usar-relogio";

const SIMBOLOS: Record<Marca, { sinal: string; texto: string }> = { POSITIVA: { sinal: "✓", texto: "positiva" }, NEGATIVA: { sinal: "✕", texto: "negativa" }, PENDENTE: { sinal: "", texto: "a laçar" } };

/** Uma casa por armada. A forma muda junto com a cor: verde e vermelho sozinhos não servem para quem não os distingue. */
export function Marcas({ integrante }: { integrante: NonNullable<RetratoOverlay["brete"]>["integrantes"][number] }) {
  return <span className="marcas">{marcasDoIntegrante(integrante).map((marca, indice) => <i key={indice} className={`marca marca-${marca.toLowerCase()}`} role="img" aria-label={SIMBOLOS[marca].texto}>{SIMBOLOS[marca].sinal}</i>)}</span>;
}
export function Integrantes({ equipe }: { equipe: EquipeMidia }) {
  return <>{equipe.integrantes.map((pessoa) => <span key={pessoa.id} className="integrante">{pessoa.nomeExibicao}</span>)}</>;
}

/** Marca do patrocinador. Sem imagem, ou se ela não abrir no parque sem internet, fica o nome da empresa. */
export function Patrocinador({ item, base, usarBanner = false }: { item: PatrocinadorMidia; base: string; usarBanner?: boolean }) {
  const imagem = enderecoImagem(base, (usarBanner ? item.banner : null) ?? item.logo);
  const [falhou, setFalhou] = useState<string | null>(null);
  if (!imagem || falhou === imagem) return <strong className="patrocinador-nome">{item.nome}</strong>;
  return <img src={imagem} alt={item.nome} onError={() => setFalhou(imagem)} />;
}
export function RodizioPatrocinadores({ itens, base, segundos, usarBanner = false }: { itens: readonly PatrocinadorMidia[]; base: string; segundos: number; usarBanner?: boolean }) {
  // O retrato chega novo a cada consulta; o rodízio só muda quando o cadastro muda.
  const chave = JSON.stringify(itens);
  const sequencia = useMemo(() => sequenciaPatrocinadores(itens), [chave]);
  const vez = usarVez(sequencia.length, segundos), atual = vez === null ? undefined : sequencia[vez];
  return atual ? <div className="patrocinador" key={atual.id}><Patrocinador item={atual} base={base} usarBanner={usarBanner} /></div> : null;
}

/** Armada publicada depois que a tela abriu, em destaque por alguns segundos. */
export function usarArmadaNova(retrato: RetratoOverlay | null, duracaoMs: number) {
  const anterior = useRef<RetratoOverlay | null>(null);
  const [nova, setNova] = useState<RetratoOverlay["ultimas"][number] | null>(null);
  useEffect(() => { if (retrato) setNova(armadaNova(anterior.current, retrato)); anterior.current = retrato; }, [retrato]);
  return usarDestaque(nova, duracaoMs);
}
