import { once } from "node:events";
import { createServer } from "node:net";
import { imprimirPreVoo } from "@gestao-campeira/thermal";
import { expect, it } from "vitest";
import { enviarImpressao } from "../src/print/bridge.js";

it("transmite os bytes pelo socket TCP e distingue pré-visualização", async () => {
  const dados = imprimirPreVoo({ larguraMm: 58, codificacao: "cp860" }, {
    entidade: "CTG de teste", evento: "Rodeio de teste",
    referencia: "PV-001", solicitadoEm: "2026-12-08T12:00:00.000Z",
  });
  const pacotes: Uint8Array[] = [];
  let confirmar: () => void = () => undefined;
  const recebido = new Promise<void>((resolve) => { confirmar = resolve; });
  const servidor = createServer((socket) => {
    socket.on("data", (dados) => pacotes.push(dados));
    socket.once("end", confirmar);
  });
  servidor.listen(0, "127.0.0.1");
  await once(servidor, "listening");
  try {
    const endereco = servidor.address();
    if (!endereco || typeof endereco === "string") throw new Error("Endereço TCP de teste indisponível.");
    expect(await enviarImpressao({ modo: "PREVIEW_ONLY" }, dados)).toEqual({ estado: "PRE_VISUALIZACAO", dados });
    expect(await enviarImpressao({ modo: "TCP", host: endereco.address, porta: endereco.port }, dados)).toEqual({ estado: "ENVIADO" });
    await recebido;
    expect(Buffer.concat(pacotes)).toEqual(Buffer.from(dados));
  } finally {
    await new Promise<void>((resolve, reject) => servidor.close((erro) => erro ? reject(erro) : resolve()));
  }
});
