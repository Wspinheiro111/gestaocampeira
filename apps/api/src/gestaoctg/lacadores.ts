import { and, eq, isNotNull } from "drizzle-orm";
import { lacadores_entidade, ligacoes_gestaoctg, tenants } from "@gestao-campeira/db";
import { FalhaGestaoCtg } from "../adapters/gestaoctg.js";
import type { GestaoCtgAdapter } from "../adapters/gestaoctg.js";
import { repetirTransacao } from "../db/transacao.js";
import type { Banco } from "../rodeios/mutacao.js";
import { apagarSemAutorizacao, buscaPendente } from "./ligacao.js";
import type { Ligacao } from "./ligacao.js";

const HORA_MS = 3_600_000, POR_VEZ = 200;
/** Pedido aberto é atendido já. O resto se renova uma vez por dia e, quando falha, tenta de novo de hora em hora. Sem a autorização do lado de lá, só um pedido novo do patrão pergunta outra vez. */
export function precisaBuscar(ligacao: Pick<Ligacao, "lacadores_pedido_em" | "lacadores_tentado_em" | "lacadores_em" | "lacadores_recusado_em">, agora: number): boolean {
  if (buscaPendente(ligacao)) return true;
  if (ligacao.lacadores_recusado_em) return false;
  const desde = (instante: string | null) => instante === null ? Infinity : agora - Date.parse(instante);
  return desde(ligacao.lacadores_em) >= 24 * HORA_MS && desde(ligacao.lacadores_tentado_em) >= HORA_MS;
}

/** Mantém a cópia do quadro social de quem autorizou. Trabalha por fora dos pedidos: a tela pergunta como está. */
export function criarAtualizacaoLacadores(banco: Banco, gestaoctg: GestaoCtgAdapter, aoFalhar: (erro: unknown) => void) {
  const parada = new AbortController();
  let emCurso: Promise<void> | null = null, repetir = false;

  async function atualizar({ tenant_id, ctg_id, lacadores_pedido_em }: Ligacao): Promise<void> {
    const inicio = new Date().toISOString(), lacadores_tentado_em = lacadores_pedido_em !== null && lacadores_pedido_em > inicio ? lacadores_pedido_em : inicio;
    const resposta = await gestaoctg.lacadores(ctg_id, parada.signal).catch((erro: unknown) => { if (erro instanceof FalhaGestaoCtg) return erro; throw erro; });
    // Desligar no meio da busca não é falha do outro lado: a próxima partida continua de onde parou.
    if (parada.signal.aborted) return;
    await repetirTransacao(() => banco.transaction(async (tx) => {
      const daLigacao = and(eq(ligacoes_gestaoctg.tenant_id, tenant_id), eq(ligacoes_gestaoctg.ctg_id, ctg_id), isNotNull(ligacoes_gestaoctg.lacadores_autorizado_em));
      // Entre a pergunta e a resposta, o patrão pode ter retirado a autorização ou a administração pode ter trocado o CTG.
      const [vale] = await tx.select().from(ligacoes_gestaoctg).where(daLigacao);
      if (!vale) return;
      if (resposta instanceof FalhaGestaoCtg && resposta.semAutorizacao) { await apagarSemAutorizacao(tx, vale, lacadores_tentado_em, new Date().toISOString()); return; }
      if (resposta instanceof FalhaGestaoCtg) { await tx.update(ligacoes_gestaoctg).set({ lacadores_tentado_em, lacadores_falha: resposta.message }).where(daLigacao); return; }
      const linhas = resposta.lacadores.map((pessoa) => ({ tenant_id, ...pessoa }));
      // Primeiro sai a recusa: com ela o banco não aceita cópia.
      await tx.update(ligacoes_gestaoctg).set({ lacadores_tentado_em, lacadores_em: inicio, lacadores_total: linhas.length, lacadores_sem_cpf: resposta.sem_cpf, lacadores_sem_maioridade: resposta.sem_maioridade, lacadores_recusado_em: null, lacadores_falha: null }).where(daLigacao);
      await tx.delete(lacadores_entidade).where(eq(lacadores_entidade.tenant_id, tenant_id));
      for (let de = 0; de < linhas.length; de += POR_VEZ) await tx.insert(lacadores_entidade).values(linhas.slice(de, de + POR_VEZ));
    }));
  }
  async function percorrer(): Promise<void> {
    const ligacoes = await banco.select({ ligacao: ligacoes_gestaoctg }).from(ligacoes_gestaoctg).innerJoin(tenants, and(eq(tenants.id, ligacoes_gestaoctg.tenant_id), eq(tenants.ativo, 1))).where(isNotNull(ligacoes_gestaoctg.lacadores_autorizado_em));
    for (const { ligacao } of ligacoes) {
      if (parada.signal.aborted) return;
      if (precisaBuscar(ligacao, Date.now())) await atualizar(ligacao);
    }
  }
  function pedir(): void {
    if (parada.signal.aborted) return;
    if (emCurso) { repetir = true; return; }
    emCurso = percorrer().catch(aoFalhar).finally(() => {
      emCurso = null;
      if (repetir) { repetir = false; pedir(); }
    });
  }
  const relogio = setInterval(pedir, HORA_MS);
  relogio.unref();
  return { pedir, parar: async () => { parada.abort(); clearInterval(relogio); await emCurso; } };
}
