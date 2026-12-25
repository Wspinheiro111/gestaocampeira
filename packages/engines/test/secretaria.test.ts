import { expect, it } from "vitest";
import {
  calculateAgeOnDate, generateRestSafeOrder, insertIntoLiveQueue, sanitizePublicCompetidor, validarLgpdMenor,
  verificarDescanso,
} from "../src/index.js";
import type { EntradaOrdem, PosicaoOrdem } from "../src/index.js";

const equipe = (id: string, competidor_id = id, chave_cavalo_compartilhado?: string): EntradaOrdem => ({
  id, membros: [{ competidor_id, chave_cavalo_compartilhado }],
});

it("sorteia de forma determinística com descanso entre pai e filho no mesmo cavalo", () => {
  const entradas = [equipe("pai", "p", "cavalo"), equipe("filho", "f", "cavalo"), equipe("x"), equipe("y"), equipe("z")];
  const ordem = generateRestSafeOrder(entradas, 2, 2026);
  expect(generateRestSafeOrder(entradas, 2, 2026)).toEqual(ordem);
  expect(Math.abs(ordem.findIndex(({ id }) => id === "pai") - ordem.findIndex(({ id }) => id === "filho"))).toBeGreaterThan(2);
});

it("refaz os desempates quando o primeiro sorteio trava apesar de existir uma fila válida", () => {
  const entradas = [
    equipe("A", "c8"),
    { id: "B", membros: [{ competidor_id: "c8" }, { competidor_id: "c5" }] },
    equipe("C", "c7"),
    equipe("D", "c7"),
    { id: "E", membros: [{ competidor_id: "c1" }, { competidor_id: "c7" }] },
    { id: "F", membros: [{ competidor_id: "c5" }, { competidor_id: "c4" }] },
    equipe("G", "c2"),
  ];
  const fila = generateRestSafeOrder(entradas, 2, 1);
  expect(fila).toEqual(generateRestSafeOrder(entradas, 2, 1));
  expect(fila.map(({ id }) => id).sort()).toEqual(entradas.map(({ id }) => id));
  for (const [posicao, entrada] of fila.entries()) {
    const vizinhas = fila.slice(posicao + 1, posicao + 3);
    const competidoresVizinhos = vizinhas.flatMap(({ membros }) => membros.map(({ competidor_id }) => competidor_id));
    for (const { competidor_id } of entrada.membros) expect(competidoresVizinhos).not.toContain(competidor_id);
  }
  expect(() => generateRestSafeOrder([equipe("A", "c8"), equipe("B", "c8")], 2, 1)).toThrow(/descanso configurado/);
});

it("encaixa inscrição de porteira aberta após a brete e as próximas três chamadas", () => {
  const fila: PosicaoOrdem<EntradaOrdem>[] = [
    { entrada: equipe("a"), status: "CONCLUIDO" },
    { entrada: equipe("b"), status: "NA_BRETE" },
    ...["c", "d", "e", "f", "g"].map((id): PosicaoOrdem<EntradaOrdem> => ({ entrada: equipe(id), status: "AGUARDANDO" })),
  ];
  const resultado = insertIntoLiveQueue(fila, equipe("nova", "e"), 2);
  expect(resultado?.fila.map(({ entrada }) => entrada.id)).toEqual(["a", "b", "c", "d", "e", "f", "g", "nova"]);
  expect(resultado?.fila.slice(0, 5)).toEqual(fila.slice(0, 5));
});

it("não conta equipe pulada nem W.O. assinado como descanso ao encaixar", () => {
  const na = (id: string, status: PosicaoOrdem<EntradaOrdem>["status"], chamado_em?: string | null, cavalo?: string): PosicaoOrdem<EntradaOrdem> =>
    ({ entrada: equipe(id, id, cavalo), status, ...(chamado_em === undefined ? {} : { chamado_em }) });
  const espera = (quantidade: number) => Array.from({ length: quantidade }, (_, i) => na(`e${i}`, "AGUARDANDO"));
  const nova = equipe("nova", "n", "H");
  const posicao = (fila: PosicaoOrdem<EntradaOrdem>[], descanso: number) => insertIntoLiveQueue(fila, nova, descanso)?.posicao ?? null;
  const comPulados = (quantidade: number) => [na("a", "CONCLUIDO", undefined, "H"), na("p1", "PULADO"), na("p2", "PULADO"), na("p3", "PULADO"), na("b", "NA_BRETE"), ...espera(quantidade)];
  // Só a brete e três equipes correm no meio: quatro chamadas, e não as sete posições que a fila mostra.
  expect(posicao(comPulados(3), 7)).toBeNull();
  expect(posicao(comPulados(3), 4)).toBe(9);
  expect(posicao(comPulados(6), 7)).toBe(12);
  // O cavalo da própria equipe pulada não correu, então não pede descanso.
  expect(posicao([na("a", "CONCLUIDO"), na("p", "PULADO", null, "H"), na("b", "NA_BRETE"), ...espera(3)], 7)).toBe(7);
  // Quem saiu por W.O. está concluído sem nunca ter sido chamado.
  expect(posicao([na("a", "CONCLUIDO", "2026-12-05T10:00:00.000Z", "H"), na("w", "CONCLUIDO", null), na("b", "NA_BRETE", "2026-12-05T10:05:00.000Z"), ...espera(3)], 5)).toBeNull();
  // Rechamada corre fora da posição do sorteio: A foi a última a laçar, embora seja a primeira da lista.
  expect(posicao([na("a", "CONCLUIDO", "2026-12-05T10:10:00.000Z", "H"), na("c", "CONCLUIDO", "2026-12-05T10:00:00.000Z"), na("d", "CONCLUIDO", "2026-12-05T10:05:00.000Z"), na("b", "NA_BRETE", "2026-12-05T10:15:00.000Z"), ...espera(3)], 5)).toBeNull();
  // Quem está na brete conta sempre, ainda que o horário da chamada não tenha sido gravado.
  expect(posicao([na("c", "CONCLUIDO", "2026-12-05T10:00:00.000Z"), na("b", "NA_BRETE", null, "H"), ...espera(3)], 4)).toBeNull();
  // Quem ainda aguarda depois da vaga também respeita o intervalo, sem contar o pulado no meio.
  expect(posicao([na("b", "NA_BRETE"), ...espera(4), na("h", "AGUARDANDO", undefined, "H"), ...["x", "y"].map((id) => na(id, "AGUARDANDO"))], 2)).toBe(9);
});

it("confere o descanso pela sequência real de chamadas, e não pela posição sorteada", () => {
  const [pai, filho] = [equipe("pai", "p", "cavalo"), equipe("filho", "f", "cavalo")];
  const [x, y] = [equipe("x"), equipe("y")];
  expect(verificarDescanso([pai], [x, y, filho], 2).at(-1)).toEqual({ id: "filho", equipes_de_intervalo: 2, insuficiente: false });
  // Pular X encurta o intervalo; quem nunca foi chamado não tem intervalo a cumprir.
  expect(verificarDescanso([pai], [y, filho], 2)).toEqual([
    { id: "y", equipes_de_intervalo: null, insuficiente: false },
    { id: "filho", equipes_de_intervalo: 1, insuficiente: true },
  ]);
  // Também vale entre duas equipes que ainda aguardam e quando o mesmo laçador se repete com outro cavalo.
  expect(verificarDescanso([], [pai, equipe("repete", "p", "outro")], 1).at(-1)).toMatchObject({ equipes_de_intervalo: 0, insuficiente: true });
  expect(verificarDescanso([], [], 1)).toEqual([]);
  expect(() => verificarDescanso([pai], [filho], -1)).toThrow();
});

it("exige consentimento na data da prova e não presume idade no cadastro simplificado", () => {
  const entrada = {
    dataInicioRodeio: "2026-12-05", categoriaExigeNascimento: true, categoriaExigeResponsavel: false,
    permiteTurboSimplificado: true, dataNascimento: "2008-12-06",
  };
  expect(calculateAgeOnDate(entrada.dataNascimento, entrada.dataInicioRodeio)).toBe(17);
  expect(validarLgpdMenor(entrada).valido).toBe(false);
  expect(validarLgpdMenor({
    ...entrada,
    consentimento: {
      responsavel_legal_nome: "Responsável de teste",
      responsavel_legal_cpf: "52998224725",
      consentimento_lgpd_em: "2026-12-01T12:00:00.000Z",
      consentimento_lgpd_versao: "1",
    },
  })).toEqual({ valido: true, idade: 17 });
  expect(validarLgpdMenor({ ...entrada, dataNascimento: null, categoriaExigeNascimento: false })).toEqual({ valido: true, idade: null });
  expect(validarLgpdMenor({ ...entrada, dataNascimento: null }).valido).toBe(false);
});

it("mascara nome de menor e limita o DTO público a campos permitidos", () => {
  const competidor = {
    id: "018f7f11-0000-7000-8000-000000000001", nome: "João Pedro da Silva", apelido_cancha: null,
    isMenor: true, mascarar_nome_publico: 1 as const, entidadeNome: "CTG de Teste", cidadeUf: "Santo Ângelo/RS",
    cpf: "52998224725", telefone_whatsapp: "00000000000",
  };
  expect(sanitizePublicCompetidor(competidor)).toEqual({
    id: competidor.id, nomeExibicao: "João P. D. S.", entidadeNome: competidor.entidadeNome, cidadeUf: competidor.cidadeUf,
  });
});
