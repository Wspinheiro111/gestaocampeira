import Dexie from "dexie";
import { v7 } from "uuid";

/** O que o aparelho comprovou sozinho antes de falar com o Hub. O acesso por HTTPS é conferido pelo Hub, na abertura da conexão. */
export type AmbienteJurado = { contexto_seguro: boolean; service_worker: boolean; armazenamento_local: boolean };

async function dentroDoPrazo(teste: () => Promise<boolean>, prazoMs = 10_000): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limite = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), prazoMs); });
  try { return await Promise.race([teste(), limite]); }
  catch { return false; }
  finally { clearTimeout(timer); }
}

async function testarServiceWorker(): Promise<boolean> {
  if (!window.isSecureContext || !("serviceWorker" in navigator)) return false;
  await navigator.serviceWorker.register("/sw-jurado.js", { scope: "/" });
  return (await navigator.serviceWorker.ready).active !== null;
}

/** Grava, fecha, reabre e relê um banco próprio do teste: a fila de julgamentos do aparelho não é tocada. */
export async function testarArmazenamento(): Promise<boolean> {
  const nome = `gestaocampeira-prevoo-${v7()}`, valor = v7();
  const abrir = () => { const banco = new Dexie(nome); banco.version(1).stores({ teste: "&chave" }); return banco; };
  try {
    const primeiro = abrir();
    try { await primeiro.table("teste").put({ chave: "valor", valor }); } finally { primeiro.close(); }
    const segundo = abrir();
    try {
      const lido: unknown = await segundo.table("teste").get("valor");
      return typeof lido === "object" && lido !== null && "valor" in lido && lido.valor === valor;
    } finally { segundo.close(); }
  } finally { await Dexie.delete(nome); }
}

export async function medirAmbiente(): Promise<AmbienteJurado> {
  const [service_worker, armazenamento_local] = await Promise.all([dentroDoPrazo(testarServiceWorker), dentroDoPrazo(testarArmazenamento)]);
  return { contexto_seguro: window.isSecureContext, service_worker, armazenamento_local };
}
