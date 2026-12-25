import type { Metadata } from "next";
import "./overlay.css";

export const metadata: Metadata = { title: "Faixa da transmissão | Gestão Campeira", description: "Faixa para OBS com a brete e as armadas da cancha", robots: { index: false, follow: false } };
export default function LayoutOverlay({ children }: Readonly<{ children: React.ReactNode }>) { return children; }
