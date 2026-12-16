// SQLITE_BUSY pode ocorrer quando uma transação de leitura tenta escrever após outra confirmação.
// O recibo idempotente é consultado novamente em cada tentativa, dentro da nova transação.
export class BancoOcupado extends Error {}

function ocupado(erro: unknown): boolean {
  let atual: unknown = erro;
  for (let i = 0; i < 6 && typeof atual === "object" && atual !== null; i++) {
    if ("code" in atual && typeof atual.code === "string" && (atual.code === "SQLITE_BUSY" || atual.code.startsWith("SQLITE_BUSY_") || atual.code === "SQLITE_LOCKED" || atual.code.startsWith("SQLITE_LOCKED_"))) return true;
    atual = "cause" in atual ? atual.cause : null;
  }
  return false;
}

export async function repetirTransacao<T>(executar: () => Promise<T>): Promise<T> {
  for (let tentativa = 0; ; tentativa++) {
    try { return await executar(); }
    catch (erro) {
      if (!ocupado(erro)) throw erro;
      if (tentativa >= 5) throw new BancoOcupado("Banco temporariamente ocupado.");
      await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** tentativa));
    }
  }
}
