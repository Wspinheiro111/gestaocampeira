"use client";

/** Texto para levar a outro lugar. Sem permissão para copiar, ele continua à vista para ser copiado à mão. */
export function Copiavel({ rotulo, valor, aoAvisar }: { rotulo: string; valor: string; aoAvisar: (texto: string) => void }) {
  async function copiar() {
    try { await navigator.clipboard.writeText(valor); aoAvisar(`Copiado: ${rotulo}.`); }
    catch { aoAvisar(`Não deu para copiar. Selecione e copie à mão: ${valor}`); }
  }
  return <><p className="endereco">{valor}</p><button type="button" className="link" aria-label={`Copiar: ${rotulo}`} onClick={() => { void copiar(); }}>Copiar</button></>;
}
