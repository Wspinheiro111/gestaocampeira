import type { Metadata } from "next";
import "./styles.css";

export const metadata: Metadata = { title: "Gestão Campeira", description: "Inscrição, julgamento e placar de rodeio crioulo" };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="pt-BR"><body>{children}</body></html>;
}
