import "fake-indexeddb/auto";
import { v7 } from "uuid";
import { estadoJuradoSchema, tiroDeLacoConfigSchema } from "@gestao-campeira/contracts";
import { BancoJurado } from "../src/lib/offline-db";

// As transações são exercitadas em IndexedDB de teste; o navegador real é verificado separadamente.
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (nome: string, opcoes: unknown, executar?: (trava: { name: string }) => Promise<unknown>) => { const callback = typeof opcoes === "function" ? opcoes : executar; if (!callback) throw new Error("Callback ausente."); return callback({ name: nome }); } } } });
const bancos: BancoJurado[] = [];
export async function apagarBancos() { await Promise.all(bancos.splice(0).map((db) => db.delete())); }
export function abrirBanco(nome = `teste-jurado-${v7()}`) { const db = new BancoJurado(nome); bancos.push(db); return db; }
export function preparar() {
  const db = abrirBanco();
  const tenant = v7(), rodeio = v7(), cancha = v7(), usuario = v7(), volta = v7(), modalidade = v7();
  const [a, b, c, d] = [v7(), v7(), v7(), v7()];
  const regras = tiroDeLacoConfigSchema.parse({ modo_avaliacao: "ACUMULATIVO_FORCAS", armadas_por_volta: 3, armadas_por_integrante: [1, 2], voltas_classificatorias: 2,
    forcas: [{ nome: "A", min_armadas: 0, max_armadas: 10 }], desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: false, premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { "1": 1 } } });
  const estado = estadoJuradoSchema.parse({ tenant_id: tenant, rodeio_id: rodeio, cancha_id: cancha, usuario_id: usuario, cursor_seq: 10, gerado_em: new Date().toISOString(), ancora: null, ancora_conferida: null,
    volta: { id: volta, numero: 1, fase: "CLASSIFICATORIA", forca: null, modalidade_id: modalidade, modalidade_nome: "Laço Dupla", tipo_motor: "TIRO_DE_LACO", regras },
    fila: [{ inscricao_id: v7(), codigo: "SEC-1", posicao: 1, status: "NA_BRETE", membros: [{ competidor_id: a, nome: "Ana T.", ordem: 1 }, { competidor_id: b, nome: "Beto", ordem: 2 }], armadas: [], ponteiro: { competidor_id: a, ordem_membro: 1, numero_tentativa: 1 }, conflitos_pendentes: 0 },
      { inscricao_id: v7(), codigo: "SEC-2", posicao: 2, status: "AGUARDANDO", membros: [{ competidor_id: c, nome: "Cida", ordem: 1 }, { competidor_id: d, nome: "Davi", ordem: 2 }], armadas: [], ponteiro: { competidor_id: c, ordem_membro: 1, numero_tentativa: 1 }, conflitos_pendentes: 0 }] });
  const escopo = { tenant_id: tenant, rodeio_id: rodeio, cancha_id: cancha, usuario_id: usuario };
  return { db, estado, escopo, a, b, c };
}
export const ok = () => { const id = v7(); return { status: 201, corpo: { julgamento_id: id, conflito: false, julgamento_ativo_id: id, proxima_inscricao_id: null } }; };
