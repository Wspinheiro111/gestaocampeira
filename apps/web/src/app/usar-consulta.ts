"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ErroHttp, TEXTO_SERVICO } from "../lib/api";
import type { Servico } from "../lib/api";

type Estado<T> = { chave: string; dados: T | null; falha: string | null; em: number | null };
export type Consulta<T> = Omit<Estado<T>, "chave"> & { atualizar: () => void };
const vazio = <T,>(chave: string): Estado<T> => ({ chave, dados: null, falha: null, em: null });

/**
 * Pergunta ao serviço de tempos em tempos. Trocar a `chave` descarta a resposta anterior, então a tela nunca mostra o preço ou a posição de outra equipe.
 * Quando a rede falha, o último dado continua à vista com `falha` preenchida: quem usa decide o que bloquear. Recusa do serviço apaga o dado.
 */
export function usarConsulta<T>(chave: string, ler: ((sinal: AbortSignal) => Promise<T>) | null, { intervaloMs, atrasoMs = 0, servico = "HUB" }: { intervaloMs: number; atrasoMs?: number; servico?: Servico }): Consulta<T> {
  const [estado, setEstado] = useState<Estado<T>>(() => vazio(chave));
  const disparar = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!ler) return;
    let encerrado = false, prazo: ReturnType<typeof setTimeout> | undefined, controle: AbortController | null = null;
    async function consultar(): Promise<void> {
      if (!ler) return;
      clearTimeout(prazo); controle?.abort();
      const meu = new AbortController(); controle = meu;
      const limite = setTimeout(() => meu.abort(), 5000);
      const vale = () => !encerrado && controle === meu;
      try {
        const dados = await ler(meu.signal);
        if (vale()) setEstado({ chave, dados, falha: null, em: Date.now() });
      } catch (falha) {
        if (!vale()) return;
        const recusou = falha instanceof ErroHttp && falha.status < 500 && ![401, 408, 429].includes(falha.status);
        const mensagem = falha instanceof ErroHttp ? falha.message : `Sem conexão ${TEXTO_SERVICO[servico].com}.`;
        setEstado((anterior) => ({ ...(recusou || anterior.chave !== chave ? vazio<T>(chave) : anterior), falha: mensagem }));
      } finally { clearTimeout(limite); if (vale()) prazo = setTimeout(() => { void consultar(); }, intervaloMs); }
    }
    const aoVoltar = () => { if (document.visibilityState === "visible") void consultar(); };
    disparar.current = () => { void consultar(); };
    prazo = setTimeout(() => { void consultar(); }, atrasoMs);
    document.addEventListener("visibilitychange", aoVoltar);
    return () => { encerrado = true; clearTimeout(prazo); controle?.abort(); document.removeEventListener("visibilitychange", aoVoltar); disparar.current = () => undefined; };
  }, [chave, ler, intervaloMs, atrasoMs, servico]);
  const atualizar = useCallback(() => disparar.current(), []);
  const { chave: _chave, ...atual } = estado.chave === chave ? estado : vazio<T>(chave);
  return { ...atual, atualizar };
}
