import type { Metadata } from "next";
import { headers } from "next/headers";
import { origem } from "../../../../lib/api";
import { lerRodeio, periodo } from "../../../../lib/portal";
import { Portal } from "./portal";

type Parametros = { params: Promise<{ slug: string }> };

/**
 * No servidor da nuvem as telas perguntam à API por dentro, em nome de quem abriu a página: o limite de pedidos é de cada visitante, e não de todos juntos.
 * Fora dele, vale o endereço público.
 */
async function ondePerguntar(): Promise<{ base: string; cabecalhos: Record<string, string> }> {
  const interna = process.env.API_INTERNA_URL, visitante = interna ? (await headers()).get("x-forwarded-for") : null;
  return { base: interna || origem(process.env.NEXT_PUBLIC_CLOUD_API_URL, true), cabecalhos: visitante ? { "x-forwarded-for": visitante } : {} };
}
/** Título e descrição do rodeio, para o endereço aparecer com nome quando alguém o manda no WhatsApp. Sem a nuvem, a página abre do mesmo jeito. */
export async function generateMetadata({ params }: Parametros): Promise<Metadata> {
  try {
    const { slug } = await params, { base, cabecalhos } = await ondePerguntar(), rodeio = await lerRodeio(slug, base, AbortSignal.timeout(3000), cabecalhos);
    const title = rodeio.nome, description = `${periodo(rodeio.data_inicio, rodeio.data_fim)}, ${rodeio.local_parque}, ${rodeio.cidade}/${rodeio.uf}. Inscrição e placar.`;
    return { title, description, openGraph: { title, description, type: "website", locale: "pt_BR" } };
  } catch { return { title: "Rodeio | Gestão Campeira", description: "Inscrição e placar do rodeio." }; }
}
export default async function PaginaRodeio({ params }: Parametros) { return <Portal slug={(await params).slug} />; }
