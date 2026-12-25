import type { Metadata } from "next";
import "../terminal.css";
import "../painel/painel.css";
import "../painel/cadastro/cadastro.css";

export const metadata: Metadata = { title: "Administração | Gestão Campeira", description: "Cadastro dos CTGs e dos patrões", robots: { index: false, follow: false } };
export default function LayoutPlataforma({ children }: Readonly<{ children: React.ReactNode }>) { return children; }
