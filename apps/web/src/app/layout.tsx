import type { Metadata } from "next";
import "./styles.css";

export const metadata: Metadata = { title: "Pré-voo | Gestão Campeira", description: "Acompanhamento do pré-voo do rodeio" };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="pt-BR"><body>{children}</body></html>;
}
