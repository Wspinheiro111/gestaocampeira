import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { v7 } from "uuid";
import { afterAll, beforeAll, expect, it } from "vitest";
import { prepararBancos } from "./apoio-bancos.js";
import { CANCHA, iniciarOperacao, INDIVIDUAL, prepararFinais, RODEIO } from "./apoio-operacao.js";
import type { Operacao } from "./apoio-operacao.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-caixa-ocupado", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterAll(async () => { await operacao?.encerrar(); await modelo.apagar(); });

/** Outro programa com o banco preso por seis segundos, mais que os cinco que o SQLite espera sozinho. */
async function prenderBanco(url: string): Promise<void> {
  const roteiro = 'const { createClient } = await import("@libsql/client"); const cliente = createClient({ url: process.argv[1] }); const trava = await cliente.transaction("write"); console.log("preso"); setTimeout(async () => { await trava.rollback(); cliente.close(); }, 6000);';
  const outro = spawn(process.execPath, ["--input-type=module", "-e", roteiro, url], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), stdio: ["ignore", "pipe", "inherit"] });
  await once(outro.stdout, "data");
}

it("espera o banco ser liberado para abrir o caixa e sortear a ordem, em vez de devolver erro interno", async () => {
  const { url, local, post } = operacao = await iniciarOperacao(modelo, async (nuvem) => { await prepararFinais(nuvem, 3); });
  await prenderBanco(url("hub.db"));
  const caixa = await post("financeiro/caixa/abrir", "SECRETARIA", { client_mutation_id: v7(), rodeio_id: RODEIO, device_id: "balcao", saldo_inicial_centavos: 0 });
  expect(caixa.statusCode, caixa.body).toBe(201);
  await prenderBanco(url("hub.db"));
  const ordem = await post(`modalidades/${INDIVIDUAL}/voltas/gerar-ordem`, "DIRETOR_CAMPEIRO", { client_mutation_id: v7(), cancha_id: CANCHA, device_id: "diretor" });
  expect(ordem.statusCode, ordem.body).toBe(201);
  expect((await local.client.execute("SELECT count(*) AS n FROM sessoes_caixa")).rows[0]?.n).toBe(1);
}, 60_000);
