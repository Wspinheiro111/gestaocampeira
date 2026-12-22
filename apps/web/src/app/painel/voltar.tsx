"use client";

import { useEffect, useRef } from "react";

/** Topo de uma tela aberta a partir da lista. O foco vai para o título, para quem usa teclado ou leitor de tela saber onde caiu. */
export function Voltar({ titulo, texto = "Voltar às provas", aoVoltar }: { titulo: string; texto?: string; aoVoltar: () => void }) {
  const cabecalho = useRef<HTMLHeadingElement>(null);
  useEffect(() => { cabecalho.current?.focus(); }, []);
  return <div className="voltar"><button type="button" className="link" onClick={aoVoltar}>← {texto}</button><h2 ref={cabecalho} tabIndex={-1}>{titulo}</h2></div>;
}
