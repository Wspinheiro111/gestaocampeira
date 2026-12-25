"use client";

import { useEffect, useState } from "react";
import { posicaoDaVez } from "../../lib/telas-midia";

/** Item da vez no rodízio. Só redesenha quando o item muda, e muda junto em todas as telas porque segue o relógio. Nulo até a tela abrir. */
export function usarVez(quantidade: number, segundos: number): number | null {
  const [vez, setVez] = useState<number | null>(null);
  useEffect(() => {
    const conferir = () => setVez(quantidade ? posicaoDaVez(quantidade, segundos, Date.now()) : null);
    conferir(); const relogio = setInterval(conferir, 250);
    return () => clearInterval(relogio);
  }, [quantidade, segundos]);
  return vez;
}

/** Guarda por alguns segundos o que acabou de ser publicado. */
export function usarDestaque<T extends { julgamento_id: string }>(nova: T | null, duracaoMs: number): T | null {
  const [destaque, setDestaque] = useState<T | null>(null);
  useEffect(() => { if (nova) setDestaque(nova); }, [nova]);
  useEffect(() => { if (!destaque) return; const prazo = setTimeout(() => setDestaque(null), duracaoMs); return () => clearTimeout(prazo); }, [destaque, duracaoMs]);
  return destaque;
}
