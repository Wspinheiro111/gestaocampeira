import type { Metadata } from "next";
import "../../terminal.css";
import "../painel.css";
import "./cadastro.css";

export const metadata: Metadata = { title: "Preparar o rodeio | Gestão Campeira", description: "Cadastro do rodeio, das provas, da equipe e dos patrocinadores", robots: { index: false, follow: false } };
export default function LayoutCadastro({ children }: Readonly<{ children: React.ReactNode }>) { return children; }
