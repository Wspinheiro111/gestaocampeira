import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Roda um por vez, porque cada um sobe nuvem, Hub, web e navegador. Arquivo novo nesta pasta entra sozinho.
// `instalacao.mjs` fica de fora: precisa de Docker para fazer a máquina limpa e leva mais tempo que todos os outros. Roda com `test:e2e:instalacao`.
const APOIO = ["ambiente.mjs", "asaas-local.mjs", "gestaoctg-local.mjs", "instalacao.mjs", "maquina-limpa.mjs", "servicos.mjs", "todos.mjs"], pasta = fileURLToPath(new URL(".", import.meta.url));
const testes = readdirSync(pasta).filter(nome => nome.endsWith(".mjs") && !APOIO.includes(nome)).sort(), resultados = [];
for (const teste of testes) {
  console.log(`\n=== ${teste}`);
  const inicio = Date.now(), { status, signal } = spawnSync(process.execPath, [`${pasta}${teste}`], { stdio: "inherit" });
  if (signal === "SIGINT" || signal === "SIGTERM") process.exit(1);
  resultados.push({ teste, passou: status === 0, segundos: Math.round((Date.now() - inicio) / 1000) });
}
console.log(`\n${resultados.map(({ teste, passou, segundos }) => `${passou ? "passou" : "FALHOU"}  ${teste} (${segundos} s)`).join("\n")}`);
if (!resultados.length || resultados.some(({ passou }) => !passou)) process.exit(1);
