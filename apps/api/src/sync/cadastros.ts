import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray } from "drizzle-orm";
import { v7 } from "uuid";
import { validarLgpdMenor } from "@gestao-campeira/contracts";
import { audit_logs, competidores, competidores_vinculos_hub, rodeios } from "@gestao-campeira/db";
import type { CadastroEvento } from "../inscricoes/balcao.js";
import { consentimentoDe, fundirCadastro, membroDoCadastro } from "../inscricoes/cadastro-balcao.js";
import type { Competidor, Transacao } from "../inscricoes/equipe.js";

/*
 * O cadastro de competidor é nacional e tem um CPF por pessoa, mas o Hub cadastra sem internet. A mesma pessoa pode nascer nos dois lados,
 * com identificadores e dados diferentes. A nuvem guarda um cadastro só, lembra qual identificador o Hub usa e nunca para a fila de eventos por isso.
 */
const idDeCompetidor = (chave: string) => /(^|_)competidor(_[a-z]+)*_id$/.test(chave);

function percorrer(valor: unknown, trocar: (id: string) => string): unknown {
  if (Array.isArray(valor)) return valor.map((item) => percorrer(item, trocar));
  if (valor === null || typeof valor !== "object") return valor;
  return Object.fromEntries(Object.entries(valor).map(([chave, item]) => [chave, typeof item === "string" && idDeCompetidor(chave) ? trocar(item) : percorrer(item, trocar)]));
}

/** Identificadores de pessoas que aparecem em um evento, como o Hub os escreveu. */
export function competidoresCitados(payload: unknown): Set<string> {
  const ids = new Set<string>();
  percorrer(payload, (id) => { ids.add(id); return id; });
  return ids;
}

/** Troca o identificador que o Hub deu a uma pessoa pelo do cadastro da nuvem, em qualquer evento. */
export async function traduzirCompetidores(tx: Transacao, tenantId: string, payload: unknown): Promise<unknown> {
  const ids = competidoresCitados(payload);
  if (!ids.size) return payload;
  const vinculos = await tx.select().from(competidores_vinculos_hub).where(and(eq(competidores_vinculos_hub.tenant_id, tenantId), inArray(competidores_vinculos_hub.competidor_hub_id, [...ids])));
  if (!vinculos.length) return payload;
  const canonicos = new Map(vinculos.map(({ competidor_hub_id, competidor_id }) => [competidor_hub_id, competidor_id]));
  return percorrer(payload, (id) => canonicos.get(id) ?? id);
}

async function localizar(tx: Transacao, tenantId: string, hub: Competidor): Promise<Competidor | undefined> {
  const [mesmoId] = await tx.select().from(competidores).where(eq(competidores.id, hub.id));
  if (mesmoId) return mesmoId;
  const [vinculado] = await tx.select({ competidor: competidores }).from(competidores_vinculos_hub).innerJoin(competidores, eq(competidores.id, competidores_vinculos_hub.competidor_id))
    .where(and(eq(competidores_vinculos_hub.competidor_hub_id, hub.id), eq(competidores_vinculos_hub.tenant_id, tenantId)));
  if (vinculado) return vinculado.competidor;
  const [mesmoCpf] = await tx.select().from(competidores).where(eq(competidores.cpf, hub.cpf));
  if (mesmoCpf) await tx.insert(competidores_vinculos_hub).values({ competidor_hub_id: hub.id, competidor_id: mesmoCpf.id, tenant_id: tenantId, criado_em: hub.updated_at });
  return mesmoCpf;
}

const gravar = async (tx: Transacao, { id, cpf: _cpf, created_at: _criado, ...campos }: Competidor) => { await tx.update(competidores).set(campos).where(eq(competidores.id, id)); };

type Escopo = { tenant_id: string; rodeio_id: string; actor_id: string; device_id: string; quando: string };
export class ErroCadastro extends Error {}

/** Registra a inscrição com os dados que a secretaria conferiu e, no fim, deixa o cadastro da nuvem completo, sem perder o que ela já sabia. */
export async function comCadastrosDoHub<T>(tx: Transacao, escopo: Escopo, cadastros: readonly CadastroEvento[], registrar: (competidorIds: string[]) => Promise<T>): Promise<T> {
  const pessoas: { hub: Competidor; nuvem: Competidor; conferencia: CadastroEvento["conferencia"] }[] = [];
  for (const { competidor: hub, conferencia } of cadastros) {
    const nuvem = await localizar(tx, escopo.tenant_id, hub);
    if (nuvem && nuvem.cpf !== hub.cpf) throw new ErroCadastro("O cadastro recebido usa o identificador de outra pessoa.");
    if (!nuvem) await tx.insert(competidores).values(hub);
    pessoas.push({ hub, nuvem: nuvem ?? hub, conferencia });
  }
  const divergentes = pessoas.filter(({ hub, nuvem }) => !isDeepStrictEqual({ ...hub, id: nuvem.id }, nuvem));
  // O banco confere idade e responsável na hora de incluir o integrante. Ele precisa ver o que o Hub viu ao aceitar a inscrição, que já aconteceu.
  for (const { hub, nuvem } of divergentes) {
    const { data_nascimento, responsavel_legal_nome, responsavel_legal_cpf, consentimento_lgpd_em, consentimento_lgpd_versao } = hub;
    await gravar(tx, { ...nuvem, data_nascimento, responsavel_legal_nome, responsavel_legal_cpf, consentimento_lgpd_em, consentimento_lgpd_versao });
  }
  const resultado = await registrar(pessoas.map(({ nuvem }) => nuvem.id));

  const [rodeio] = await tx.select({ data_inicio: rodeios.data_inicio }).from(rodeios).where(eq(rodeios.id, escopo.rodeio_id));
  if (!rodeio) throw new ErroCadastro("Rodeio do evento não encontrado.");
  for (const { hub, nuvem, conferencia } of divergentes) {
    const { competidor, mantidos } = fundirCadastro(nuvem, membroDoCadastro(hub), conferencia?.decisao === "USAR_INFORMADO" ? conferencia.campos : [], escopo.quando);
    await gravar(tx, competidor);
    const lgpd = validarLgpdMenor({ dataNascimento: competidor.data_nascimento, dataInicioRodeio: rodeio.data_inicio, consentimento: consentimentoDe(competidor), categoriaExigeNascimento: false, categoriaExigeResponsavel: false, permiteTurboSimplificado: true });
    if (!mantidos.length && lgpd.valido) continue;
    // Só os nomes dos campos: o histórico é permanente e não deve guardar data de nascimento nem CPF de responsável.
    const valor_novo_json = JSON.stringify({ campos: mantidos, menor_sem_consentimento: !lgpd.valido });
    const [jaAvisado] = await tx.select({ id: audit_logs.id }).from(audit_logs).where(and(eq(audit_logs.tenant_id, escopo.tenant_id), eq(audit_logs.rodeio_id, escopo.rodeio_id),
      eq(audit_logs.registro_id, competidor.id), eq(audit_logs.acao, "CADASTRO_DIVERGENTE"), eq(audit_logs.valor_novo_json, valor_novo_json)));
    if (!jaAvisado) await tx.insert(audit_logs).values({ id: v7(), tenant_id: escopo.tenant_id, rodeio_id: escopo.rodeio_id, entidade_alvo: "competidores", registro_id: competidor.id, acao: "CADASTRO_DIVERGENTE", usuario_id: escopo.actor_id,
      valor_novo_json, motivo: "Cadastro da nuvem diferente do conferido no Hub", device_id: escopo.device_id, created_at: escopo.quando });
  }
  return resultado;
}

/** O computador que substitui outro guarda a pessoa como o anterior guardava: mesmo identificador e os dados que a secretaria conferiu. */
export async function comCadastrosDesteHub<T>(tx: Transacao, _escopo: Escopo, cadastros: readonly CadastroEvento[], registrar: (competidorIds: string[]) => Promise<T>): Promise<T> {
  for (const { competidor } of cadastros) {
    const [atual] = await tx.select().from(competidores).where(eq(competidores.id, competidor.id));
    if (!atual) await tx.insert(competidores).values(competidor);
    else if (atual.cpf !== competidor.cpf) throw new ErroCadastro("O cadastro recebido usa o identificador de outra pessoa.");
    else if (!isDeepStrictEqual(atual, competidor)) await gravar(tx, competidor);
  }
  return registrar(cadastros.map(({ competidor }) => competidor.id));
}
