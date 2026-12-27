import type { Metadata } from "next";

export const metadata: Metadata = { title: "Pré-voo | Gestão Campeira", description: "Acompanhamento do pré-voo do rodeio", robots: { index: false, follow: false } };
export default function LayoutPreVoo({ children }: Readonly<{ children: React.ReactNode }>) { return children; }
