import { spawn } from "node:child_process";
import { createConnection } from "node:net";

export type DestinoTermico =
  | { modo: "PREVIEW_ONLY" }
  | { modo: "TCP"; host: string; porta: number }
  | { modo: "SPOOLER"; fila: string };

function enviarTcp(host: string, porta: number, dados: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    const conexao = createConnection({ host, port: porta });
    conexao.setTimeout(5_000, () => conexao.destroy(new Error("Tempo esgotado ao enviar à impressora.")));
    conexao.once("error", reject);
    conexao.once("connect", () => conexao.end(dados, resolve));
  });
}

function enfileirarComCups(fila: string, dados: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!fila.trim()) {
      reject(new Error("Configure a fila de impressão no Hub."));
      return;
    }
    const processo = spawn("lp", ["-d", fila, "-o", "raw"], { stdio: ["pipe", "ignore", "ignore"], timeout: 5_000 });
    processo.once("error", reject);
    processo.stdin.once("error", reject);
    processo.once("close", (codigo) => {
      if (codigo === 0) resolve();
      else reject(new Error("O spooler não aceitou o trabalho de impressão."));
    });
    processo.stdin.end(dados);
  });
}

export async function enviarImpressao(destino: DestinoTermico, dados: Uint8Array) {
  if (dados.length === 0 || dados.length > 128 * 1024) throw new RangeError("Tamanho de comprovante inválido.");
  if (destino.modo === "PREVIEW_ONLY") return { estado: "PRE_VISUALIZACAO", dados } as const;
  if (destino.modo === "TCP") await enviarTcp(destino.host, destino.porta, dados);
  else await enfileirarComCups(destino.fila, dados);
  return { estado: "ENVIADO" } as const;
}

/** Uma bobina, um papel por vez: duas secretarias imprimindo juntas não podem disputar a mesma conexão. */
export function criarImpressora(destino: DestinoTermico) {
  let anterior: Promise<unknown> = Promise.resolve();
  return (dados: Uint8Array): ReturnType<typeof enviarImpressao> => {
    const atual = anterior.then(() => enviarImpressao(destino, dados));
    anterior = atual.catch(() => undefined);
    return atual;
  };
}
