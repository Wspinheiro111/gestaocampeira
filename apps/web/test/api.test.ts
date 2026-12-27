import { createServer } from "node:http";
import { expect, it } from "vitest";
import { ErroHttp, requisitar } from "../src/lib/api";

it("preserva o status de recusa mesmo quando a resposta não é JSON", async () => {
  const servidor = createServer((_requisicao, resposta) => { resposta.writeHead(401, { "content-type": "text/plain" }); resposta.end("sessão recusada"); });
  await new Promise<void>((resolve) => servidor.listen(0, "127.0.0.1", resolve));
  const endereco = servidor.address();
  if (!endereco || typeof endereco === "string") throw new Error("Servidor de teste indisponível.");
  try {
    const falha = await requisitar("/restrito", undefined, undefined, `http://127.0.0.1:${endereco.port}`).then(() => null, (erro: unknown) => erro);
    expect(falha).toBeInstanceOf(ErroHttp);
    expect(falha).toMatchObject({ status: 401 });
  } finally { await new Promise<void>((resolve, reject) => servidor.close((erro) => erro ? reject(erro) : resolve())); }
});
