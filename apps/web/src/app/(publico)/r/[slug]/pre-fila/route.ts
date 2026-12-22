import { createHash } from "node:crypto";
import { TERMO_RESPONSAVEL } from "@gestao-campeira/contracts";
import { origem } from "../../../../../lib/api";

/**
 * Página do cartaz com QR Code (SPEC 9.2). Sai como HTML puro, sem a estrutura do aplicativo, para a página inteira ficar abaixo de 50 KB.
 * O comportamento está em `public/pre-fila.js`.
 */
const ESTILO = `:root{color-scheme:light}*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;background:#fff;color:#000;font:18px/1.45 Arial,Helvetica,sans-serif}
header{background:#123522;color:#fff;padding:14px 16px}header>*,main,footer{max-width:640px;margin:0 auto}h1{font-size:26px;line-height:1.15}header p{font-size:16px}main{padding:16px}h2{font-size:24px;line-height:1.2;margin:16px 0 8px}p{margin:8px 0}footer{padding:8px 16px 32px}a{color:#0b4a24;font-weight:700;display:inline-block;padding:10px 0}
fieldset{min-width:0;margin:20px 0 0;padding:0;border:0}.campos{margin:0}legend{font-size:20px;font-weight:700;padding:0;margin-bottom:8px}label{display:grid;gap:5px;margin-top:12px;font-weight:700}
input,select{width:100%;min-width:0;min-height:52px;padding:10px 12px;border:2px solid #333;border-radius:8px;background:#fff;color:#000;font:inherit;font-weight:400}input[type=radio],input[type=checkbox]{width:26px;height:26px;min-height:0;flex:none;margin:0;accent-color:#123522}
.opcao{display:flex;align-items:center;gap:12px;min-height:62px;margin-top:8px;padding:10px 14px;border:2px solid #777;border-radius:10px}.opcao span{flex:1;min-width:0;overflow-wrap:anywhere}.opcao small{display:block;font-size:16px;font-weight:400}.opcao b{text-align:right}.opcao:has(:checked){border-color:#123522;background:#e6f0e4}.opcao:has(:disabled){background:#eee;color:#444}
.lacador,.responsavel{border:2px solid #777;border-radius:10px;padding:2px 14px 16px}.lacador>legend,.responsavel>legend{padding:0 6px;margin:0 0 0 -6px}.responsavel{background:#f4f4f4}.marcar{display:flex;align-items:flex-start;gap:12px;padding:8px 0;min-height:44px}
button{font:inherit;font-weight:700;min-height:58px;width:100%;padding:12px 18px;border-radius:10px;cursor:pointer}.principal{margin-top:16px;background:#123522;color:#fff;border:2px solid #123522;font-size:20px}.principal:disabled{opacity:.7}.secundario{margin-top:16px;background:#fff;color:#123522;border:2px solid #123522}.link{border:0;background:none;color:#0b4a24;text-decoration:underline}
.aviso{margin-top:16px;padding:12px 14px;border-radius:8px;background:#fde9bd;color:#3a2800}.aviso ul{margin:6px 0 0;padding-left:20px}:focus-visible{outline:4px solid #a8730a;outline-offset:3px}
.codigo{border:5px solid #000;border-radius:12px;padding:16px 8px;text-align:center;font-weight:700}.codigo p{margin:6px 8px}.codigo strong{display:block;font:700 clamp(92px,29vw,190px)/1.05 ui-monospace,Consolas,"Courier New",monospace}.outros{list-style:none;padding:0;margin:0}.outros li{display:flex;align-items:center;gap:16px;padding:10px 0;border-top:2px solid #ccc}.outros strong{font:700 34px/1.1 ui-monospace,Consolas,"Courier New",monospace}`;
const TRECHOS: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const texto = (valor: string) => valor.replace(/[&<>"']/g, (letra) => TRECHOS[letra] ?? letra);

export async function GET(_pedido: Request, { params }: { params: Promise<{ slug: string }> }): Promise<Response> {
  const { slug } = await params, api = origem(process.env.NEXT_PUBLIC_CLOUD_API_URL, true);
  const pagina = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pré-fila da secretaria | Gestão Campeira</title><meta name="description" content="Preencha a inscrição na fila e receba um código para pagar na secretaria."><link rel="icon" href="data:,"><style>${ESTILO}</style></head>
<body><header><h1>Pré-fila da secretaria</h1><p id="rodeio"></p></header>
<main id="tela" data-api="${texto(api)}" data-slug="${texto(slug)}" data-termo-responsavel="${texto(TERMO_RESPONSAVEL.texto)}" data-versao-responsavel="${texto(TERMO_RESPONSAVEL.versao)}"><p>Abrindo as provas…</p><noscript><p>Este navegador está com o JavaScript desligado. Faça a inscrição direto na secretaria.</p></noscript></main>
<footer><a href="/r/${encodeURIComponent(slug)}">Pagar pela internet ou ver o placar</a></footer><script type="module" src="/pre-fila.js"></script></body></html>`;
  return new Response(pagina, { headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    // A página recebe CPF: só roda o próprio script e só conversa com a nuvem do rodeio.
    "content-security-policy": `default-src 'none'; script-src 'self'; style-src 'sha256-${createHash("sha256").update(ESTILO).digest("base64")}'; img-src data:; connect-src ${api}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  } });
}
