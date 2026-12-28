import { eq, inArray } from "drizzle-orm";
import { TERMO_RESPONSAVEL } from "@gestao-campeira/contracts";
import { cobrancas_online, inscricao_membros, inscricoes, transacoes_financeiras } from "@gestao-campeira/db";
import { hojeEmBrasilia } from "../rodeios/mutacao.js";
import { mesmoPrimeiroNome } from "./cadastro-balcao.js";
import { tiraDeRegra } from "./elegibilidade.js";
import { ErroInscricao, localizarPorCpf, reconciliarCadastro } from "./equipe.js";
import type { CadastroConferido, Competidor, Membro, Transacao } from "./equipe.js";

const SEM_PAGAMENTO: readonly string[] = ["PENDENTE", "CANCELADO"];

/** Aceite do responsável dado pela internet: a hora é a do servidor e a versão tem de ser a do termo que está no ar. O relógio do aparelho não prova nada. */
export function registrarAceiteDoResponsavel(membros: readonly Membro[], agora: string): Membro[] {
  return membros.map((membro) => {
    if (!membro.consentimento) return membro;
    if (membro.consentimento.consentimento_lgpd_versao !== TERMO_RESPONSAVEL.versao) throw new ErroInscricao(409, "A autorização do responsável foi atualizada. Leia e aceite a versão atual.");
    return { ...membro, consentimento: { ...membro.consentimento, consentimento_lgpd_em: agora } };
  });
}

/**
 * Cadastro que só existe por causa de inscrição online que ninguém pagou e que já venceu. Ninguém conferiu aqueles dados, nem o dinheiro, nem a secretaria.
 * Basta uma inscrição paga em parte, do balcão, com check-in ou com a primeira cobrança ainda no prazo para o cadastro valer.
 */
async function semConfirmacao(tx: Transacao, competidorId: string, agora: string): Promise<boolean> {
  const equipes = await tx.select({ id: inscricoes.id, codigo: inscricoes.codigo_formacao, status: inscricoes.status_pagamento, pago: inscricoes.valor_pago_centavos, checkin: inscricoes.check_in_cancha_em })
    .from(inscricao_membros).innerJoin(inscricoes, eq(inscricoes.id, inscricao_membros.inscricao_id)).where(eq(inscricao_membros.competidor_id, competidorId));
  if (!equipes.length || equipes.some(({ codigo, status, pago, checkin }) => !codigo.startsWith("ON-") || !SEM_PAGAMENTO.includes(status) || pago > 0 || checkin !== null)) return false;
  const lancamentos = await tx.select({ inscricao_id: transacoes_financeiras.inscricao_id, status: transacoes_financeiras.status, vence_em: cobrancas_online.vence_em })
    .from(transacoes_financeiras).leftJoin(cobrancas_online, eq(cobrancas_online.transacao_id, transacoes_financeiras.id)).where(inArray(transacoes_financeiras.inscricao_id, equipes.map(({ id }) => id)));
  const hoje = hojeEmBrasilia(agora);
  return lancamentos.every(({ status }) => SEM_PAGAMENTO.includes(status))
    && equipes.every(({ id }) => lancamentos.some(({ inscricao_id, vence_em }) => inscricao_id === id && vence_em !== null && vence_em < hoje));
}

/** O responsável já autorizou esta pessoa em alguma inscrição. O registro é a prova desse aceite: um formulário aberto a qualquer um não o apaga. */
const temAutorizacao = ({ responsavel_legal_cpf, consentimento_lgpd_em }: Competidor) => responsavel_legal_cpf !== null || consentimento_lgpd_em !== null;

/**
 * No balcão, quem está na frente da pessoa decide a divergência. No portal não há quem decida: primeiro nome diferente do registrado também recusa,
 * porque costuma ser CPF digitado errado, que inscreveria outra pessoa. A resposta é a de um dado inválido: o portal não confirma o que existe no cadastro de um CPF.
 * Trocado ou só completado, o cadastro novo ainda tem de servir às inscrições que a pessoa já tem: um Pix antigo pode cair depois.
 */
async function reconciliarNoPortal(tx: Transacao, existente: Competidor | undefined, membro: Membro, agora: string): Promise<CadastroConferido> {
  const cadastro = reconciliarCadastro(existente, membro, agora);
  const resolver = async (): Promise<CadastroConferido | null> => {
    if (!("conflitos" in cadastro) && (!existente || mesmoPrimeiroNome(existente.nome, membro.nome))) return cadastro;
    const novo = reconciliarCadastro(undefined, membro, agora);
    if (!existente || "conflitos" in novo || temAutorizacao(existente) || !await semConfirmacao(tx, existente.id, agora)) return null;
    // O pedido de esconder o nome em público continua valendo; retirar a máscara exige decisão de quem cuida do cadastro.
    return { situacao: "COMPLETADO", competidor: { ...novo.competidor, id: existente.id, created_at: existente.created_at, mascarar_nome_publico: Math.max(existente.mascarar_nome_publico, novo.competidor.mascarar_nome_publico) } };
  };
  const resolvido = await resolver();
  if (!resolvido || (existente && resolvido.situacao === "COMPLETADO" && await tiraDeRegra(tx, existente, resolvido.competidor))) {
    throw new ErroInscricao(422, "Confira o nome, o CPF e a idade de cada integrante e o consentimento do responsável. Se estiver tudo certo, procure a secretaria.");
  }
  return resolvido;
}

export async function cadastrosDoPortal(tx: Transacao, membros: readonly Membro[], agora: string): Promise<{ membro: Membro; cadastro: CadastroConferido }[]> {
  const cadastrados = await localizarPorCpf(tx, membros.map(({ cpf }) => cpf));
  const equipe: { membro: Membro; cadastro: CadastroConferido }[] = [];
  for (const membro of membros) equipe.push({ membro, cadastro: await reconciliarNoPortal(tx, cadastrados.get(membro.cpf), membro, agora) });
  return equipe;
}
