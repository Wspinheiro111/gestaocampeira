import type { Metadata } from "next";
import "../terminal.css";
import "../painel/painel.css";
import "../painel/cadastro/cadastro.css";

export const metadata: Metadata = { title: "Criar a senha | Gestão Campeira", description: "Primeira senha ou senha nova, pelo link recebido", robots: { index: false, follow: false } };
export default function LayoutAcesso({ children }: Readonly<{ children: React.ReactNode }>) { return children; }
