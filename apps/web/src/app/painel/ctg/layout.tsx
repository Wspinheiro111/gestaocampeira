import type { Metadata } from "next";
import "../../terminal.css";
import "../painel.css";
import "../cadastro/cadastro.css";

export const metadata: Metadata = { title: "Meu CTG | Gestão Campeira", description: "O que vale para todos os rodeios do CTG", robots: { index: false, follow: false } };
export default function LayoutCtg({ children }: Readonly<{ children: React.ReactNode }>) { return children; }
