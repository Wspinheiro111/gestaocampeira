import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { v7 } from "uuid";
import type { PatrocinadorMidia, RetratoOverlay } from "@gestao-campeira/contracts";
import { acompanharMidia } from "../src/lib/acompanhar-midia";
import type { SituacaoMidia } from "../src/lib/acompanhar-midia";
import { ErroHttp } from "../src/lib/api";
import { armadaNova, enderecoImagem, marcasDoIntegrante, paginar, posicaoDaVez, rotuloVolta, sequenciaPatrocinadores, situacaoLinha } from "../src/lib/telas-midia";

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); });
afterEach(() => { vi.useRealTimers(); });

it("não deixa número velho passar por atual e volta sozinho quando o serviço responde", async () => {
  let resposta: () => Promise<number> = () => Promise.resolve(1);
  const historico: Array<SituacaoMidia<number>> = [];
  const controle = acompanharMidia({ ler: () => resposta(), aoMudar: (situacao) => { historico.push(situacao); } });
  const ultima = () => { const situacao = historico.at(-1); if (!situacao) throw new Error("Nenhuma situação publicada."); return { retrato: situacao.retrato, estado: situacao.estado }; };
  await controle.atualizar();
  expect(ultima()).toEqual({ retrato: 1, estado: "VIVO" });
  // Uma queda curta não pisca a tela.
  resposta = () => Promise.reject(new Error("sem rede"));
  await vi.advanceTimersByTimeAsync(9000);
  expect(ultima()).toEqual({ retrato: 1, estado: "VIVO" });
  await vi.advanceTimersByTimeAsync(7000);
  expect(ultima()).toEqual({ retrato: 1, estado: "ANTIGO" });
  resposta = () => Promise.resolve(2);
  await vi.advanceTimersByTimeAsync(5000);
  expect(ultima()).toEqual({ retrato: 2, estado: "VIVO" });
  // Em conferência o serviço recusa a leitura: nenhum número continua na tela.
  resposta = () => Promise.reject(new ErroHttp(409, "em conferência"));
  await vi.advanceTimersByTimeAsync(5000);
  expect(ultima()).toEqual({ retrato: null, estado: "CONFERENCIA" });
  resposta = () => Promise.resolve(3);
  await vi.advanceTimersByTimeAsync(5000);
  expect(ultima()).toEqual({ retrato: 3, estado: "VIVO" });
  controle.encerrar();
  const total = historico.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(historico).toHaveLength(total);
});

it("espera o rodeio existir quando a tela é aberta antes dele", async () => {
  let existe = false;
  const estados: string[] = [];
  const controle = acompanharMidia({ ler: () => existe ? Promise.resolve("retrato") : Promise.reject(new ErroHttp(404, "não encontrada")), aoMudar: ({ estado }) => { estados.push(estado); } });
  await controle.atualizar();
  expect(estados).toEqual(["NAO_ENCONTRADA"]);
  existe = true;
  await vi.advanceTimersByTimeAsync(5000);
  expect(estados.at(-1)).toBe("VIVO");
  controle.encerrar();
});

it("com a aba escondida para de consultar, mesmo com uma consulta em curso, e volta ao ser vista", async () => {
  let leituras = 0, responder: () => void = () => undefined;
  const controle = acompanharMidia({ ler: () => { leituras++; return new Promise<number>((resolver) => { responder = () => resolver(leituras); }); }, aoMudar: () => undefined });
  const primeira = controle.atualizar();
  controle.pausar(); responder(); await primeira;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(leituras).toBe(1);
  const segunda = controle.atualizar(); responder(); await segunda;
  expect(leituras).toBe(2);
  await vi.advanceTimersByTimeAsync(5000);
  expect(leituras).toBe(3);
  controle.encerrar();
});

it("reveza patrocinadores pelo peso sem repetir o mesmo em seguida", () => {
  const empresa = (nome: string, peso: number): PatrocinadorMidia => ({ id: v7(), nome, cota: "OURO", logo: null, banner: null, peso });
  const [a, b, c] = [empresa("A", 3), empresa("B", 2), empresa("C", 1)];
  const nomes = sequenciaPatrocinadores([a, b, c]).map(({ nome }) => nome);
  expect([...nomes].sort()).toEqual(["A", "A", "A", "B", "B", "C"]);
  for (const [indice, nome] of nomes.entries()) expect(nome).not.toBe(nomes[indice + 1]);
  // Com um único patrocinador não há o que revezar; peso exagerado não esconde os demais.
  expect(sequenciaPatrocinadores([a]).every(({ nome }) => nome === "A")).toBe(true);
  expect(sequenciaPatrocinadores([empresa("Z", 1000), b]).map(({ nome }) => nome)).toContain("B");
  expect(sequenciaPatrocinadores([])).toEqual([]);
  expect(posicaoDaVez(6, 10, 10_000 * 13)).toBe(1); expect(posicaoDaVez(0, 10, 5)).toBe(0);
  expect(enderecoImagem("https://hub:4443", "/api/v1/midia/patrocinadores/x/logo?v=1")).toBe("https://hub:4443/api/v1/midia/patrocinadores/x/logo?v=1");
  expect(enderecoImagem("https://hub:4443", "/demo/a.svg")).toBe("/demo/a.svg"); expect(enderecoImagem("https://hub:4443", null)).toBeNull();
});

it("mostra as casas da armada e nomeia volta e situação sem inventar resultado", () => {
  const armada = (numero: number, resultado: "POSITIVA" | "NEGATIVA" | "REPETICAO" | "WO") => ({ numero, resultado, revisada: false });
  expect(marcasDoIntegrante({ competidor_id: v7(), limite: 4, armadas: [armada(1, "POSITIVA"), armada(2, "REPETICAO"), armada(3, "WO")] })).toEqual(["POSITIVA", "NEGATIVA", "PENDENTE", "PENDENTE"]);
  expect(rotuloVolta({ numero: 2, voltas_classificatorias: 3, fase: "CLASSIFICATORIA", forca: null })).toBe("Volta 2 de 3");
  expect(rotuloVolta({ numero: 1, voltas_classificatorias: 1, fase: "FORCA_FINAL", forca: "A" })).toBe("Final · Força A · volta 1");
  expect(rotuloVolta({ numero: 4, voltas_classificatorias: 1, fase: "MATA_MATA", forca: null })).toBe("Mata-mata · volta 4");
  expect(situacaoLinha({ resultado: null, forca: null })).toBe(""); expect(situacaoLinha({ resultado: "SEGUE", forca: "B" })).toBe("Força B"); expect(situacaoLinha({ resultado: "ELIMINADA", forca: null })).toBe("Eliminada");
  expect(paginar([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]); expect(paginar([], 2)).toEqual([]);
});

it("destaca só a armada publicada depois que a tela abriu", () => {
  const equipe = { id: v7(), nomeExibicao: "Fulano", entidadeNome: null, cidadeUf: null }, volta = v7();
  const retrato = (voltaId: string, ...ids: string[]): RetratoOverlay => ({
    gerado_em: "2026-12-22T12:00:00.000Z", intervalo_rotacao_segundos: 10, brete: null, campeas: [], patrocinadores: [],
    rodeio: { id: v7(), nome: "Rodeio", entidade: "CTG", cidade_uf: "Santo Ângelo/RS", data_inicio: "2026-12-22", status: "EM_ANDAMENTO" }, cancha: { id: v7(), nome: "Cancha 1", codigo: "C1" },
    volta: { id: voltaId, modalidade_id: v7(), modalidade: "Laço Dupla", numero: 1, voltas_classificatorias: 1, fase: "CLASSIFICATORIA", forca: null, situacao: "EM_ANDAMENTO", homologada_em: null, acordo_racha: false, total_equipes: 1, equipes_concluidas: 0 },
    ultimas: ids.map((julgamento_id) => ({ julgamento_id, numero: 1, resultado: "POSITIVA", revisada: false, codigo: "ON-1", competidor: equipe, positivas_equipe: 1 })),
  });
  const [x, y] = [v7(), v7()];
  expect(armadaNova(null, retrato(volta, x))).toBeNull();
  expect(armadaNova(retrato(volta, x), retrato(volta, x))).toBeNull();
  expect(armadaNova(retrato(volta, x), retrato(volta, y, x))?.julgamento_id).toBe(y);
  // Armada desfeita some da lista: a anterior volta ao topo sem virar novidade.
  expect(armadaNova(retrato(volta, y, x), retrato(volta, x))).toBeNull();
  expect(armadaNova(retrato(volta, x), retrato(v7(), y))).toBeNull();
});
