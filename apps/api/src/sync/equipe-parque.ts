import { createHash } from "node:crypto";
import { and, asc, eq, gt } from "drizzle-orm";
import { v7 } from "uuid";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";
import { audit_logs, local_event_store, usuarios } from "@gestao-campeira/db";
import { corteNoParque, ultimoCorte } from "../rodeios/acessos.js";
import type { Leitor, Transacao } from "../rodeios/mutacao.js";
import { ultimaSequencia } from "./snapshot.js";

/*
 * O que o patrão muda na equipe durante o rodeio e precisa valer no parque: quem perdeu ou recuperou o acesso, e quem teve o PIN trocado ou retirado. Desce junto com
 * a leitura das entradas, e só quando mudou. Pessoa nova e função nova ficam para o próximo rodeio: a escala deste já foi feita com quem veio na carga.
 */
export const equipeDaNuvemSchema = z.object({
  marca: z.string().min(1).max(64),
  /** Até onde a nuvem conhecia os registros deste computador quando respondeu. O corte feito no parque depois disso vale mais que o que ela disse. */
  recebido_ate: z.number().int().nonnegative().safe(),
  /** `pin` nulo de quem está ativo quer dizer PIN retirado. `tirado_por` é quem cortou o acesso pela internet. */
  pessoas: z.array(z.object({ id: uuidV7Schema, ativo: z.union([z.literal(0), z.literal(1)]), pin: z.string().min(1).nullable(), tirado_por: uuidV7Schema.nullable() })),
});
type EquipeDaNuvem = z.infer<typeof equipeDaNuvemSchema>;
/** O que o Hub já aplicou de cada entidade e como a equipe dele ficou. Se ela mudou aqui desde então, ele pede de novo. */
export type MemoriaDeEquipe = Map<string, { marca: string; local: string }>;

const marcar = (dados: unknown) => createHash("sha256").update(JSON.stringify(dados)).digest("base64url");
const lerPessoas = (tx: Leitor, tenantId: string) => tx.select({ id: usuarios.id, ativo: usuarios.ativo, pin: usuarios.pin_cancha_hash }).from(usuarios).where(eq(usuarios.tenant_id, tenantId)).orderBy(asc(usuarios.id));

/** Lado da nuvem. Nulo quando o Hub já tem exatamente isto. */
export async function montarEquipe(tx: Transacao, tenantId: string, deviceId: string, conhecida: string): Promise<EquipeDaNuvem | null> {
  const pessoas = [];
  for (const { id, ativo, pin } of await lerPessoas(tx, tenantId)) {
    const corte = ativo === 1 ? undefined : await ultimoCorte(tx, tenantId, id);
    pessoas.push({ id, ativo, pin: ativo === 1 ? pin : null, tirado_por: corte && corte.acao !== "RETIRAR_ACESSO" ? corte.por : null });
  }
  const marca = marcar(pessoas);
  return marca === conhecida ? null : equipeDaNuvemSchema.parse({ marca, recebido_ate: await ultimaSequencia(tx, tenantId, deviceId), pessoas });
}

/** Lado do Hub: a marca que ele apresenta na próxima leitura. */
export async function marcaConhecida(tx: Leitor, tenantId: string, memoria: MemoriaDeEquipe): Promise<string> {
  const anterior = memoria.get(tenantId);
  return anterior && anterior.local === marcar(await lerPessoas(tx, tenantId)) ? anterior.marca : "nenhuma";
}

/** Só mexe em quem já está neste computador. Devolve como a equipe ficou, ou nulo quando alguém ficou de fora porque a nuvem ainda não soube do que foi decidido aqui. */
export async function aplicarEquipe(tx: Transacao, escopo: { tenant_id: string; rodeio_id: string }, equipe: EquipeDaNuvem): Promise<string | null> {
  const decididas = await tx.select({ payload: local_event_store.payload_json }).from(local_event_store)
    .where(and(eq(local_event_store.tenant_id, escopo.tenant_id), eq(local_event_store.event_type, "ACESSO_EQUIPE_ATUALIZADO"), gt(local_event_store.seq, equipe.recebido_ate)));
  const aguardando = new Set(decididas.map(({ payload }) => z.object({ usuario_id: uuidV7Schema }).parse(JSON.parse(payload)).usuario_id));
  const daqui = new Map((await lerPessoas(tx, escopo.tenant_id)).map((pessoa) => [pessoa.id, pessoa]));
  for (const { id, ativo, pin, tirado_por } of equipe.pessoas) {
    const atual = daqui.get(id);
    if (!atual || aguardando.has(id)) continue;
    // Quem perdeu o acesso fica com o PIN que tinha: ao recuperar, entra com o mesmo, e enquanto isso ele não abre nada.
    const novo = { ativo, pin_cancha_hash: ativo === 1 ? pin : atual.pin };
    if (novo.ativo !== atual.ativo || novo.pin_cancha_hash !== atual.pin) await tx.update(usuarios).set(novo).where(eq(usuarios.id, id));
    // O parque tinha tirado o acesso, o patrão devolveu e depois tirou de novo. Sem anotar isso aqui, o parque ainda se acharia dono do corte.
    if (tirado_por && daqui.has(tirado_por) && await corteNoParque(tx, escopo.tenant_id, id)) {
      await tx.insert(audit_logs).values({ id: v7(), ...escopo, entidade_alvo: "usuarios", registro_id: id, acao: "EDITAR_USUARIO", usuario_id: tirado_por, pin_verificado: 0,
        valor_anterior_json: JSON.stringify({ ativo: 1 }), valor_novo_json: JSON.stringify({ ativo: 0 }), motivo: "Acesso tirado pelo patrão, pela internet, durante o rodeio.", device_id: null, created_at: new Date().toISOString() });
    }
  }
  return aguardando.size ? null : marcar(await lerPessoas(tx, escopo.tenant_id));
}
