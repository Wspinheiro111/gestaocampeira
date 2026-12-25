import { useMemo } from "react";
import { encode } from "uqr";

/** QR Code em SVG, com a margem branca que os leitores pedem. Sempre escuro sobre branco, qualquer que seja o fundo da página. */
export function Qr({ conteudo, rotulo }: { conteudo: string; rotulo: string }) {
  const { lado, desenho } = useMemo(() => {
    const { data, size } = encode(conteudo, { ecc: "M", border: 4 });
    return { lado: size, desenho: data.flatMap((linha, y) => linha.flatMap((escuro, x) => escuro ? [`M${x} ${y}h1v1h-1z`] : [])).join("") };
  }, [conteudo]);
  return <svg className="qr" viewBox={`0 0 ${lado} ${lado}`} role="img" aria-label={rotulo} shapeRendering="crispEdges"><rect width={lado} height={lado} fill="#fff" /><path d={desenho} fill="#000" /></svg>;
}
