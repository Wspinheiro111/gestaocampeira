import { createHmac } from "node:crypto";
import { z } from "zod";
import type { DadosConta, ParteConta } from "@gestao-campeira/contracts";
import type { ChamarAsaas } from "./asaas-chamada.js";
import { conferirTokenAsaas } from "./asaas.js";
import type { ContasAdapter } from "./contas.js";
import { AvisoIlegivel, FalhaProvedor } from "./pagamento.js";

type Configuracao = { chamar: ChamarAsaas; apiPublica: string; emailAvisos: string; tokenWebhook: string };

const TIPOS: Readonly<Record<DadosConta["tipo_empresa"], string>> = { ASSOCIACAO: "ASSOCIATION", LIMITADA: "LIMITED", INDIVIDUAL: "INDIVIDUAL", MEI: "MEI" };
const PARTES: Readonly<Record<string, ParteConta>> = { PENDING: "PENDENTE", AWAITING_APPROVAL: "EM_ANALISE", APPROVED: "APROVADA", REJECTED: "RECUSADA" };
const RESULTADOS = ["APPROVED", "AWAITING_APPROVAL", "PENDING", "REJECTED"];
const EVENTOS = [
  ...["BANK_ACCOUNT_INFO", "COMMERCIAL_INFO", "DOCUMENT", "GENERAL_APPROVAL"].flatMap((assunto) => RESULTADOS.map((resultado) => `ACCOUNT_STATUS_${assunto}_${resultado}`)),
  "ACCOUNT_STATUS_COMMERCIAL_INFO_EXPIRING_SOON", "ACCOUNT_STATUS_COMMERCIAL_INFO_EXPIRED", "ACCOUNT_STATUS_DISABLE_SCHEDULED", "ACCOUNT_STATUS_DISABLE_SCHEDULE_CANCELLED", "ACCOUNT_STATUS_DISABLED",
];
const idSchema = z.string().trim().min(1).max(200);
const contaSchema = z.object({ id: idSchema, walletId: z.string().trim().toLowerCase().pipe(z.guid()), email: z.string().trim().max(320) });
const listaSchema = z.object({ data: z.array(contaSchema.extend({ cpfCnpj: z.string() })) });
/** Um valor novo no vocabulário deles não pode travar a fila de avisos: vale como "não informado". */
const parteSchema = z.string().nullish().transform((valor) => PARTES[valor ?? ""] ?? null);
const avisoSchema = z.object({
  id: idSchema, event: z.string().trim().min(1).max(120), dateCreated: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/), account: z.object({ id: idSchema }),
  accountStatus: z.object({ commercialInfo: parteSchema, bankAccountInfo: parteSchema, documentation: parteSchema, general: parteSchema }).nullish(),
  additionalInfo: z.object({ scheduledDate: z.string().nullish(), disableDate: z.string().nullish() }).nullish(),
});

const semPontuacao = (cnpj: string) => cnpj.toUpperCase().replace(/[^0-9A-Z]/g, "");
const dia = (texto: string | null | undefined) => z.iso.date().safeParse(texto?.slice(0, 10)).data ?? null;
/** Data e hora de Brasília, no formato que o Asaas usa. */
const emBrasilia = (instante: number) => new Date(instante - 3 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");

/** Cada conta tem o próprio token: quem descobrir um não consegue falar pela conta de outro CTG. */
export const tokenDaConta = (segredo: string, referencia: string) => createHmac("sha256", segredo).update(`conta-recebimento:${referencia}`).digest("hex");

export function criarContasAsaas({ chamar, apiPublica, emailAvisos, tokenWebhook }: Configuracao): ContasAdapter {
  return {
    async abrir({ referencia, nome, cnpj, dados, encerradas }) {
      const { data } = await chamar(listaSchema, `accounts?${new URLSearchParams({ cpfCnpj: cnpj, limit: "100" })}`);
      // Se o filtro deles falhar, a lista traz contas de outros CTGs: o CNPJ é conferido aqui antes de virar destino de dinheiro.
      const existentes = data.filter((conta) => semPontuacao(conta.cpfCnpj) === semPontuacao(cnpj) && !encerradas.includes(conta.id));
      if (existentes.length > 1) throw new FalhaProvedor("Asaas tem mais de uma conta aberta para o mesmo CNPJ.");
      const [existente] = existentes;
      if (existente) return { conta_externa_id: existente.id, carteira: existente.walletId, email: existente.email, ja_existia: true };
      const criada = await chamar(contaSchema, "accounts", {
        name: nome, email: dados.email, cpfCnpj: cnpj, companyType: TIPOS[dados.tipo_empresa], mobilePhone: dados.celular, incomeValue: Number((dados.faturamento_mensal_centavos / 100).toFixed(2)),
        address: dados.endereco, addressNumber: dados.numero, ...(dados.complemento ? { complement: dados.complemento } : {}), province: dados.bairro, postalCode: dados.cep,
        webhooks: [{
          name: "GestaoCampeira: situacao da conta", url: `${apiPublica}/api/v1/financeiro/webhooks/asaas/contas/${referencia}`, email: emailAvisos, enabled: true, interrupted: false, apiVersion: 3,
          authToken: tokenDaConta(tokenWebhook, referencia), sendType: "SEQUENTIALLY", events: EVENTOS,
        }],
        // O Asaas sempre devolve uma chave de acesso à conta do CTG. Este sistema não precisa dela: nasce só para leitura, vence em um dia e é descartada aqui.
        accessTokenConfig: { name: "GestaoCampeira, sem uso", expirationDate: emBrasilia(Date.now() + 86_400_000), permissions: [{ name: "ACCOUNT_INFO", scope: "READ" }] },
      });
      return { conta_externa_id: criada.id, carteira: criada.walletId, email: criada.email, ja_existia: false };
    },
    lerAviso(referencia, cabecalhos, corpo) {
      conferirTokenAsaas(cabecalhos, tokenDaConta(tokenWebhook, referencia));
      let conteudo: unknown;
      try { conteudo = JSON.parse(corpo.toString("utf8")); } catch { throw new AvisoIlegivel(); }
      const lido = avisoSchema.safeParse(conteudo);
      if (!lido.success) throw new AvisoIlegivel();
      const { id, event, dateCreated, account, accountStatus, additionalInfo } = lido.data;
      return {
        evento_id: id, tipo: event, conta_externa_id: account.id, avisada_em: dateCreated,
        situacao: event === "ACCOUNT_STATUS_DISABLED" ? "ENCERRADA" : accountStatus?.general ?? null,
        dados_comerciais: accountStatus?.commercialInfo ?? null, conta_bancaria: accountStatus?.bankAccountInfo ?? null, documentos: accountStatus?.documentation ?? null,
        ...(event === "ACCOUNT_STATUS_COMMERCIAL_INFO_EXPIRING_SOON" ? { confirmacao_anual: "VENCENDO" } : event === "ACCOUNT_STATUS_COMMERCIAL_INFO_EXPIRED" ? { confirmacao_anual: "VENCIDA" }
          : event === "ACCOUNT_STATUS_COMMERCIAL_INFO_APPROVED" ? { confirmacao_anual: null } : {}),
        ...(event === "ACCOUNT_STATUS_DISABLE_SCHEDULED" ? { encerra_em: dia(additionalInfo?.scheduledDate) } : event === "ACCOUNT_STATUS_DISABLED" ? { encerra_em: dia(additionalInfo?.disableDate) }
          : event === "ACCOUNT_STATUS_DISABLE_SCHEDULE_CANCELLED" ? { encerra_em: null } : {}),
      };
    },
  };
}
