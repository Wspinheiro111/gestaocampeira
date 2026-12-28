"use client";

import { useRef, useState } from "react";
import type { ProvedorPagamento } from "@gestao-campeira/contracts";
import { Qr } from "./qr";

/** O mesmo Pix de duas formas: copiar no aparelho em que se paga, ou apontar a câmera de outro. */
export function Pix({ codigo }: { codigo: string }) {
  const campo = useRef<HTMLTextAreaElement>(null), [recado, setRecado] = useState("");
  async function copiar() {
    try { await navigator.clipboard.writeText(codigo); setRecado("Código copiado. Abra o aplicativo do banco e escolha Pix copia e cola."); }
    catch { campo.current?.focus(); campo.current?.select(); setRecado("Selecione o código e copie pelo menu do aparelho."); }
  }
  return <div className="pix"><label>Pix copia e cola<textarea ref={campo} readOnly rows={3} value={codigo} onFocus={(evento) => evento.target.select()} /></label>
    <button type="button" className="principal enviar" onClick={() => void copiar()}>Copiar código Pix</button><p role="status">{recado}</p>
    <figure><Qr conteudo={codigo} rotulo="QR Code do Pix" /><figcaption>Em outro aparelho, aponte a câmera do aplicativo do banco.</figcaption></figure></div>;
}

/** O contrato do provedor exige que ele apareça onde se paga e onde se recebe. */
const EMPRESA: Readonly<Record<ProvedorPagamento, string | null>> = { SANDBOX: null, ASAAS: "Asaas Gestão Financeira Instituição de Pagamento S.A.", MERCADO_PAGO: "Mercado Pago." };
export const MarcaProvedor = ({ provedor }: { provedor: ProvedorPagamento }) => EMPRESA[provedor] && <p className="dica marca-provedor">Pagamentos processados pelo {EMPRESA[provedor]}</p>;
