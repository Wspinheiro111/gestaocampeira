import type { Metadata } from "next";
import "../../terminal.css";
import "../painel.css";

export const metadata: Metadata = { title: "Painel do rodeio | Gestão Campeira", description: "Sorteio, conferência, premiação e encerramento do rodeio", robots: { index: false, follow: false } };
export default function LayoutPainelRodeio({ children }: Readonly<{ children: React.ReactNode }>) { return children; }
