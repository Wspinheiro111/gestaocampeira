import type { Metadata } from "next";
import "./telao.css";

export const metadata: Metadata = { title: "Telão da cancha | Gestão Campeira", description: "Brete, próximas equipes e classificação da cancha", robots: { index: false, follow: false } };
export default function LayoutTelao({ children }: Readonly<{ children: React.ReactNode }>) { return children; }
