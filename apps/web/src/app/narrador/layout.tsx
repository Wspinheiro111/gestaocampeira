import type { Metadata } from "next";
import "./narrador.css";

export const metadata: Metadata = { title: "Cockpit do narrador | Gestão Campeira", description: "Fila e brete da cancha para o narrador", robots: { index: false, follow: false } };
export default function LayoutNarrador({ children }: Readonly<{ children: React.ReactNode }>) { return children; }
