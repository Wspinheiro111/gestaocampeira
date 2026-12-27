import { abrirBanco, apagarBancos, ok, preparar } from "./apoio-jurado";
import { Dexie } from "dexie";
import { afterEach, expect, it } from "vitest";
import { v7 } from "uuid";
import type { AncoraHistorico, ConfirmacaoJurado, SituacaoArmada } from "@gestao-campeira/contracts";
import { adotarHistoricoDoHub, ARMADAS_POR_CONSULTA, concluirDecididas, localizarAusentes, montarDesconsideracao, tentarNovamente } from "../src/lib/conferencia-jurado";
import type { ConsultarArmadas } from "../src/lib/conferencia-jurado";
import { drenarFilaLocal, ErroHistoricoDivergente, guardarRetrato, lerAncora, lerRetrato, listarFilaLocal, registrarArmadaLocal } from "../src/lib/offline-db";
import type { ContextoEnvio, EnviarArmada, EstadoJurado } from "../src/lib/offline-db";

afterEach(apagarBancos);
const evento = (seq: number): AncoraHistorico => ({ seq, client_mutation_id: v7() });
const naReferencia = (estado: EstadoJurado, ancora: AncoraHistorico, conferida: EstadoJurado["ancora_conferida"] = null): EstadoJurado => ({ ...estado, cursor_seq: ancora.seq, ancora, ancora_conferida: conferida });
const aceitar = (confirmacao?: ConfirmacaoJurado) => { const base = ok(); return { ...base, corpo: { ...base.corpo, ...(confirmacao ? { confirmacao } : {}) } }; };
const responder = (situacao: (id: string) => SituacaoArmada["situacao"]): ConsultarArmadas => (ids) => Promise.resolve(ids.map((id) => ({ client_mutation_id: id, situacao: situacao(id), resultado_ativo: null })));
const naoEnviar: EnviarArmada = () => { throw new Error("não deve enviar"); };

it("abre o banco da versão anterior sem perder fila, identificador do aparelho nem retrato", async () => {
  const { db: atual, estado, escopo } = preparar();
  await guardarRetrato(atual, estado); const { julgamento } = await registrarArmadaLocal(atual, escopo, "POSITIVA");
  const [item] = await listarFilaLocal(atual, escopo), registro = (await atual.estados.toArray())[0], dispositivo = await atual.configuracoes.get("device_id");
  if (!registro || !item) throw new Error("Preparação incompleta.");
  const nome = `teste-jurado-antigo-${v7()}`, antigo = new Dexie(nome);
  antigo.version(1).stores({ estados: "&chave,[tenant_id+rodeio_id+cancha_id]", local_outbox: "++ordem,&client_mutation_id,[tenant_id+rodeio_id+cancha_id]", configuracoes: "&chave" });
  const { ancora: _ancora, ancora_conferida: _conferida, ...retratoAntigo } = registro.retrato;
  await antigo.table("estados").add({ ...registro, retrato: retratoAntigo }); await antigo.table("local_outbox").add(item); await antigo.table("configuracoes").add(dispositivo);
  antigo.close();
  const db = abrirBanco(nome);
  expect((await lerRetrato(db, escopo))?.retrato).toMatchObject({ ancora: null, ancora_conferida: null, cursor_seq: 10 });
  expect(await listarFilaLocal(db, escopo)).toEqual([item]);
  const seguinte = await registrarArmadaLocal(db, escopo, "NEGATIVA");
  expect(seguinte.julgamento.device_id).toBe(julgamento.device_id);
  // Hub ainda não atualizado: responde sem os dados de continuidade e o comportamento anterior se mantém.
  expect(await drenarFilaLocal(db, escopo, async () => ok())).toEqual({ estado: "VAZIA", enviados: 2 });
  await expect(registrarArmadaLocal(db, escopo, "POSITIVA")).rejects.toThrow(/Atualize/);
});

it("segue lançando depois da última confirmação mesmo que o Hub caia em seguida", async () => {
  const { db, estado, escopo, b, c } = preparar(), inicial = evento(10);
  await guardarRetrato(db, naReferencia(estado, inicial));
  await registrarArmadaLocal(db, escopo, "POSITIVA"); const { retrato: projetado } = await registrarArmadaLocal(db, escopo, "POSITIVA");
  const contextos: ContextoEnvio[] = [], eventos = [evento(11), evento(14)];
  const resultado = await drenarFilaLocal(db, escopo, async (_item, contexto) => {
    contextos.push(contexto);
    const atual = eventos[contextos.length - 1];
    if (!atual) throw new Error("Envio inesperado.");
    // Entre a armada e o retrato o Hub pode ter registrado outros eventos da cancha, como a chamada da equipe seguinte.
    return aceitar({ evento: atual, ancora_conferida: contexto.ancora && { ...contexto.ancora, reconhecida: true }, retrato: contexto.confirmacao === "retrato" ? naReferencia(projetado, evento(15)) : null });
  });
  expect(contextos).toEqual([{ confirmacao: "evento", ancora: inicial }, { confirmacao: "retrato", ancora: eventos[0] }]);
  expect(resultado).toMatchObject({ estado: "VAZIA", enviados: 2, retrato: { cursor_seq: 15 } });
  expect(await lerAncora(db, escopo)).toMatchObject({ seq: 15, divergente_em: null });
  expect(await lerRetrato(db, escopo)).toMatchObject({ precisa_reconciliar: false });
  // Hub fora do ar: o próximo laçador vem do retrato que já inclui as armadas confirmadas.
  expect((await registrarArmadaLocal(db, escopo, "NEGATIVA")).julgamento).toMatchObject({ competidor_id: b, numero_tentativa: 2 });
  expect((await registrarArmadaLocal(db, escopo, "POSITIVA")).julgamento).toMatchObject({ competidor_id: c, numero_tentativa: 1 });
});

it("mantém os lançamentos parados quando a confirmação não traz um retrato confiável", async () => {
  const casos: ((estado: EstadoJurado, confirmado: AncoraHistorico) => EstadoJurado | null)[] = [
    () => null,
    (estado, confirmado) => ({ ...naReferencia(estado, confirmado), usuario_id: v7() }),
    (estado) => naReferencia(estado, evento(10)),
    (estado, confirmado) => ({ ...naReferencia(estado, confirmado), fila: estado.fila.map((item) => ({ ...item, status: "NA_BRETE" as const })) }),
  ];
  for (const montar of casos) {
    const { db, estado, escopo } = preparar(), inicial = evento(10), confirmado = evento(11);
    await guardarRetrato(db, naReferencia(estado, inicial)); const { retrato } = await registrarArmadaLocal(db, escopo, "POSITIVA");
    // A armada foi confirmada de qualquer forma; só o retrato é descartado.
    expect(await drenarFilaLocal(db, escopo, async () => aceitar({ evento: confirmado, ancora_conferida: { ...inicial, reconhecida: true }, retrato: montar(retrato, confirmado) }))).toEqual({ estado: "VAZIA", enviados: 1 });
    expect((await lerRetrato(db, escopo))?.precisa_reconciliar).toBe(true);
    await expect(registrarArmadaLocal(db, escopo, "POSITIVA")).rejects.toThrow(/Atualize/);
    await guardarRetrato(db, naReferencia(retrato, evento(12), { ...confirmado, reconhecida: true }));
    await registrarArmadaLocal(db, escopo, "POSITIVA");
  }
});

it("não lança para quem o jurado não estava vendo", async () => {
  const { db, estado, escopo, a, b } = preparar();
  await guardarRetrato(db, estado);
  const inscricao = estado.fila[0]?.inscricao_id ?? "", vista = { inscricao_id: inscricao, competidor_id: a, numero_tentativa: 1 };
  await registrarArmadaLocal(db, escopo, "POSITIVA", { esperado: vista });
  await expect(registrarArmadaLocal(db, escopo, "POSITIVA", { esperado: vista })).rejects.toThrow(/brete mudou/);
  expect(await listarFilaLocal(db, escopo)).toHaveLength(1);
  await registrarArmadaLocal(db, escopo, "POSITIVA", { esperado: { ...vista, competidor_id: b } });
});

it("para tudo quando o Hub não reconhece o histórico e volta sozinho se ele reconhecer de novo", async () => {
  const { db, estado, escopo } = preparar(), conhecida = evento(20);
  await guardarRetrato(db, naReferencia(estado, conhecida)); await registrarArmadaLocal(db, escopo, "POSITIVA");
  expect(await drenarFilaLocal(db, escopo, async () => ({ status: 409, corpo: { erro: "O Hub não reconhece o histórico.", codigo: "HISTORICO_DIVERGENTE" } }))).toEqual({ estado: "DIVERGENTE", enviados: 0 });
  // O Hub não julgou a armada: ela continua pendente, sem virar recusa.
  expect(await listarFilaLocal(db, escopo)).toMatchObject([{ estado: "PENDENTE", mensagem: null }]);
  await expect(registrarArmadaLocal(db, escopo, "POSITIVA")).rejects.toThrow(ErroHistoricoDivergente);
  expect(await drenarFilaLocal(db, escopo, naoEnviar)).toEqual({ estado: "DIVERGENTE", enviados: 0 });
  db.close(); await db.open();
  await expect(registrarArmadaLocal(db, escopo, "POSITIVA")).rejects.toThrow(ErroHistoricoDivergente);
  await expect(guardarRetrato(db, naReferencia(estado, evento(21), { ...conhecida, reconhecida: true }))).rejects.toThrow(/pendentes/);
  expect((await lerAncora(db, escopo))?.divergente_em).toBeNull();
  expect(await drenarFilaLocal(db, escopo, async () => aceitar())).toEqual({ estado: "VAZIA", enviados: 1 });
});

it("um número de sequência maior não basta para aceitar o retrato de um Hub restaurado", async () => {
  const { db, estado, escopo } = preparar(), conhecida = evento(20);
  await guardarRetrato(db, naReferencia(estado, conhecida));
  // Sem a conferência não há prova para nenhum lado: o retrato é recusado, mas não se acusa o Hub.
  await expect(guardarRetrato(db, naReferencia(estado, evento(25)))).rejects.toThrow(/não reflete/);
  expect((await lerAncora(db, escopo))?.divergente_em).toBeNull();
  await expect(guardarRetrato(db, naReferencia(estado, evento(25), { ...conhecida, reconhecida: false }))).rejects.toThrow(ErroHistoricoDivergente);
  expect(await lerAncora(db, escopo)).toMatchObject({ ...conhecida, divergente_em: expect.any(String) });
  expect((await lerRetrato(db, escopo))?.retrato.cursor_seq).toBe(20);
  const outro = preparar(); await guardarRetrato(outro.db, naReferencia(outro.estado, conhecida));
  await expect(guardarRetrato(outro.db, naReferencia(outro.estado, evento(20)))).rejects.toThrow(ErroHistoricoDivergente);
});

it("explica a recusa, reenvia a mesma armada e só tira da fila o que o Hub diz que foi decidido", async () => {
  const { db, estado, escopo } = preparar();
  await guardarRetrato(db, naReferencia(estado, evento(10)));
  const { julgamento } = await registrarArmadaLocal(db, escopo, "POSITIVA"); await registrarArmadaLocal(db, escopo, "NEGATIVA");
  const recusar: EnviarArmada = async () => ({ status: 409, corpo: { erro: "Esta equipe não está na brete." } });
  await drenarFilaLocal(db, escopo, recusar);
  expect((await listarFilaLocal(db, escopo))[0]).toMatchObject({ estado: "BLOQUEADO", mensagem: "Esta equipe não está na brete." });
  await tentarNovamente(db, escopo, julgamento.client_mutation_id);
  await expect(tentarNovamente(db, escopo, julgamento.client_mutation_id)).rejects.toThrow(/não está mais/);
  const enviados: string[] = [];
  await drenarFilaLocal(db, escopo, async (item, contexto) => { enviados.push(item.client_mutation_id); return recusar(item, contexto); });
  expect(enviados).toEqual([julgamento.client_mutation_id]);
  // Sem decisão da comissão nada muda; uma resposta incompleta também não é conclusão.
  expect(await concluirDecididas(db, escopo, responder(() => "DESCONHECIDA"))).toBe(0);
  await expect(concluirDecididas(db, escopo, () => Promise.resolve([]))).rejects.toThrow(/não respondeu/);
  expect(await listarFilaLocal(db, escopo)).toHaveLength(2);
  const pedido = montarDesconsideracao(await listarFilaLocal(db, escopo), "333333", "  Equipe chamada por engano  ");
  expect(pedido).toMatchObject({ motivo: "Equipe chamada por engano", device_id: julgamento.device_id, armadas: [{ juiz_id: escopo.usuario_id, julgamento, cancelamento: null }, { julgamento: { resultado_binario: "NEGATIVA" } }] });
  expect(await concluirDecididas(db, escopo, responder(() => "DESCONSIDERADA"))).toBe(1);
  expect(await db.arquivo.get(julgamento.client_mutation_id)).toMatchObject({ situacao: "DESCONSIDERADA", item: { julgamento } });
  expect(await listarFilaLocal(db, escopo)).toMatchObject([{ estado: "PENDENTE", julgamento: { resultado_binario: "NEGATIVA" } }]);
  expect((await lerRetrato(db, escopo))?.precisa_reconciliar).toBe(true);
});

it("arquiva o conflito somente depois da revisão da comissão", async () => {
  const { db, estado, escopo } = preparar();
  await guardarRetrato(db, naReferencia(estado, evento(10))); const { julgamento } = await registrarArmadaLocal(db, escopo, "POSITIVA");
  expect((await drenarFilaLocal(db, escopo, async () => ({ status: 201, corpo: { julgamento_id: v7(), julgamento_ativo_id: v7(), proxima_inscricao_id: null, conflito: true, confirmacao: null } }))).estado).toBe("CONFLITO");
  expect(await concluirDecididas(db, escopo, responder(() => "CONFLITO_PENDENTE"))).toBe(0);
  await expect(tentarNovamente(db, escopo, julgamento.client_mutation_id)).rejects.toThrow(/não está mais/);
  expect(await concluirDecididas(db, escopo, responder(() => "REGISTRADA"))).toBe(1);
  expect(await db.arquivo.get(julgamento.client_mutation_id)).toMatchObject({ situacao: "CONFLITO_REVISADO" });
});

it("devolve à fila, na ordem original, o que um Hub restaurado perdeu", async () => {
  const { db, estado, escopo } = preparar(), inicial = evento(10);
  await guardarRetrato(db, naReferencia(estado, inicial));
  const ids: string[] = []; let anterior = inicial, projetado = estado;
  for (const resultado of ["POSITIVA", "REPETICAO", "NEGATIVA"] as const) {
    const lancada = await registrarArmadaLocal(db, escopo, resultado); ids.push(lancada.julgamento.client_mutation_id); projetado = lancada.retrato;
    const proximo = evento(anterior.seq + 1), conferida = { ...anterior, reconhecida: true };
    await drenarFilaLocal(db, escopo, async () => aceitar({ evento: proximo, ancora_conferida: conferida, retrato: naReferencia(lancada.retrato, proximo) })); anterior = proximo;
  }
  const pendente = await registrarArmadaLocal(db, escopo, "POSITIVA"); ids.push(pendente.julgamento.client_mutation_id);
  expect((await drenarFilaLocal(db, escopo, async () => ({ status: 409, corpo: { erro: "O Hub não reconhece o histórico.", codigo: "HISTORICO_DIVERGENTE" } }))).estado).toBe("DIVERGENTE");
  // A cópia tinha só a primeira armada.
  const ausentes = await localizarAusentes(db, escopo, responder((id) => id === ids[0] ? "REGISTRADA" : "DESCONHECIDA"));
  expect(ausentes.map((item) => item.client_mutation_id)).toEqual(ids.slice(1, 3));
  const restaurado = naReferencia(estado, evento(11), { ...anterior, reconhecida: false });
  await expect(adotarHistoricoDoHub(db, escopo, { ...restaurado, ancora_conferida: { ...anterior, reconhecida: true } }, ausentes)).rejects.toThrow(/mudou/);
  expect(await listarFilaLocal(db, escopo)).toHaveLength(1);
  await adotarHistoricoDoHub(db, escopo, restaurado, ausentes);
  expect((await listarFilaLocal(db, escopo)).map((item) => [item.client_mutation_id, item.estado])).toEqual(ids.slice(1).map((id) => [id, "PENDENTE"]));
  expect(await db.ocorrencias.toArray()).toMatchObject([{ tipo: "HISTORICO_DO_HUB_TROCADO", ancora_anterior: anterior, ancora_adotada: restaurado.ancora, armadas_reenviadas: ids.slice(1, 3) }]);
  await expect(registrarArmadaLocal(db, escopo, "POSITIVA")).rejects.toThrow(/Atualize/);
  const enviados: string[] = []; let seq = 11;
  const resultado = await drenarFilaLocal(db, escopo, async (item, contexto) => {
    enviados.push(item.client_mutation_id); const atual = evento(++seq);
    return aceitar({ evento: atual, ancora_conferida: contexto.ancora && { ...contexto.ancora, reconhecida: true }, retrato: contexto.confirmacao === "retrato" ? naReferencia(pendente.retrato, atual) : null });
  });
  expect(resultado).toMatchObject({ estado: "VAZIA", enviados: 3 }); expect(enviados).toEqual(ids.slice(1));
  expect(projetado.fila[0]?.armadas).toHaveLength(3);
  expect((await db.arquivo.toArray()).every((item) => item.situacao === "CONFIRMADA")).toBe(true);
  await registrarArmadaLocal(db, escopo, "POSITIVA");
});

it("confere o arquivo em lotes que o Hub aceita", async () => {
  const { db, estado, escopo } = preparar();
  await guardarRetrato(db, estado); await registrarArmadaLocal(db, escopo, "POSITIVA"); await drenarFilaLocal(db, escopo, async () => aceitar());
  const [modelo] = await db.arquivo.toArray();
  if (!modelo) throw new Error("Arquivo ausente.");
  for (let i = 0; i < ARMADAS_POR_CONSULTA + 5; i++) await db.arquivo.add({ ...modelo, client_mutation_id: v7(), ordem_fila: 100 + i });
  const lotes: number[] = [];
  const ausentes = await localizarAusentes(db, escopo, (ids) => { lotes.push(ids.length); return responder(() => "DESCONHECIDA")(ids); });
  expect(lotes).toEqual([ARMADAS_POR_CONSULTA, 6]); expect(ausentes).toHaveLength(ARMADAS_POR_CONSULTA + 6);
});
