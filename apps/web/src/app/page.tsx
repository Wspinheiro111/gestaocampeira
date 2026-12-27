import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { COPIA_DO_PARQUE } from "../lib/api";
import { InicioDoParque } from "./inicio-do-parque";
import "./terminal.css";
import "./painel/painel.css";
import "./painel/cadastro/cadastro.css";

export const metadata: Metadata = COPIA_DO_PARQUE ? { title: "Telas do rodeio | Gestão Campeira", robots: { index: false, follow: false } } : {};
/** Na internet a entrada é o painel da patronagem. No computador do parque, quem chega é a equipe, atrás da tela dela. */
export default function Home() { if (COPIA_DO_PARQUE) return <InicioDoParque />; redirect("/painel"); }
