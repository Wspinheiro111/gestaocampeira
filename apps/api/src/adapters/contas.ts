import type { IncomingHttpHeaders } from "node:http";
import type { ContaRecebimento, DadosConta, ParteConta } from "@gestao-campeira/contracts";

/** `referencia` é a nossa linha da conta: entra no endereço que o provedor chama quando a situação muda. */
export type PedidoConta = { referencia: string; nome: string; cnpj: string; dados: DadosConta; /** Contas deste CTG que o provedor já encerrou e que não servem mais. */ encerradas: readonly string[] };
export type ContaNoProvedor = { conta_externa_id: string; carteira: string; email: string; /** Já existia no provedor para este CNPJ; ninguém pediu a abertura agora. */ ja_existia: boolean };
export type AvisoConta = {
  evento_id: string; tipo: string; conta_externa_id: string; /** Relógio do provedor. Só serve para saber qual aviso é mais novo. */ avisada_em: string;
  situacao: ContaRecebimento["situacao"] | null; dados_comerciais: ParteConta | null; conta_bancaria: ParteConta | null; documentos: ParteConta | null;
  /** Ausente quando o aviso não fala do assunto; nulo quando ele encerra o assunto. */
  confirmacao_anual?: ContaRecebimento["confirmacao_anual"]; encerra_em?: string | null;
};

export interface ContasAdapter {
  /** Procura antes de abrir: a resposta anterior pode ter se perdido. */
  abrir(pedido: PedidoConta): Promise<ContaNoProvedor>;
  lerAviso(referencia: string, cabecalhos: IncomingHttpHeaders, corpo: Buffer): AvisoConta;
}
