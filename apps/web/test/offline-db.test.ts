import "fake-indexeddb/auto";
import { afterEach, expect, it, vi } from "vitest";
import { v7 } from "uuid";
import { estadoJuradoSchema, tiroDeLacoConfigSchema } from "@gestao-campeira/contracts";
import { BancoJurado, desfazerArmadaLocal, drenarFilaLocal, guardarRetrato, lerRetrato, listarFilaLocal, registrarArmadaLocal } from "../src/lib/offline-db";
import type { EstadoJurado } from "../src/lib/offline-db";

// As transações são exercitadas em IndexedDB de teste; o navegador real é verificado separadamente.
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (nome: string, opcoes: unknown, executar?: (trava: { name: string }) => Promise<unknown>) => { const callback = typeof opcoes === "function" ? opcoes : executar; if (!callback) throw new Error("Callback ausente."); return callback({ name: nome }); } } } });
const bancos: BancoJurado[] = [];
afterEach(async () => { await Promise.all(bancos.splice(0).map((db) => db.delete())); });
function preparar() {
  const db = new BancoJurado(`teste-jurado-${v7()}`); bancos.push(db);
  const tenant = v7(), rodeio = v7(), cancha = v7(), usuario = v7(), volta = v7(), modalidade = v7();
  const [a, b, c, d] = [v7(), v7(), v7(), v7()];
  const regras = tiroDeLacoConfigSchema.parse({ modo_avaliacao: "ACUMULATIVO_FORCAS", armadas_por_volta: 3, armadas_por_integrante: [1, 2], voltas_classificatorias: 2,
    forcas: [{ nome: "A", min_armadas: 0, max_armadas: 10 }], desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: false, premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { "1": 1 } } });
  const estado = estadoJuradoSchema.parse({ tenant_id: tenant, rodeio_id: rodeio, cancha_id: cancha, usuario_id: usuario, cursor_seq: 10, gerado_em: new Date().toISOString(),
    volta: { id: volta, numero: 1, fase: "CLASSIFICATORIA", forca: null, modalidade_id: modalidade, modalidade_nome: "Laço Dupla", tipo_motor: "TIRO_DE_LACO", regras },
    fila: [{ inscricao_id: v7(), codigo: "SEC-1", posicao: 1, status: "NA_BRETE", membros: [{ competidor_id: a, nome: "Ana T.", ordem: 1 }, { competidor_id: b, nome: "Beto", ordem: 2 }], armadas: [], ponteiro: { competidor_id: a, ordem_membro: 1, numero_tentativa: 1 }, conflitos_pendentes: 0 },
      { inscricao_id: v7(), codigo: "SEC-2", posicao: 2, status: "AGUARDANDO", membros: [{ competidor_id: c, nome: "Cida", ordem: 1 }, { competidor_id: d, nome: "Davi", ordem: 2 }], armadas: [], ponteiro: { competidor_id: c, ordem_membro: 1, numero_tentativa: 1 }, conflitos_pendentes: 0 }] });
  const escopo = { tenant_id: tenant, rodeio_id: rodeio, cancha_id: cancha, usuario_id: usuario };
  return { db, estado, escopo, a, b, c };
}
const ok = () => { const id = v7(); return { status: 201, corpo: { julgamento_id: id, conflito: false, julgamento_ativo_id: id, proxima_inscricao_id: null } }; };

it("persiste armadas e sequência após reabrir, preserva a ordem e reconcilia depois da confirmação", async () => {
  const { db, estado, escopo, a, b, c } = preparar();
  await guardarRetrato(db, estado);
  const primeira = await registrarArmadaLocal(db, escopo, "POSITIVA");
  expect(primeira.julgamento).toMatchObject({ competidor_id: a, numero_tentativa: 1 });
  const repeticao = await registrarArmadaLocal(db, escopo, "REPETICAO");
  expect(repeticao.julgamento).toMatchObject({ competidor_id: b, numero_tentativa: 1 });
  expect((await registrarArmadaLocal(db, escopo, "NEGATIVA")).julgamento).toMatchObject({ competidor_id: b, numero_tentativa: 2 });
  const ultima = await registrarArmadaLocal(db, escopo, "POSITIVA");
  expect(ultima.julgamento).toMatchObject({ competidor_id: b, numero_tentativa: 3 });
  expect(ultima.retrato.fila[0]).toMatchObject({ status: "CONCLUIDO", ponteiro: null });
  expect(ultima.retrato.fila[1]).toMatchObject({ status: "NA_BRETE", ponteiro: { competidor_id: c, numero_tentativa: 1 } });
  await expect(guardarRetrato(db, estado)).rejects.toThrow(/pendentes/);
  const outro = { ...estado, usuario_id: v7() };
  await expect(guardarRetrato(db, outro)).rejects.toThrow(/pendentes/);
  const antes = await listarFilaLocal(db, escopo);
  expect(antes).toHaveLength(4);
  db.close(); await db.open();
  expect((await lerRetrato(db, escopo))?.retrato).toEqual(ultima.retrato);
  const tentados: string[] = [];
  expect(await drenarFilaLocal(db, escopo, async item => { tentados.push(item.client_mutation_id); throw new Error("rede indisponível"); })).toEqual({ estado: "AGUARDAR", enviados: 0 });
  expect((await listarFilaLocal(db, escopo)).map(x => x.client_mutation_id)).toEqual(antes.map(x => x.client_mutation_id));
  await new Promise(resolve => setTimeout(resolve, 1050));
  expect(await drenarFilaLocal(db, escopo, async item => { tentados.push(item.client_mutation_id); return ok(); })).toEqual({ estado: "VAZIA", enviados: 4 });
  expect(tentados).toEqual([antes[0]?.client_mutation_id, ...antes.map(x => x.client_mutation_id)]);
  expect(await listarFilaLocal(db, escopo)).toEqual([]);
  expect((await lerRetrato(db, escopo))?.precisa_reconciliar).toBe(true);
  await expect(registrarArmadaLocal(db, escopo, "POSITIVA")).rejects.toThrow(/Atualize/);
  await expect(guardarRetrato(db, estado)).rejects.toThrow(/não reflete/);
  const novo: EstadoJurado = { ...ultima.retrato, cursor_seq: 11 };
  await guardarRetrato(db, novo);
  expect((await registrarArmadaLocal(db, escopo, "POSITIVA")).julgamento).toMatchObject({ competidor_id: c, numero_tentativa: 1 });
});

it("preserva a fila e interrompe os lançamentos quando o Hub recusa ou registra conflito", async () => {
  const { db, estado, escopo } = preparar();
  await guardarRetrato(db, estado);
  await registrarArmadaLocal(db, escopo, "POSITIVA");
  await registrarArmadaLocal(db, escopo, "NEGATIVA");
  expect(await drenarFilaLocal(db, escopo, async () => ({ status: 409, corpo: { erro: "ordem alterada" } }))).toEqual({ estado: "BLOQUEADA", enviados: 0 });
  expect((await listarFilaLocal(db, escopo)).map(x => x.estado)).toEqual(["BLOQUEADO", "PENDENTE"]);
  await expect(registrarArmadaLocal(db, escopo, "POSITIVA")).rejects.toThrow(/conferência/);
  await expect(guardarRetrato(db, estado)).rejects.toThrow(/pendentes/);
  expect(await drenarFilaLocal(db, escopo, async () => { throw new Error("não deve enviar"); })).toEqual({ estado: "BLOQUEADA", enviados: 0 });
  const outro = preparar(); await guardarRetrato(outro.db, outro.estado); await registrarArmadaLocal(outro.db, outro.escopo, "POSITIVA");
  expect(await drenarFilaLocal(outro.db, outro.escopo, async () => ({ status: 201, corpo: { julgamento_id: v7(), julgamento_ativo_id: v7(), proxima_inscricao_id: null, conflito: true } }))).toEqual({ estado: "CONFLITO", enviados: 0 });
  expect((await listarFilaLocal(outro.db, outro.escopo))[0]?.estado).toBe("CONFLITO");
  expect((await listarFilaLocal(outro.db, outro.escopo))[0]?.conflito_detalhes).toEqual({ julgamento_id: expect.any(String), julgamento_ativo_id: expect.any(String) });
});

it("não envia armadas de outro usuário e mantém a fila quando a sessão expira", async () => {
  const { db, estado, escopo } = preparar();
  await guardarRetrato(db, estado);
  const outroEscopo = { ...escopo, usuario_id: v7() };
  await guardarRetrato(db, { ...estado, usuario_id: outroEscopo.usuario_id });
  await registrarArmadaLocal(db, escopo, "POSITIVA");
  expect(await drenarFilaLocal(db, outroEscopo, async () => { throw new Error("não deve enviar"); })).toEqual({ estado: "OUTRO_USUARIO", enviados: 0 });
  expect(await drenarFilaLocal(db, escopo, async () => ({ status: 401, corpo: {} }))).toEqual({ estado: "AUTENTICACAO", enviados: 0 });
  expect((await listarFilaLocal(db, escopo))[0]?.estado).toBe("PENDENTE");
  expect(await drenarFilaLocal(db, escopo, async () => ok())).toEqual({ estado: "VAZIA", enviados: 1 });
  expect((await lerRetrato(db, outroEscopo))?.precisa_reconciliar).toBe(true);
});

it("serializa lançamentos simultâneos e não remove armada diante de resposta incoerente", async () => {
  const { db, estado, escopo, a, b } = preparar();
  await guardarRetrato(db, estado);
  const resultados = await Promise.all([registrarArmadaLocal(db, escopo, "POSITIVA"), registrarArmadaLocal(db, escopo, "NEGATIVA")]);
  expect(resultados.map((r) => r.julgamento.competidor_id)).toEqual([a, b]);
  const antes = await listarFilaLocal(db, escopo);
  expect(antes).toHaveLength(2);
  const respostaIncoerente = { status: 201, corpo: { julgamento_id: v7(), julgamento_ativo_id: v7(), conflito: false, proxima_inscricao_id: null } };
  expect(await drenarFilaLocal(db, escopo, async () => respostaIncoerente)).toEqual({ estado: "AGUARDAR", enviados: 0 });
  expect((await listarFilaLocal(db, escopo)).map((item) => item.client_mutation_id)).toEqual(antes.map((item) => item.client_mutation_id));
});

it("registra o início do envio antes da rede e preserva a incerteza após falha", async () => {
  const { db, estado, escopo } = preparar();
  await guardarRetrato(db, estado);
  const criado = await registrarArmadaLocal(db, escopo, "POSITIVA");
  expect((await listarFilaLocal(db, escopo))[0]?.primeiro_envio_iniciado_em).toBeNull();
  let observado: { salvo: string | null | undefined; enviado: string | null | undefined; id: string } | undefined;
  const resultado = await drenarFilaLocal(db, escopo, async item => {
    const salvo = (await listarFilaLocal(db, escopo))[0];
    observado = { salvo: salvo?.primeiro_envio_iniciado_em, enviado: item.primeiro_envio_iniciado_em, id: item.client_mutation_id };
    throw new Error("resposta perdida após envio");
  });
  expect(resultado.estado).toBe("AGUARDAR");
  expect(observado?.salvo).toBeTruthy();
  expect(observado?.enviado).toBe(observado?.salvo);
  expect(observado?.id).toBe(criado.julgamento.client_mutation_id);
  const antes = (await listarFilaLocal(db, escopo))[0];
  db.close(); await db.open();
  expect((await listarFilaLocal(db, escopo))[0]?.primeiro_envio_iniciado_em).toBe(antes?.primeiro_envio_iniciado_em);
});

it("mantém como desconhecido o histórico de envio de uma armada antiga", async () => {
  const { db, estado, escopo } = preparar();
  await guardarRetrato(db, estado);
  await registrarArmadaLocal(db, escopo, "POSITIVA");
  const item = (await listarFilaLocal(db, escopo))[0];
  if (!item?.ordem) throw new Error("Armada de teste ausente.");
  const { primeiro_envio_iniciado_em: _antigo, ...legado } = item;
  await db.local_outbox.put(legado);
  await drenarFilaLocal(db, escopo, async () => { throw new Error("conexão interrompida"); });
  const preservado = (await listarFilaLocal(db, escopo))[0];
  expect(preservado?.primeiro_envio_iniciado_em).toBeUndefined();
  expect(preservado?.client_mutation_id).toBe(item.client_mutation_id);
});

it("desfaz a última armada local sem apagá-la e restaura a equipe anterior", async () => {
  const { db, estado, escopo, b, c } = preparar();
  await guardarRetrato(db, estado);
  await registrarArmadaLocal(db, escopo, "POSITIVA", { permitirDesfazer: true });
  await registrarArmadaLocal(db, escopo, "POSITIVA", { permitirDesfazer: true });
  const ultima = await registrarArmadaLocal(db, escopo, "NEGATIVA", { permitirDesfazer: true });
  expect(ultima.retrato.fila[1]).toMatchObject({ status: "NA_BRETE", ponteiro: { competidor_id: c } });
  const restaurado = await desfazerArmadaLocal(db, escopo, ultima.julgamento.client_mutation_id);
  expect(restaurado.fila[0]).toMatchObject({ status: "NA_BRETE", ponteiro: { competidor_id: b, numero_tentativa: 2 } });
  expect(restaurado.fila[1]).toMatchObject({ status: "AGUARDANDO" });
  const itens = await listarFilaLocal(db, escopo);
  expect(itens).toHaveLength(3);
  expect(itens[2]).toMatchObject({ julgamento: ultima.julgamento, cancelamento: { client_mutation_id: expect.any(String), ocorrido_no_dispositivo_em: expect.any(String) } });
  await expect(desfazerArmadaLocal(db, escopo, ultima.julgamento.client_mutation_id)).rejects.toThrow(/última|alterada/);
  const enviados: string[] = [];
  expect(await drenarFilaLocal(db, escopo, async () => { throw new Error("não deve enviar durante a janela"); })).toEqual({ estado: "AGUARDAR", enviados: 0 });
  const relogio = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6000);
  let resultado;
  try {
    resultado = await drenarFilaLocal(db, escopo, async item => {
      enviados.push(item.client_mutation_id);
      const resposta = ok();
      return item.cancelamento ? { ...resposta, corpo: { ...resposta.corpo, desfeito: true } } : resposta;
    });
  } finally { relogio.mockRestore(); }
  expect(resultado).toEqual({ estado: "VAZIA", enviados: 3 });
  expect(enviados).toEqual(itens.map(item => item.client_mutation_id));
  expect((await lerRetrato(db, escopo))?.precisa_reconciliar).toBe(true);
});

it("não desfaz armada que pode ter chegado ao Hub ou cujo prazo expirou", async () => {
  const { db, estado, escopo } = preparar();
  await guardarRetrato(db, estado);
  const primeira = await registrarArmadaLocal(db, escopo, "REPETICAO", { permitirDesfazer: true });
  const [item] = await listarFilaLocal(db, escopo);
  if (!item?.ordem) throw new Error("Ordem ausente.");
  const relogio = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6000);
  try { await drenarFilaLocal(db, escopo, async () => { throw new Error("resposta perdida"); }); }
  finally { relogio.mockRestore(); }
  await expect(desfazerArmadaLocal(db, escopo, primeira.julgamento.client_mutation_id)).rejects.toThrow(/enviada/);
  expect((await listarFilaLocal(db, escopo))[0]?.cancelamento).toBeUndefined();
  const outro = preparar(); await guardarRetrato(outro.db, outro.estado);
  const antiga = await registrarArmadaLocal(outro.db, outro.escopo, "POSITIVA", { permitirDesfazer: true });
  const [registro] = await listarFilaLocal(outro.db, outro.escopo);
  if (!registro?.ordem) throw new Error("Ordem ausente.");
  const anterior = new Date(Date.now() - 10_000).toISOString();
  await outro.db.local_outbox.update(registro.ordem, { julgamento: { ...registro.julgamento, occurred_at: anterior }, pode_desfazer_ate: Date.parse(anterior) + 5000 });
  await expect(desfazerArmadaLocal(outro.db, outro.escopo, antiga.julgamento.client_mutation_id)).rejects.toThrow(/expirou/);
  expect((await listarFilaLocal(outro.db, outro.escopo))[0]?.cancelamento).toBeUndefined();
});

it("não remove desfazer local se o Hub não confirmar que a decisão foi desfeita", async () => {
  const { db, estado, escopo } = preparar();
  await guardarRetrato(db, estado);
  const armada = await registrarArmadaLocal(db, escopo, "POSITIVA", { permitirDesfazer: true });
  await desfazerArmadaLocal(db, escopo, armada.julgamento.client_mutation_id);
  const resultado = await drenarFilaLocal(db, escopo, async () => ok());
  expect(resultado).toEqual({ estado: "AGUARDAR", enviados: 0 });
  const [preservada] = await listarFilaLocal(db, escopo);
  expect(preservada?.cancelamento?.client_mutation_id).toBeTruthy();
  expect(preservada?.primeiro_envio_iniciado_em).toBeTruthy();
});

it("aceita e desfaz nova armada enquanto outra aguarda resposta de rede", async () => {
  const { db, estado, escopo, b } = preparar();
  await guardarRetrato(db, estado);
  const primeira = await registrarArmadaLocal(db, escopo, "POSITIVA");
  let avisarInicio: () => void = () => { throw new Error("Sinal de início indisponível."); };
  let liberarResposta: () => void = () => { throw new Error("Sinal de liberação indisponível."); };
  const iniciou = new Promise<void>(resolve => { avisarInicio = resolve; });
  const aguardando = new Promise<void>(resolve => { liberarResposta = resolve; });
  const ids: string[] = [];
  const drenagem = drenarFilaLocal(db, escopo, async item => {
    ids.push(item.client_mutation_id);
    if (item.client_mutation_id === primeira.julgamento.client_mutation_id) { avisarInicio(); await aguardando; }
    const resposta = ok();
    return item.cancelamento ? { ...resposta, corpo: { ...resposta.corpo, desfeito: true } } : resposta;
  });
  await iniciou;
  const segunda = await registrarArmadaLocal(db, escopo, "REPETICAO", { permitirDesfazer: true });
  const restaurado = await desfazerArmadaLocal(db, escopo, segunda.julgamento.client_mutation_id);
  expect(restaurado.fila[0]).toMatchObject({ ponteiro: { competidor_id: b, numero_tentativa: 1 } });
  liberarResposta();
  expect(await drenagem).toEqual({ estado: "VAZIA", enviados: 2 });
  expect(ids).toEqual([primeira.julgamento.client_mutation_id, segunda.julgamento.client_mutation_id]);
});
