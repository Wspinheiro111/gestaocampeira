import { z } from "zod";
import { executar, pedirAoHub } from "./comando.js";

/*
 * Pede ao Hub ligado neste computador que refaça um rodeio com a cópia da nuvem: `pnpm --filter @gestao-campeira/hub-lan recuperar <rodeio>`.
 * A troca precisa estar registrada no painel e o banco daqui, vazio. Ou o rodeio inteiro fica pronto, ou nada é gravado: em caso de falha, dá para repetir.
 */
await executar(async () => {
  const { eventos, ultima_seq } = z.object({ eventos: z.number(), ultima_seq: z.number() }).parse(await pedirAoHub("recuperar", process.argv[2]));
  return `Rodeio refeito neste computador: ${eventos} registros, até o nº ${ultima_seq}. Confira a última armada de cada cancha antes de seguir.`;
});
