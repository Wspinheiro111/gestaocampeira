"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { acompanharMidia } from "../../lib/acompanhar-midia";
import type { SituacaoMidia } from "../../lib/acompanhar-midia";

const inicial = { retrato: null, estado: "ABRINDO", recebidoEm: null } as const;

/** Consulta periódica de uma página pública. Para enquanto a aba está escondida, para não gastar a franquia do celular. Trocar a `chave` recomeça do zero. */
export function usarPublico<T>(chave: string, ler: (sinal: AbortSignal) => Promise<T>, { intervaloMs, validadeMs, ligado = true }: { intervaloMs: number; validadeMs: number; ligado?: boolean }): SituacaoMidia<T> & { atualizar: () => void } {
  const [estado, setEstado] = useState<{ chave: string; situacao: SituacaoMidia<T> }>({ chave, situacao: inicial });
  const leitor = useRef(ler); leitor.current = ler;
  const pedir = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!ligado) return;
    const controle = acompanharMidia<T>({ ler: (sinal) => leitor.current(sinal), aoMudar: (situacao) => setEstado({ chave, situacao }), intervaloMs, validadeMs, limiteMs: 10_000 });
    const atualizar = () => { void controle.atualizar(); };
    const aoMudarDeAba = () => { if (document.visibilityState === "visible") atualizar(); else controle.pausar(); };
    pedir.current = atualizar; atualizar();
    document.addEventListener("visibilitychange", aoMudarDeAba); window.addEventListener("online", atualizar);
    return () => { controle.encerrar(); pedir.current = () => undefined; document.removeEventListener("visibilitychange", aoMudarDeAba); window.removeEventListener("online", atualizar); };
  }, [chave, intervaloMs, validadeMs, ligado]);
  const atualizar = useCallback(() => pedir.current(), []);
  return { ...(estado.chave === chave ? estado.situacao : inicial), atualizar };
}
