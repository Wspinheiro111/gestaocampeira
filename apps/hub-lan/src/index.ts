import { z } from "zod";
import { criarHub } from "./app.js";
import { criarWorkerSync } from "./sync/worker.js";
import type { DestinoTermico } from "./print/bridge.js";

const porta = z.coerce.number().int().min(1).max(65_535).parse(process.env.HUB_PORT ?? "3444");
const databaseUrl = process.env.HUB_DATABASE_URL ?? "file:./data/hub-lan.db";
const modoImpressora = z.enum(["PREVIEW_ONLY", "TCP", "SPOOLER"]).parse(process.env.PRINTER_MODE ?? "PREVIEW_ONLY");
const destinoTermico: DestinoTermico = modoImpressora === "TCP"
  ? { modo: "TCP", host: z.string().trim().min(1).max(255).parse(process.env.PRINTER_TCP_HOST), porta: z.coerce.number().int().min(1).max(65_535).parse(process.env.PRINTER_TCP_PORT ?? "9100") }
  : modoImpressora === "SPOOLER" ? { modo: "SPOOLER", fila: z.string().trim().min(1).max(127).parse(process.env.PRINTER_SPOOLER_QUEUE) } : { modo: "PREVIEW_ONLY" };
const hub = await criarHub({
  databaseUrl,
  jwtSecret: process.env.JWT_SECRET ?? "",
  webOrigin: process.env.WEB_ORIGIN ?? "https://campeira.local",
  portalUrl: process.env.PUBLIC_PORTAL_URL || undefined,
  cloudApiUrl: process.env.CLOUD_API_URL || undefined,
  hubSyncToken: process.env.HUB_SYNC_TOKEN || undefined,
  hubDeviceId: process.env.HUB_DEVICE_ID || undefined,
  destinoTermico,
  // O Hub só escuta na própria máquina; quem chega por ela é o Caddy, que informa o IP real do aparelho.
  proxiesConfiaveis: ["loopback"],
  perfilTermico: {
    larguraMm: z.union([z.literal(58), z.literal(80)]).parse(Number(process.env.PRINTER_WIDTH_MM ?? "80")),
    codificacao: z.enum(["cp850", "cp860"]).parse(process.env.PRINTER_CODEPAGE ?? "cp860"),
  },
  log: true,
});
const sync = process.env.CLOUD_API_URL && process.env.HUB_SYNC_TOKEN && process.env.HUB_DEVICE_ID
  ? await criarWorkerSync({ databaseUrl, cloudApiUrl: process.env.CLOUD_API_URL, token: process.env.HUB_SYNC_TOKEN,
    hubDeviceId: process.env.HUB_DEVICE_ID, intervaloMs: z.coerce.number().int().parse(process.env.SYNC_PUSH_INTERVAL_MS ?? "2500") }, async (contato) => { await hub.sincronizacao?.registrar(contato); })
  : undefined;
try {
  // Caddy é o ponto de entrada HTTPS da rede do parque.
  await hub.listen({ host: "127.0.0.1", port: porta });
  sync?.iniciar();
} catch (erro) {
  await sync?.parar();
  await hub.close();
  throw erro;
}

for (const sinal of ["SIGTERM", "SIGINT"] as const) {
  process.once(sinal, () => {
    void (async () => { await sync?.parar(); await hub.close(); })().catch(() => { process.exitCode = 1; });
  });
}
