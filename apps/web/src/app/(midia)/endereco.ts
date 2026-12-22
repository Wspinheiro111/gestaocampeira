import { uuidV7Schema } from "@gestao-campeira/contracts";
import type { Endereco } from "./usar-midia";

export type PropsMidia = { params: Promise<{ rodeioId: string; canchaId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

/** Endereço errado não abre tela vazia: quem monta o telão precisa saber na hora que o link está incompleto. */
export async function lerEndereco({ params, searchParams }: PropsMidia): Promise<{ endereco: Endereco | null; consulta: Awaited<PropsMidia["searchParams"]> }> {
  const [{ rodeioId, canchaId }, consulta] = await Promise.all([params, searchParams]);
  const valido = uuidV7Schema.safeParse(rodeioId).success && uuidV7Schema.safeParse(canchaId).success;
  return { consulta, endereco: valido ? { rodeioId, canchaId } : null };
}
