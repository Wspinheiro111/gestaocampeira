import { abrirContaSchema, informarCarteiraSchema, ligarMercadoPagoSchema, PLATAFORMA_TESTE_CENTAVOS, testarRecebimentoSchema } from "@gestao-campeira/contracts";
import type { CobrancaTeste, ContaRecebimento, DadosConta, ParteConta, ProvedorConta, Recebimento } from "@gestao-campeira/contracts";
import { dataBrasileira, reais } from "./balcao-secretaria";
import { conferir, dinheiro } from "./cadastro";
import { quando } from "./painel";

export const NOME: Readonly<Record<ProvedorConta, string>> = { ASAAS: "Asaas", MERCADO_PAGO: "Mercado Pago" };
export const PAINEIS: Readonly<Record<ProvedorConta, string>> = { ASAAS: "https://www.asaas.com/login", MERCADO_PAGO: "https://www.mercadopago.com.br/home" };
export const ENDERECOS_ASAAS = {
  termos: "https://central.ajuda.asaas.com/hc/pt-br/articles/32096847160859-Termos-e-Condi%C3%A7%C3%B5es-de-Uso",
  privacidade: "https://central.ajuda.asaas.com/hc/pt-br/articles/32098003163035-Pol%C3%ADtica-de-Privacidade",
} as const;
export const TIPOS: readonly (readonly [DadosConta["tipo_empresa"], string])[] = [["ASSOCIACAO", "Associação sem fins lucrativos"], ["LIMITADA", "Empresa limitada (LTDA)"], ["INDIVIDUAL", "Empresa individual"], ["MEI", "MEI"]];

export type FormularioConta = { tipo: DadosConta["tipo_empresa"]; email: string; celular: string; faturamento: string; cep: string; endereco: string; numero: string; complemento: string; bairro: string; aceite: boolean; senha: string };
/** O e-mail do pedido que não terminou volta preenchido. O resto não fica guardado neste sistema. */
export const contaNova = (conta: ContaRecebimento | null): FormularioConta => ({ tipo: "ASSOCIACAO", email: conta?.pedido === "PRONTA" ? "" : conta?.email ?? "", celular: "", faturamento: "", cep: "", endereco: "", numero: "", complemento: "", bairro: "", aceite: false, senha: "" });
const aberturaSchema = abrirContaSchema.omit({ client_mutation_id: true, motivo: true }), carteiraSchema = informarCarteiraSchema.omit({ client_mutation_id: true, motivo: true });
export const lerAbertura = ({ tipo, faturamento, complemento, aceite, senha, ...dados }: FormularioConta) => conferir(aberturaSchema, { conta: { ...dados, tipo_empresa: tipo, faturamento_mensal_centavos: dinheiro(faturamento), complemento: complemento.trim() || null }, aceite, senha });
export type FormularioCarteira = { carteira: string; senha: string };
export const lerCarteira = (formulario: FormularioCarteira) => conferir(carteiraSchema, formulario);
const ligarSchema = ligarMercadoPagoSchema.omit({ client_mutation_id: true, motivo: true }), testeSchema = testarRecebimentoSchema.omit({ client_mutation_id: true }).required();
export const lerLigacao = (formulario: { senha: string }) => conferir(ligarSchema, formulario);
export const lerEmailDoTeste = (formulario: { email: string }) => conferir(testeSchema, formulario);

/** Conta aberta daqui só troca por outra que já exista, a não ser que o provedor a tenha encerrado. */
export const podeAbrir = (conta: ContaRecebimento | null) => !conta || conta.pedido !== "PRONTA" || conta.provedor !== "ASAAS" || conta.origem === "INFORMADA" || conta.situacao === "ENCERRADA";
/** O patrão tirou a autorização no Mercado Pago, ou ela venceu sem renovar: sem ela não há como cobrar em nome do CTG. */
export const caiuALigacao = ({ ligacao }: ContaRecebimento) => ligacao?.situacao === "RECONECTAR";
export const podeTestar = (conta: ContaRecebimento) => conta.pedido === "PRONTA" && !caiuALigacao(conta) && conta.situacao !== "ENCERRADA" && (conta.origem !== "ABERTA" || conta.situacao === "APROVADA");
/** Ainda há resposta do provedor a caminho: a tela pergunta mais vezes. */
export function ritmo({ conta, teste }: Recebimento): "AGORA" | "LOGO" | "NORMAL" {
  if (conta?.pedido === "CRIANDO" || teste?.status === "CRIANDO") return "AGORA";
  return teste?.status === "ABERTA" || (teste?.status === "PAGA" && teste.repasse === null) ? "LOGO" : "NORMAL";
}

export type Quadro = { titulo: string; texto: string; tom: "CERTO" | "ESPERA" | "FALHA" };
/** O que o patrão precisa saber primeiro: se o dinheiro já entra e, se não, o que falta e quem faz. */
export function quadroDaConta(conta: ContaRecebimento, recebe: boolean): Quadro {
  const { situacao, origem, confirmacao_anual, email, provedor } = conta, nome = NOME[provedor];
  if (caiuALigacao(conta)) return { tom: "FALHA", titulo: "O Mercado Pago não aceita mais a nossa cobrança", texto: "A autorização do CTG foi retirada ou venceu, e a inscrição pela internet parou de cobrar. Ligue a conta de novo para voltar." };
  if (situacao === "ENCERRADA") return { tom: "FALHA", titulo: `O ${nome} encerrou esta conta`, texto: "A inscrição pela internet parou de cobrar. Abra outra conta ou informe uma que o CTG já tenha." };
  if (confirmacao_anual === "VENCIDA") return { tom: "FALHA", titulo: "Os dados da conta venceram no Asaas", texto: "Entre no painel do Asaas e confirme os dados do CTG. Até lá, a inscrição pela internet não cobra. Se você já confirmou, faça uma cobrança de teste: quando o dinheiro cair na conta, a cobrança volta sozinha." };
  if (recebe) return { tom: "CERTO", titulo: "O CTG já recebe pela internet", texto: `A parte do CTG em cada inscrição paga online vai direto para esta conta do ${nome}.` };
  if (situacao === "RECUSADA") return { tom: "FALHA", titulo: "O Asaas recusou a conta", texto: "Entre no painel do Asaas para ver o motivo e mandar de novo o que faltou. Esta tela muda sozinha quando ele aprovar." };
  if (origem === "ABERTA") return { tom: "ESPERA", titulo: "Falta o Asaas aprovar a conta", texto: `O Asaas mandou um e-mail${email ? ` para ${email}` : ""}. Abra o e-mail, crie a senha da conta e envie os documentos por lá. Esta tela acompanha a aprovação.` };
  return { tom: "ESPERA", titulo: "Falta provar que o dinheiro chega", texto: "Faça uma cobrança de teste e pague com o Pix do seu banco. Quando a parte do CTG cair nesta conta, a inscrição pela internet é liberada sozinha." };
}
const PARTE: Record<ParteConta, string> = { PENDENTE: "falta enviar", EM_ANALISE: "em análise", APROVADA: "aprovado", RECUSADA: "recusado" };
export type Etapa = { nome: string; situacao: string; tom: Quadro["tom"] };
/** As partes que o Asaas analisa. Antes do primeiro aviso dele, não há o que mostrar. */
export function etapasDaConta({ dados_comerciais, conta_bancaria, documentos }: ContaRecebimento): Etapa[] {
  const partes = [["Dados do CTG", dados_comerciais], ["Conta bancária para saque", conta_bancaria], ["Documentos", documentos]] as const;
  if (partes.every(([, parte]) => parte === null)) return [];
  return partes.map(([nome, parte]) => ({ nome, situacao: parte ? PARTE[parte] : "sem aviso ainda", tom: parte === "APROVADA" ? "CERTO" : parte === "RECUSADA" ? "FALHA" : "ESPERA" }));
}
/** A renovação automática começa com 60 dias de folga: se a 45 do fim ela não aconteceu, o patrão precisa agir. */
const AVISO_LIGACAO_MS = 45 * 86_400_000;
/** Avisos que valem mesmo com a conta aprovada. */
export function lembretesDaConta({ situacao, confirmacao_anual, encerra_em, ligacao }: ContaRecebimento, agora = Date.now()): string[] {
  if (situacao === "ENCERRADA") return [];
  const religar = ligacao?.situacao === "VALIDA" && Date.parse(ligacao.valida_ate) - agora < AVISO_LIGACAO_MS;
  return [...(religar ? [`A autorização do Mercado Pago deveria ter se renovado sozinha e ainda não se renovou. Ligue a conta de novo até ${quando(ligacao.valida_ate)} para não parar de cobrar.`] : []),
    ...(confirmacao_anual === "VENCENDO" ? ["O Asaas pede que os dados do CTG sejam confirmados uma vez por ano, no painel dele, e o prazo está acabando. Se você já confirmou, pode desconsiderar."] : []),
    ...(encerra_em ? [`O Asaas marcou o encerramento desta conta para ${dataBrasileira(encerra_em)}. Fale com o Asaas ou ligue outra conta antes disso.`] : [])];
}

/** Com a cobrança neste estado, a tela oferece gerar outra. */
export const testeEncerrado = (teste: CobrancaTeste | null) => !teste || !["CRIANDO", "ABERTA"].includes(teste.status);
export function quadroDoTeste({ status, repasse, valor_centavos: valor, repasse_centavos: parte, liquido_centavos: liquido, vence_em, paga_em }: CobrancaTeste, provedor: ProvedorConta): Quadro {
  const nome = NOME[provedor], doMercadoPago = provedor === "MERCADO_PAGO";
  if (status === "CRIANDO") return { tom: "ESPERA", titulo: "Gerando o Pix…", texto: "Pode levar alguns segundos." };
  if (status === "FALHOU") return { tom: "FALHA", titulo: "O Pix de teste não saiu", texto: "Tente de novo. Nada foi cobrado." };
  if (status === "CANCELADA") return { tom: "FALHA", titulo: `O teste foi cancelado no ${nome}`, texto: "Gere outro quando quiser." };
  if (status === "VENCIDA") return { tom: "FALHA", titulo: "O Pix de teste venceu sem pagamento", texto: "Gere outro quando quiser." };
  if (status === "ABERTA") return { tom: "ESPERA", titulo: `Pague ${reais(valor)} pelo Pix abaixo`, texto: doMercadoPago ? `Vale até ${dataBrasileira(vence_em)}. O dinheiro cai na conta do CTG, menos a taxa do Mercado Pago e ${reais(PLATAFORMA_TESTE_CENTAVOS)} da plataforma, que serve para provar a divisão. Pague com outra conta: ninguém paga a si mesmo.` : `Vale até ${dataBrasileira(vence_em)}. Desse valor, ${reais(parte)} vão para a conta do CTG e o resto fica reservado para a taxa do Asaas.` };
  const pago = `Pago${paga_em ? ` em ${quando(paga_em)}` : ""}.`, taxa = liquido === null ? "" : ` O ${nome} ficou com ${reais(valor - liquido)} de taxa.`, chegou = doMercadoPago && liquido !== null ? liquido - PLATAFORMA_TESTE_CENTAVOS : parte;
  if (repasse === "RECUSADO" && doMercadoPago) return { tom: "FALHA", titulo: "O Pix foi pago, mas sem a divisão com a plataforma", texto: `${pago} O dinheiro ficou inteiro na conta do CTG. Avise a administração do sistema antes de vender pela internet.` };
  if (repasse === "RECUSADO") return { tom: "FALHA", titulo: "O Pix foi pago, mas a parte do CTG não chegou", texto: `${pago} O Asaas não aceitou repassar para esta conta. Avise a administração do sistema: conta que não foi aberta por aqui pode precisar de liberação dela no Asaas.` };
  if (repasse === "FEITO") return { tom: "CERTO", titulo: "O dinheiro chegou", texto: `${pago} ${reais(chegou)} foram para a conta do CTG.${taxa}` };
  return { tom: "ESPERA", titulo: "Pix pago, esperando o repasse", texto: `${pago} Falta o ${nome} confirmar que a parte do CTG caiu na conta.` };
}
/** Para a administração: o que foi reservado para a taxa e o que o provedor cobrou de verdade. */
export function taxaDoTeste({ valor_centavos: valor, repasse_centavos: parte, liquido_centavos: liquido }: CobrancaTeste, provedor: ProvedorConta): { texto: string; faltou: boolean } | null {
  if (liquido === null) return null;
  const doMercadoPago = provedor === "MERCADO_PAGO", prevista = valor - parte - (doMercadoPago ? PLATAFORMA_TESTE_CENTAVOS : 0), real = valor - liquido, faltou = real > prevista;
  return { faltou, texto: `Taxa do Pix no teste: ${reais(real)}. Reservado na configuração: ${reais(prevista)}.${faltou ? ` A diferença sai da parte ${doMercadoPago ? "do CTG" : "da plataforma"}: corrija a taxa configurada antes de vender.` : ""}` };
}

const SITUACAO: Record<ContaRecebimento["situacao"], string> = { PENDENTE: "esperando os documentos", EM_ANALISE: "em análise no Asaas", APROVADA: "aprovada", RECUSADA: "recusada pelo Asaas", ENCERRADA: "encerrada pelo Asaas" };
const ORIGEM: Record<ContaRecebimento["origem"], string> = { ABERTA: "Conta aberta pelo patrão, por este sistema", ENCONTRADA: "O Asaas já tinha uma conta deste CNPJ, e ela foi aproveitada", INFORMADA: "Conta que o CTG já tinha, informada pelo patrão", AUTORIZADA: "Conta do CTG no Mercado Pago, autorizada pelo patrão" };
/** A mesma conta, contada para quem administra o sistema e não mexe nela. */
export function resumoDaConta(conta: ContaRecebimento | null): string {
  if (!conta) return "O patrão ainda não ligou a conta do CTG. Ele faz isso no painel, em Meu CTG.";
  if (conta.pedido !== "PRONTA") return conta.pedido === "CRIANDO" ? "O patrão está abrindo a conta agora." : "O pedido de abertura não terminou. O patrão tenta de novo no painel, em Meu CTG.";
  const { origem, situacao, confirmacao_anual } = conta;
  if (caiuALigacao(conta)) return `${ORIGEM[origem]}: a autorização caiu e o patrão precisa ligar de novo.`;
  // Em conta que não nasceu aqui, o Asaas não avisa a situação: "esperando os documentos" seria invenção.
  return `${ORIGEM[origem]}: ${confirmacao_anual === "VENCIDA" ? "os dados venceram e o CTG precisa confirmar no Asaas" : origem !== "ABERTA" && situacao === "PENDENTE" ? "falta a cobrança de teste" : situacao === "ENCERRADA" ? `encerrada pelo ${NOME[conta.provedor]}` : SITUACAO[situacao]}.`;
}
/** No Mercado Pago não há aprovação a conferir: a prova é o Pix de teste. */
export const podeConfirmar = ({ situacao, confirmacao_anual, provedor }: ContaRecebimento) => provedor === "ASAAS" && situacao !== "ENCERRADA" && (situacao !== "APROVADA" || confirmacao_anual === "VENCIDA");

/** O que o Mercado Pago escreve no endereço de volta. Sem código ou sem o nosso pedido, não houve autorização. */
export function voltaDoMercadoPago(busca: Pick<URLSearchParams, "get">): { codigo: string; estado: string } | null {
  const codigo = busca.get("code")?.trim(), estado = busca.get("state")?.trim();
  return codigo && estado ? { codigo, estado } : null;
}
