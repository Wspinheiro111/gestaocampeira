import { criarApi } from "@gestao-campeira/api";
import type { ConfiguracaoApi } from "@gestao-campeira/api";
import { criarImpressora } from "./print/bridge.js";
import type { DestinoTermico } from "./print/bridge.js";

export function criarHub(configuracao: Pick<ConfiguracaoApi, "databaseUrl" | "jwtSecret" | "webOrigin" | "log" | "portalUrl" | "perfilTermico" | "cloudApiUrl" | "hubSyncToken" | "hubDeviceId" | "proxiesConfiaveis"> & { destinoTermico?: DestinoTermico }) {
  const { destinoTermico, ...opcoes } = configuracao;
  return criarApi({ ...opcoes, servico: "HUB", ...(destinoTermico ? { enviarImpressora: criarImpressora(destinoTermico) } : {}) });
}
