import type { openDatabase } from "@gestao-campeira/db";

type Cliente = Awaited<ReturnType<typeof openDatabase>>["client"];
/** Muito mais do que uma nuvem anota entre duas cópias, e ainda longe do limite do número inteiro em JavaScript. */
export const FOLGA_DO_DIARIO = 1_000_000;

/**
 * O Hub lê o diário de pré-filas e pagamentos a partir do último número que já aplicou. Depois de voltar de uma cópia, a nuvem repetiria números que ele
 * já leu com outro conteúdo, e ele pularia pagamentos novos. A numeração segue bem à frente do que qualquer Hub possa ter lido.
 */
export async function adiantarDiario(cliente: Cliente): Promise<void> {
  await cliente.batch([
    "INSERT INTO sqlite_sequence (name, seq) SELECT 'entradas_hub', 0 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'entradas_hub')",
    { sql: "UPDATE sqlite_sequence SET seq = seq + ? WHERE name = 'entradas_hub'", args: [FOLGA_DO_DIARIO] },
  ], "write");
}
