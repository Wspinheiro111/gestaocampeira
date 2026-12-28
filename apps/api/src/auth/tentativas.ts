/*
 * Seis dígitos se adivinham com paciência, e trocar de endereço escapa do limite por endereço. Aqui contam os erros, não os acertos, por quem está tentando.
 * O limite nunca atinge quem já entrou; os aparelhos novos dividem a contagem do rodeio. Fica na memória: o computador que reinicia começa do zero.
 */
const JANELA_MS = 15 * 60_000;
const ERROS_NA_JANELA = 30;
const porBanco = new WeakMap<object, Map<string, { em: number }[]>>();

export class ErroDePin extends Error {
  readonly statusCode = 429;
  constructor(readonly esperaSegundos: number, saida: string) {
    const minutos = Math.ceil(esperaSegundos / 60);
    super(`Foram muitos PINs errados. Espere ${minutos === 1 ? "um minuto" : `${minutos} minutos`} e tente de novo, ou ${saida}`);
  }
}

/** `chave` diz de quem é a tentativa e `saida`, o que fazer sem esperar. A tentativa é contada antes da conferência, que é lenta: pedidos ao mesmo tempo não passam juntos do limite. */
export async function tentarPin(banco: object, chave: string, saida: string, conferir: () => Promise<boolean>): Promise<boolean> {
  const contagens = porBanco.get(banco) ?? new Map<string, { em: number }[]>();
  porBanco.set(banco, contagens);
  const agora = Date.now(), erros = (contagens.get(chave) ?? []).filter(({ em }) => em > agora - JANELA_MS), [primeiro] = erros;
  if (primeiro && erros.length >= ERROS_NA_JANELA) throw new ErroDePin(Math.ceil((primeiro.em + JANELA_MS - agora) / 1000), saida);
  const tentativa = { em: agora };
  contagens.set(chave, [...erros, tentativa]);
  let errou = false;
  try {
    errou = !await conferir();
    return !errou;
  } finally {
    // Só o erro fica na conta. Uma falha nossa no meio da conferência não é culpa de quem digitou.
    if (!errou) {
      const restantes = (contagens.get(chave) ?? []).filter((item) => item !== tentativa);
      if (restantes.length) contagens.set(chave, restantes); else contagens.delete(chave);
    }
  }
}
