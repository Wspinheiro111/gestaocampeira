import { ACORDO_ENTIDADE, buscarCtgSchema, entidadeCadastroSchema, patraoCadastroSchema } from "@gestao-campeira/contracts";
import type { CtgEncontrado, EntidadeCadastro, EntidadeGravada, LinkAcesso, PessoaEntidade, RegistroEntidade } from "@gestao-campeira/contracts";
import { z } from "zod";
import { reais } from "./balcao-secretaria";
import { conferir, decimal, dinheiro, flag, slugDoNome, textoDecimal, textoDeCentavos } from "./cadastro";

type Modelo = EntidadeCadastro["modelo_cobranca_padrao"];
export const COBRANCAS: readonly { valor: Modelo; nome: string; texto: string }[] = [
  { valor: "SPLIT_COM_PISO", nome: "Taxa por inscrição, com mínimo por evento", texto: "Uma parte de cada inscrição paga pela internet. Se não chegar ao mínimo, a diferença entra no fechamento." },
  { valor: "PACOTE_EVENTO", nome: "Pacote por evento", texto: "Valor combinado à parte. Nada é descontado das inscrições." },
  { valor: "CORTESIA", nome: "Cortesia", texto: "Sem cobrança da plataforma, para demonstração e parceria." },
];

export type FormularioEntidade = { nome: string; slug: string; cnpj: string; regiao: string; cidade: string; uf: string; modelo: Modelo; taxa: string; piso: string; repassar: boolean };
export type FormularioPatrao = { nome: string; email: string };
export type FormularioNovaEntidade = FormularioEntidade & { patrao_nome: string; patrao_email: string };

export const mostrarCnpj = (cnpj: string) => cnpj.replace(/^(.{2})(.{3})(.{3})(.{4})(.{2})$/, "$1.$2.$3/$4-$5");
/** Os valores iniciais são os do contrato de adesão: 4% por inscrição, mínimo de R$ 400,00, taxa paga pelo competidor. */
export const entidadeNova = (): FormularioNovaEntidade => ({ nome: "", slug: "", cnpj: "", regiao: "", cidade: "", uf: "RS", modelo: "SPLIT_COM_PISO", taxa: "4", piso: "400,00", repassar: true, patrao_nome: "", patrao_email: "" });
export const formularioDaEntidade = (gravada: EntidadeGravada): FormularioEntidade => ({
  nome: gravada.nome_entidade, slug: gravada.slug, cnpj: gravada.cnpj ? mostrarCnpj(gravada.cnpj) : "", regiao: gravada.regiao_tradicionalista ?? "", cidade: gravada.cidade, uf: gravada.uf,
  modelo: gravada.modelo_cobranca_padrao, taxa: textoDecimal(gravada.taxa_split_padrao_bps / 100), piso: textoDeCentavos(gravada.piso_minimo_rodeio_centavos), repassar: gravada.repassar_taxa_competidor === 1,
});
const montar = ({ nome, slug, cnpj, regiao, cidade, uf, modelo, taxa, piso, repassar }: FormularioEntidade) => ({
  nome_entidade: nome, slug, cnpj: cnpj.trim() || null, regiao_tradicionalista: regiao.trim() || null, cidade, uf,
  modelo_cobranca_padrao: modelo, piso_minimo_rodeio_centavos: dinheiro(piso), taxa_split_padrao_bps: Math.round(decimal(taxa) * 100), repassar_taxa_competidor: flag(repassar),
});
export const lerEntidade = (formulario: FormularioEntidade) => conferir(entidadeCadastroSchema, montar(formulario));
const novaEntidadeSchema = z.object({ entidade: entidadeCadastroSchema, patrao: patraoCadastroSchema });
export const lerNovaEntidade = ({ patrao_nome, patrao_email, ...entidade }: FormularioNovaEntidade) => conferir(novaEntidadeSchema, { entidade: montar(entidade), patrao: { nome: patrao_nome, email: patrao_email } });
/** O acordo e os identificadores valem para os dois lados: mudar pede explicação. */
export const entidadeExigeMotivo = (atual: EntidadeGravada, nova: EntidadeCadastro) => ACORDO_ENTIDADE.some((chave) => atual[chave] !== nova[chave]);
export const lerPatrao = (formulario: FormularioPatrao) => conferir(patraoCadastroSchema, formulario);

/** Exemplo do que a taxa representa, para conferir se o número digitado é o combinado. */
export function exemploDaTaxa(taxa: string): string {
  const fracao = decimal(taxa);
  return Number.isNaN(fracao) ? "" : `Numa inscrição de R$ 100,00, a plataforma fica com ${reais(Math.round(fracao * 100))}.`;
}
export type SituacaoPatrao = { texto: string; ok: boolean };
export function situacaoDoPatrao({ ativo, tem_senha, link_ate }: Pick<PessoaEntidade, "ativo" | "tem_senha" | "link_ate">, quando: (instante: string) => string): SituacaoPatrao {
  if (!ativo) return { texto: "Sem acesso", ok: false };
  if (tem_senha) return { texto: "Com senha", ok: true };
  return { texto: link_ate ? `Convite aberto até ${quando(link_ate)}` : "Sem senha e sem convite aberto", ok: false };
}

/** Mensagem pronta para mandar com o link. O nome vai no começo para quem recebe saber que é com ele. */
export function convite({ tipo }: Pick<LinkAcesso, "tipo">, nome: string, url: string, ate: string): string {
  return `${nome}, ${tipo === "CONVITE" ? "este é o seu acesso ao GestãoCampeira. Abra o endereço e crie a sua senha" : "este é o endereço para criar uma senha nova no GestãoCampeira"}. Ele serve uma vez só e vale até ${ate}.\n\n${url}`;
}
const ORIGENS: Record<RegistroEntidade["origem"], string> = { ADMINISTRACAO: "administração do sistema", ENTIDADE: "patronagem", PROPRIA_PESSOA: "a própria pessoa", COMANDO: "comando no servidor", PROVEDOR: "aviso do provedor de pagamento" };
const deOnde = ({ origem, acao }: Pick<RegistroEntidade, "origem" | "acao">) => acao === "LACADORES_SEM_AUTORIZACAO" ? "resposta do GestãoCTG" : ORIGENS[origem];
export const quemRegistrou = ({ por, ...registro }: Pick<RegistroEntidade, "por" | "origem" | "acao">) => por ? `${por} (${deOnde(registro)})` : deOnde(registro).replace(/^./, (letra) => letra.toUpperCase());

/** Um campo só para achar o CTG no GestãoCTG: o que tem arroba é e-mail, o resto é CNPJ. */
export const lerBuscaCtg = (texto: string) => buscarCtgSchema.safeParse(texto.includes("@") ? { email: texto } : { cnpj: texto }).data ?? null;
/** O que veio do GestãoCTG entra no formulário para ser conferido. O que falta lá fica como estava; com mais de um patrão, quem cadastra escolhe. */
export function preencherDoCtg({ nome, cnpj, cidade, uf, patroes }: CtgEncontrado): Partial<FormularioNovaEntidade> {
  const [patrao, ...outros] = patroes;
  return { nome, slug: slugDoNome(nome), ...(cnpj ? { cnpj: mostrarCnpj(cnpj) } : {}), ...(cidade ? { cidade } : {}), ...(uf ? { uf } : {}), ...(patrao && outros.length === 0 ? preencherPatrao(patrao) : {}) };
}
export const preencherPatrao = ({ nome, email }: CtgEncontrado["patroes"][number]) => ({ patrao_nome: nome, patrao_email: email ?? "" });
