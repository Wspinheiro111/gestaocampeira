import { isDeepStrictEqual } from "node:util";
import { consentimentoLgpdSchema, generoSchema } from "@gestao-campeira/contracts";
import type { CampoCadastro, DecisaoCadastro } from "@gestao-campeira/contracts";
import { ErroInscricao, localizarPorCpf, reconciliarCadastro } from "./equipe.js";
import type { CadastroConferido, Competidor, Membro, Transacao } from "./equipe.js";

/** Compara textos digitados por pessoas diferentes: sem acento, caixa ou espaço sobrando. */
export const simplificarTexto = (texto: string): string => texto.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
const primeiroNome = (nome: string) => simplificarTexto(nome).split(" ")[0];
export const mesmoPrimeiroNome = (um: string, outro: string): boolean => primeiroNome(um) === primeiroNome(outro);

/** Os dados do responsável andam juntos: misturar nome de um e CPF de outro criaria um consentimento que ninguém deu. */
export const semResponsavel = { responsavel_legal_nome: null, responsavel_legal_cpf: null, responsavel_legal_telefone: null, consentimento_lgpd_em: null, consentimento_lgpd_versao: null } as const;
export function consentimentoDe(cadastro: Competidor): NonNullable<Membro["consentimento"]> | undefined {
  return consentimentoLgpdSchema.safeParse({
    responsavel_legal_nome: cadastro.responsavel_legal_nome, responsavel_legal_cpf: cadastro.responsavel_legal_cpf, responsavel_legal_telefone: cadastro.responsavel_legal_telefone ?? undefined,
    consentimento_lgpd_em: cadastro.consentimento_lgpd_em, consentimento_lgpd_versao: cadastro.consentimento_lgpd_versao, mascarar_nome_publico: cadastro.mascarar_nome_publico,
  }).data;
}

/** A equipe é conferida pelo cadastro que vai ficar gravado, não só pelo que a pessoa digitou agora. */
export function membroDoCadastro(cadastro: Competidor): Membro {
  return { cpf: cadastro.cpf, nome: cadastro.nome, data_nascimento: cadastro.data_nascimento ?? undefined, genero: generoSchema.safeParse(cadastro.genero).data,
    entidade_padrao_id: cadastro.entidade_padrao_id ?? undefined, consentimento: consentimentoDe(cadastro) };
}

export type CadastroBalcao = CadastroConferido & { membro: Membro; conferencia: { decisao: DecisaoCadastro; campos: CampoCadastro[] } | null };
export type CadastroPendente = { membro: Membro; competidor: Competidor; situacao: "CONFERIR"; conferir: CampoCadastro[] };

/** Campos em que o informado contradiz o registrado. O primeiro nome diferente costuma ser CPF digitado errado, que inscreveria outra pessoa. */
function conflitosDoCadastro(existente: Competidor, membro: Membro, agora: string): CampoCadastro[] {
  const inicial = reconciliarCadastro(existente, membro, agora);
  return [...(!mesmoPrimeiroNome(existente.nome, membro.nome) ? ["nome" as const] : []), ...("conflitos" in inicial ? inicial.conflitos : [])];
}

/** Completa o que estava em branco. Dos campos em conflito, troca só os de `usarInformado`; os outros ficam como estavam e voltam em `mantidos`. */
export function fundirCadastro(existente: Competidor, membro: Membro, usarInformado: readonly CampoCadastro[], agora: string): CadastroConferido & { mantidos: CampoCadastro[] } {
  const mantidos = conflitosDoCadastro(existente, membro, agora).filter((campo) => !usarInformado.includes(campo));
  const troca = (campo: CampoCadastro) => usarInformado.includes(campo);
  const mantem = (campo: CampoCadastro) => mantidos.includes(campo);
  const base: Competidor = { ...existente, ...(troca("nome") ? { nome: membro.nome } : {}), ...(troca("data_nascimento") && membro.data_nascimento ? { data_nascimento: null } : {}),
    ...(troca("genero") && membro.genero ? { genero: null } : {}), ...(troca("responsavel_legal") && membro.consentimento ? semResponsavel : {}) };
  const fundido = reconciliarCadastro(base, { ...membro, ...(mantem("data_nascimento") ? { data_nascimento: undefined } : {}),
    ...(mantem("genero") ? { genero: undefined } : {}), ...(mantem("responsavel_legal") ? { consentimento: undefined } : {}) }, agora);
  if ("conflitos" in fundido) throw new Error("A conferência do cadastro não resolveu a divergência.");
  // Manter o responsável já registrado não desfaz o pedido de esconder o nome em público.
  const competidor: Competidor = { ...fundido.competidor, updated_at: existente.updated_at, mascarar_nome_publico: membro.consentimento?.mascarar_nome_publico === 1 ? 1 : fundido.competidor.mascarar_nome_publico };
  const mudou = !isDeepStrictEqual(competidor, existente);
  return { situacao: mudou ? "COMPLETADO" : "IGUAL", competidor: mudou ? { ...competidor, updated_at: agora } : existente, mantidos };
}

/** No balcão, quem está na frente da pessoa decide a divergência. Sem decisão, nada é trocado nem ignorado em silêncio. */
function resolverCadastro(existente: Competidor | undefined, membro: Membro, decisao: DecisaoCadastro | undefined, agora: string): CadastroBalcao | CadastroPendente {
  if (!existente) {
    const novo = reconciliarCadastro(undefined, membro, agora);
    if ("conflitos" in novo) throw new Error("Cadastro novo não tem com o que divergir.");
    return { ...novo, membro, conferencia: null };
  }
  const conferir = conflitosDoCadastro(existente, membro, agora);
  if (conferir.length && !decisao) return { membro, competidor: existente, situacao: "CONFERIR", conferir };
  const { competidor, situacao } = fundirCadastro(existente, membro, decisao === "USAR_INFORMADO" ? conferir : [], agora);
  return { competidor, situacao, membro, conferencia: conferir.length && decisao ? { decisao, campos: conferir } : null };
}

export async function resolverEquipe(tx: Transacao, membros: readonly Membro[], conferencias: readonly { cpf: string; decisao: DecisaoCadastro }[], agora: string): Promise<(CadastroBalcao | CadastroPendente)[]> {
  if (new Set(membros.map(({ cpf }) => cpf)).size !== membros.length) throw new ErroInscricao(422, "O mesmo CPF aparece mais de uma vez na equipe.");
  const cadastrados = await localizarPorCpf(tx, membros.map(({ cpf }) => cpf));
  const decisoes = new Map(conferencias.map(({ cpf, decisao }) => [cpf, decisao]));
  return membros.map((membro) => resolverCadastro(cadastrados.get(membro.cpf), membro, decisoes.get(membro.cpf), agora));
}
