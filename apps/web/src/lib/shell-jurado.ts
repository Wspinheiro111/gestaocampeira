/** Prepara apenas os arquivos públicos da página; nunca recebe PIN, token ou dados do rodeio. */
export async function prepararShellJurado(): Promise<void> {
  if (!window.isSecureContext || !("serviceWorker" in navigator) || !("caches" in window)) throw new Error("O navegador precisa de HTTPS e suporte a acesso offline.");
  await navigator.serviceWorker.register("/sw-jurado.js", { scope: "/" });
  const registro = await navigator.serviceWorker.ready;
  const worker = registro.active;
  if (!worker) throw new Error("O aplicativo offline ainda não está ativo.");
  const assets = performance.getEntriesByType("resource").map((entrada) => entrada.name).filter((nome) => {
    const url = new URL(nome);
    return url.origin === location.origin && url.pathname.startsWith("/_next/static/") && !url.search;
  });
  await new Promise<void>((resolve, reject) => {
    const canal = new MessageChannel();
    const timer = setTimeout(() => { canal.port1.close(); reject(new Error("Não foi possível preparar o aplicativo offline.")); }, 30000);
    canal.port1.onmessage = (evento: MessageEvent<unknown>) => {
      clearTimeout(timer); canal.port1.close();
      if (typeof evento.data === "object" && evento.data !== null && "ok" in evento.data && evento.data.ok === true) resolve();
      else reject(new Error("Não foi possível guardar os arquivos do aplicativo offline."));
    };
    worker.postMessage({ tipo: "PREPARAR_JURADO", assets }, [canal.port2]);
  });
}
