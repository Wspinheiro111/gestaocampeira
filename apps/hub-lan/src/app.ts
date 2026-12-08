import { criarApi } from "@gestao-campeira/api";
import type { ConfiguracaoApi } from "@gestao-campeira/api";

export function criarHub(configuracao: Pick<ConfiguracaoApi, "databaseUrl" | "jwtSecret" | "webOrigin" | "log">) {
  return criarApi({ ...configuracao, servico: "HUB" });
}
