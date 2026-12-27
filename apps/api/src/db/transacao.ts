import { bancoOcupado } from "@gestao-campeira/db";

// SQLITE_BUSY pode ocorrer quando uma transação de leitura tenta escrever após outra confirmação.
// O recibo idempotente é consultado novamente em cada tentativa, dentro da nova transação.
export class BancoOcupado extends Error { readonly code = "SQLITE_BUSY"; }

export async function repetirTransacao<T>(executar: () => Promise<T>): Promise<T> {
  for (let tentativa = 0; ; tentativa++) {
    try { return await executar(); }
    catch (erro) {
      if (!bancoOcupado(erro)) throw erro;
      if (tentativa >= 5) throw new BancoOcupado("Banco temporariamente ocupado.");
      await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** tentativa));
    }
  }
}
