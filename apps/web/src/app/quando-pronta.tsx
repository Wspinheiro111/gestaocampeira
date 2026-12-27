"use client";

import { useSyncExternalStore } from "react";
import type { ReactNode } from "react";

const semAssinatura = () => () => undefined, noAparelho = () => true, noServidor = () => false;

/**
 * Com internet lenta, a página aparece antes do programa que a faz funcionar. Quem preenchesse nesse meio-tempo perderia o que digitou, sem aviso nenhum:
 * o formulário só aparece quando já responde.
 */
export function QuandoPronta({ children }: { children: ReactNode }) {
  return useSyncExternalStore(semAssinatura, noAparelho, noServidor) ? children : <p role="status">Carregando…</p>;
}
