import { z } from "zod";
import { criarHub } from "./app.js";

const porta = z.coerce.number().int().min(1).max(65_535).parse(process.env.HUB_PORT ?? "3444");
const hub = await criarHub({
  databaseUrl: process.env.HUB_DATABASE_URL ?? "file:./data/hub-lan.db",
  jwtSecret: process.env.JWT_SECRET ?? "",
  webOrigin: process.env.WEB_ORIGIN ?? "https://campeira.local",
  log: true,
});
try {
  // Caddy é o ponto de entrada HTTPS da rede do parque.
  await hub.listen({ host: "127.0.0.1", port: porta });
} catch (erro) {
  await hub.close();
  throw erro;
}

for (const sinal of ["SIGTERM", "SIGINT"] as const) {
  process.once(sinal, () => {
    void hub.close().catch(() => { process.exitCode = 1; });
  });
}
