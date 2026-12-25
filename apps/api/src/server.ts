import { z } from "zod";
import { lerEmail, lerErp, lerGestaoCtg, lerInstalacao, lerPagamentos, lerProxies } from "./adapters/ambiente.js";
import { criarApi } from "./app.js";

const portas = z.coerce.number().int().min(1).max(65_535);
const api = await criarApi({
  databaseUrl: process.env.DATABASE_URL ?? "file:./data/cloud.db",
  databaseAuthToken: process.env.DATABASE_AUTH_TOKEN || undefined,
  jwtSecret: process.env.JWT_SECRET ?? "",
  hubSyncCredentials: process.env.HUB_SYNC_CREDENTIALS ? JSON.parse(process.env.HUB_SYNC_CREDENTIALS) : [],
  webOrigin: process.env.WEB_ORIGIN ?? "http://localhost:3000",
  pagamentos: lerPagamentos(process.env),
  erp: lerErp(process.env),
  gestaoctg: lerGestaoCtg(process.env),
  email: lerEmail(process.env),
  instalacao: lerInstalacao(process.env),
  proxiesConfiaveis: lerProxies(process.env),
  log: true,
});
try {
  await api.listen({ host: "0.0.0.0", port: portas.parse(process.env.PORT ?? "3333") });
} catch (erro) {
  await api.close();
  throw erro;
}

for (const sinal of ["SIGTERM", "SIGINT"] as const) {
  process.once(sinal, () => {
    void api.close().catch(() => { process.exitCode = 1; });
  });
}
