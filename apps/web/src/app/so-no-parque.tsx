import type { ReactNode } from "react";
import { SO_NO_PARQUE, TEM_HUB } from "../lib/api";
import { QuandoPronta } from "./quando-pronta";

/** O PIN só vale no computador do parque. Na cópia da internet, a tela diz onde abrir em vez de pedir o PIN à toa. */
export function SoNoParque({ children }: { children: ReactNode }) {
  if (TEM_HUB) return <QuandoPronta>{children}</QuandoPronta>;
  return <><p>{SO_NO_PARQUE}</p><p>Quem organiza encontra os links em <a href="/painel/cadastro">Preparar o rodeio</a>, na aba Links e cartaz.</p></>;
}
