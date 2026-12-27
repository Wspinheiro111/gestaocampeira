import type { Metadata } from "next";
import "../terminal.css";
import "./secretaria.css";

export const metadata: Metadata = { title: "Secretaria | Gestão Campeira", description: "Balcão de inscrições do rodeio", robots: { index: false, follow: false } };
export default function LayoutSecretaria({ children }: Readonly<{ children: React.ReactNode }>) { return children; }
