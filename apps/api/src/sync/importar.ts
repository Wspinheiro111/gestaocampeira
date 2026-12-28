import { isDeepStrictEqual } from "node:util";
import { eq, or } from "drizzle-orm";
import {
  audit_logs, canchas, categorias, competidores, creditos_competidores, entidades_tradicionalistas, homologacao_pin, inscricao_membros, inscricoes, lacadores_entidade,
  modalidades, patrocinadores_midia, preflight_checklists, pre_inscricoes_fila, rodeios, tenants, transacoes_financeiras, usuarios,
} from "@gestao-campeira/db";
import type { Transacao } from "../inscricoes/equipe.js";
import type { SnapshotRodeio } from "./contrato.js";

export class ConflitoSnapshot extends Error {}

/** Grava no Hub a carga que a nuvem montou. O rodeio ainda não pode existir neste banco. */
export async function importarSnapshot(tx: Transacao, snapshot: SnapshotRodeio): Promise<void> {
  // Um Hub que já fez outro rodeio tem cadastros antigos. Vale o da nuvem, que já recebeu tudo o que saiu daqui, menos com uma prova correndo.
  const [correndo] = await tx.select({ nome: rodeios.nome }).from(rodeios).where(eq(rodeios.status, "EM_ANDAMENTO")).limit(1);
  const exigirHubLivre = () => { if (correndo) throw new ConflitoSnapshot(`Os cadastros da nuvem mudaram e este Hub ainda opera "${correndo.nome}". Encerre a operação dele antes de carregar outro rodeio.`); };
  async function incluir<T extends { id: string }>(registros: readonly T[], tabela: { consultar: (id: string) => Promise<T[]>; gravar: (row: T) => Promise<unknown>; atualizar: (row: T) => Promise<unknown> }): Promise<void> {
    for (const registro of registros) {
      const [atual] = await tabela.consultar(registro.id);
      if (!atual) { await tabela.gravar(registro); continue; }
      if (isDeepStrictEqual(atual, registro)) continue;
      exigirHubLivre();
      await tabela.atualizar(registro);
    }
  }
  await incluir([snapshot.tenant], { consultar: async (id) => tx.select().from(tenants).where(eq(tenants.id, id)), gravar: async (row) => tx.insert(tenants).values(row), atualizar: async (row) => tx.update(tenants).set(row).where(eq(tenants.id, row.id)) });
  // No parque só se entra com o PIN: senha que venha numa carga antiga fica de fora. O PIN de quem está sem acesso não vem, mas o que já está aqui continua, porque o acesso pode ser devolvido no parque.
  const equipe: typeof snapshot.usuarios = [];
  for (const pessoa of snapshot.usuarios) {
    const [atual] = pessoa.ativo === 1 ? [pessoa] : await tx.select().from(usuarios).where(eq(usuarios.id, pessoa.id));
    equipe.push({ ...pessoa, password_hash: null, pin_cancha_hash: atual?.pin_cancha_hash ?? null });
  }
  await incluir(equipe, { consultar: async (id) => tx.select().from(usuarios).where(eq(usuarios.id, id)), gravar: async (row) => tx.insert(usuarios).values(row), atualizar: async (row) => tx.update(usuarios).set(row).where(eq(usuarios.id, row.id)) });
  await incluir(snapshot.entidades, { consultar: async (id) => tx.select().from(entidades_tradicionalistas).where(eq(entidades_tradicionalistas.id, id)), gravar: async (row) => tx.insert(entidades_tradicionalistas).values(row),
    atualizar: async (row) => tx.update(entidades_tradicionalistas).set(row).where(eq(entidades_tradicionalistas.id, row.id)) });
  // Quem foi cadastrado neste balcão pode ter outro identificador na nuvem. Aqui continua valendo o do Hub, que a nuvem sabe traduzir.
  const idNoHub = new Map<string, string>();
  for (const pessoa of snapshot.competidores) {
    const encontradas = await tx.select().from(competidores).where(or(eq(competidores.id, pessoa.id), eq(competidores.cpf, pessoa.cpf)));
    const [atual] = encontradas;
    if (!atual) { await tx.insert(competidores).values(pessoa); continue; }
    if (encontradas.length > 1 || atual.cpf !== pessoa.cpf) throw new ConflitoSnapshot("O Hub e a nuvem têm CPFs diferentes para o mesmo competidor. Revise o cadastro antes de carregar o rodeio.");
    if (atual.id !== pessoa.id) idNoHub.set(pessoa.id, atual.id);
    const esperado = { ...pessoa, id: atual.id, created_at: atual.created_at };
    if (isDeepStrictEqual(atual, esperado)) continue;
    exigirHubLivre();
    await tx.update(competidores).set(esperado).where(eq(competidores.id, atual.id));
  }
  const comIdDoHub = <T extends { competidor_id: string }>(linha: T): T => ({ ...linha, competidor_id: idNoHub.get(linha.competidor_id) ?? linha.competidor_id });
  await tx.insert(rodeios).values(snapshot.rodeio);
  for (const origem of snapshot.origens_creditos) {
    const [conhecida] = await tx.select({ tenant_id: rodeios.tenant_id }).from(rodeios).where(eq(rodeios.id, origem.id));
    if (!conhecida) await tx.insert(rodeios).values(origem);
    else if (conhecida.tenant_id !== origem.tenant_id) throw new ConflitoSnapshot("O rodeio de origem de um crédito é de outra entidade neste Hub.");
  }
  for (const credito of snapshot.creditos.map(comIdDoHub)) {
    const [atual] = await tx.select().from(creditos_competidores).where(eq(creditos_competidores.id, credito.id));
    if (!atual) { await tx.insert(creditos_competidores).values(credito); continue; }
    if (atual.reservado_rodeio_id !== null || !isDeepStrictEqual({ ...atual, reservado_rodeio_id: snapshot.rodeio.id }, credito)) throw new ConflitoSnapshot("Um crédito deste Hub diverge do que a nuvem informou. Confira os rodeios anteriores antes de carregar este.");
    await tx.update(creditos_competidores).set({ reservado_rodeio_id: snapshot.rodeio.id }).where(eq(creditos_competidores.id, credito.id));
  }
  if (snapshot.preflight) await tx.insert(preflight_checklists).values(snapshot.preflight);
  if (snapshot.canchas.length) await tx.insert(canchas).values(snapshot.canchas);
  if (snapshot.modalidades.length) await tx.insert(modalidades).values(snapshot.modalidades);
  if (snapshot.categorias.length) await tx.insert(categorias).values(snapshot.categorias);
  const pendentes = [...snapshot.inscricoes];
  const inseridas = new Set<string>();
  while (pendentes.length) {
    const indice = pendentes.findIndex((item) => item.inscricao_origem_id === null || inseridas.has(item.inscricao_origem_id));
    if (indice < 0) throw new ConflitoSnapshot("O snapshot contém uma cadeia de recompras inválida.");
    const [inscricao] = pendentes.splice(indice, 1);
    if (!inscricao) throw new ConflitoSnapshot("Inscrição ausente no snapshot.");
    await tx.insert(inscricoes).values(inscricao);
    inseridas.add(inscricao.id);
  }
  if (snapshot.membros.length) await tx.insert(inscricao_membros).values(snapshot.membros.map(comIdDoHub));
  if (snapshot.prefila.length) await tx.insert(pre_inscricoes_fila).values(snapshot.prefila);
  if (snapshot.pagamentos.length) await tx.insert(transacoes_financeiras).values(snapshot.pagamentos);
  if (snapshot.patrocinadores.length) await tx.insert(patrocinadores_midia).values(snapshot.patrocinadores);
  if (snapshot.auditorias.length) await tx.insert(audit_logs).values(snapshot.auditorias);
  if (snapshot.autorizacoes.length) await tx.insert(homologacao_pin).values(snapshot.autorizacoes);
  // A lista vem inteira a cada carga: quem saiu do quadro social ou teve a autorização retirada também sai daqui.
  await tx.delete(lacadores_entidade).where(eq(lacadores_entidade.tenant_id, snapshot.tenant.id));
  for (let de = 0; de < snapshot.lacadores.length; de += 200) await tx.insert(lacadores_entidade).values(snapshot.lacadores.slice(de, de + 200));
}
