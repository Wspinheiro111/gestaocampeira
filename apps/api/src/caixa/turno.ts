import { z } from "zod";
import { metodoPagamentoSchema } from "@gestao-campeira/contracts";
import type { sessoes_caixa, transacoes_financeiras } from "@gestao-campeira/db";

type Turno = Pick<typeof sessoes_caixa.$inferSelect, "saldo_inicial_centavos" | "saldo_declarado_fechamento_centavos">;
type Lancamento = Pick<typeof transacoes_financeiras.$inferSelect, "tipo" | "metodo" | "valor_bruto_centavos">;
const SAIDAS: readonly string[] = ["PREMIO_PAGO", "ESTORNO", "CREDITO_CHUVA"];

/** Conferência da gaveta: só o dinheiro em espécie entra no esperado. Recebe os lançamentos pagos do próprio turno. */
export function conferirTurno(turno: Turno, lancamentos: readonly Lancamento[]) {
  const totais: Record<z.infer<typeof metodoPagamentoSchema>, bigint> = { DINHEIRO: 0n, PIX: 0n, CARTAO_CREDITO: 0n, CARTAO_DEBITO: 0n, CREDITO: 0n };
  for (const { tipo, metodo, valor_bruto_centavos } of lancamentos) totais[metodoPagamentoSchema.parse(metodo)] += BigInt(valor_bruto_centavos) * (SAIDAS.includes(tipo) ? -1n : 1n);
  const inteiroSeguro = (valor: bigint) => {
    const numero = Number(valor);
    if (!Number.isSafeInteger(numero)) throw new RangeError("Total do caixa excede o limite suportado.");
    return numero;
  };
  const esperado = BigInt(turno.saldo_inicial_centavos) + totais.DINHEIRO, declarado = turno.saldo_declarado_fechamento_centavos;
  return {
    totais_centavos: { DINHEIRO: inteiroSeguro(totais.DINHEIRO), PIX: inteiroSeguro(totais.PIX), CARTAO_CREDITO: inteiroSeguro(totais.CARTAO_CREDITO), CARTAO_DEBITO: inteiroSeguro(totais.CARTAO_DEBITO), CREDITO: inteiroSeguro(totais.CREDITO) },
    esperado_centavos: inteiroSeguro(esperado), declarado_centavos: declarado, diferenca_centavos: declarado === null ? null : inteiroSeguro(BigInt(declarado) - esperado),
  };
}
