import { executar, pedirAoHub } from "./comando.js";

/*
 * Traz o rodeio da nuvem para o Hub ligado neste computador: `pnpm --filter @gestao-campeira/hub-lan carregar <rodeio>`.
 * Serve uma vez por rodeio, depois de iniciar a operação. A partir daí só este computador escreve; outro entra por uma troca feita no painel.
 */
await executar(async () => {
  await pedirAoHub("bootstrap", process.argv[2]);
  return "Rodeio carregado neste computador, que agora comanda o parque. Entre na secretaria e em um tablet de jurado para conferir antes de abrir a cancha.";
});
