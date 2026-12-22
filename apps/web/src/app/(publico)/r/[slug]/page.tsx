import type { Metadata } from "next";
import { origem } from "../../../../lib/api";
import { lerRodeio, periodo } from "../../../../lib/portal";
import { Portal } from "./portal";

type Parametros = { params: Promise<{ slug: string }> };

/** Título e descrição do rodeio, para o endereço aparecer com nome quando alguém o manda no WhatsApp. Sem a nuvem, a página abre do mesmo jeito. */
export async function generateMetadata({ params }: Parametros): Promise<Metadata> {
  try {
    const { slug } = await params, rodeio = await lerRodeio(slug, origem(process.env.NEXT_PUBLIC_CLOUD_API_URL, true), AbortSignal.timeout(3000));
    const title = rodeio.nome, description = `${periodo(rodeio.data_inicio, rodeio.data_fim)}, ${rodeio.local_parque}, ${rodeio.cidade}/${rodeio.uf}. Inscrição e placar.`;
    return { title, description, openGraph: { title, description, type: "website", locale: "pt_BR" } };
  } catch { return { title: "Rodeio | Gestão Campeira", description: "Inscrição e placar do rodeio." }; }
}
export default async function PaginaRodeio({ params }: Parametros) { return <Portal slug={(await params).slug} />; }
