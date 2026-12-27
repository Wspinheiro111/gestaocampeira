import type { Metadata } from "next";
import "../../terminal.css";
import "../painel.css";
import "../cadastro/cadastro.css";

export const metadata: Metadata = { title: "Computadores do parque | Gestão Campeira", description: "Instalação e conferência dos computadores que comandam os rodeios no parque", robots: { index: false, follow: false } };
export default function LayoutComputadores({ children }: Readonly<{ children: React.ReactNode }>) { return children; }
