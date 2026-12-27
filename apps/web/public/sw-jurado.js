/* Cache apenas da estrutura pública do terminal; nunca de respostas do Hub. */
const CACHE = "gestaocampeira-jurado-shell-v1";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const CAMINHO = new RegExp(`^/jurado/${UUID}/operacao$`, "i");
function rotaPermitida(url) {
  return url.origin === self.location.origin && CAMINHO.test(url.pathname) &&
    [...url.searchParams.keys()].length === 1 && new RegExp(`^${UUID}$`, "i").test(url.searchParams.get("rodeio") || "");
}
function assetPermitido(url) {
  return url.origin === self.location.origin && url.pathname.startsWith("/_next/static/") && !url.search;
}
self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("message", (event) => {
  const porta = event.ports[0];
  if (!porta || event.data?.tipo !== "PREPARAR_JURADO" || !event.source?.url) return;
  event.waitUntil((async () => {
    try {
      const origem = new URL(event.source.url);
      if (!rotaPermitida(origem) || !Array.isArray(event.data.assets) || event.data.assets.length > 200) throw new Error("Rota inválida.");
      const assets = [...new Set(event.data.assets)];
      if (!assets.length || !assets.every((a) => typeof a === "string" && assetPermitido(new URL(a, self.location.origin)))) throw new Error("Arquivos inválidos.");
      const cache = await caches.open(CACHE);
      const pagina = await fetch(origem.href, { credentials: "omit", cache: "no-store", redirect: "error" });
      if (!pagina.ok || pagina.headers.get("x-gestaocampeira-shell") !== "jurado-v1") throw new Error("Página offline não autorizada.");
      for (const asset of assets) {
        const url = new URL(asset, self.location.origin);
        const resposta = await fetch(url.href, { credentials: "omit", cache: "reload", redirect: "error" });
        if (!resposta.ok || resposta.type !== "basic") throw new Error("Arquivo do aplicativo indisponível.");
        await cache.put(url.href, resposta);
      }
      await cache.put(origem.href, pagina);
      porta.postMessage({ ok: true });
    } catch { porta.postMessage({ ok: false }); }
  })());
});
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (event.request.mode === "navigate" && rotaPermitida(url)) {
    event.respondWith(fetch(event.request).catch(async () => (await (await caches.open(CACHE)).match(event.request)) || Response.error()));
  } else if (assetPermitido(url)) {
    event.respondWith((async () => (await (await caches.open(CACHE)).match(event.request)) || fetch(event.request))());
  }
});
