import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { metodoPagamentoSchema } from "@gestao-campeira/contracts";
import { openDatabase, rodeios, sessoes_caixa, tenants, transacoes_financeiras, usuarios } from "@gestao-campeira/db";
import { ErroDeSessao } from "../auth/sessao.js";
import type { exigirSessao } from "../auth/sessao.js";

type Leitor = Pick<Awaited<ReturnType<typeof openDatabase>>["db"], "select">;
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

/** O turno do próprio operador; o tesoureiro vê o de todos. */
export async function lerTurno(banco: Leitor, sessao: Awaited<ReturnType<typeof exigirSessao>>, rodeioId: string, id: string) {
  const [linha] = await banco.select({ turno: sessoes_caixa, operador: usuarios.nome, evento: rodeios.nome, entidade: tenants.nome_entidade }).from(sessoes_caixa)
    .innerJoin(usuarios, eq(usuarios.id, sessoes_caixa.operador_id)).innerJoin(rodeios, eq(rodeios.id, sessoes_caixa.rodeio_id)).innerJoin(tenants, eq(tenants.id, sessoes_caixa.tenant_id))
    .where(and(eq(sessoes_caixa.id, id), eq(sessoes_caixa.tenant_id, sessao.tenantId), eq(sessoes_caixa.rodeio_id, rodeioId)));
  if (!linha) throw new ErroDeSessao(404, "Turno de caixa não encontrado.");
  const { turno, ...identificacao } = linha;
  if (sessao.papel === "SECRETARIA" && sessao.actorId !== turno.operador_id) throw new ErroDeSessao(403, "Este turno pertence a outro operador.");
  const lancamentos = await banco.select().from(transacoes_financeiras).where(and(
    eq(transacoes_financeiras.tenant_id, sessao.tenantId), eq(transacoes_financeiras.rodeio_id, rodeioId),
    eq(transacoes_financeiras.sessao_caixa_id, turno.id), eq(transacoes_financeiras.status, "PAGO"),
  ));
  return { turno, identificacao, conferencia: conferirTurno(turno, lancamentos) };
}
