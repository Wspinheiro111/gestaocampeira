export interface EntradaOrdem {
  id: string;
  membros: readonly { competidor_id: string; chave_cavalo_compartilhado?: string | null }[];
}

export interface PosicaoOrdem<T extends EntradaOrdem> {
  entrada: T;
  status: "AGUARDANDO" | "NA_BRETE" | "CONCLUIDO" | "PULADO";
  locked?: boolean;
  /** Horário da chamada. Quando informado, vale a ordem em que as equipes foram chamadas; nulo em equipe concluída é quem nunca foi à brete, como no W.O. assinado. */
  chamado_em?: string | null;
}

function chavesDescanso(entrada: EntradaOrdem): Set<string> {
  const chaves = new Set<string>();
  for (const membro of entrada.membros) {
    chaves.add(`C:${membro.competidor_id}`);
    const cavalo = membro.chave_cavalo_compartilhado?.trim();
    if (cavalo) chaves.add(`H:${cavalo}`);
  }
  return chaves;
}

function mulberry32(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), seed | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function validarDescanso(minRestGap: number): void {
  if (!Number.isSafeInteger(minRestGap) || minRestGap < 0) throw new RangeError("Intervalo de descanso inválido.");
}

export function generateRestSafeOrder<T extends EntradaOrdem>(entries: readonly T[], minRestGap: number, seed: number): T[] {
  validarDescanso(minRestGap);
  if (!Number.isSafeInteger(seed)) throw new RangeError("Semente de sorteio inválida.");
  if (new Set(entries.map((entrada) => entrada.id)).size !== entries.length) throw new RangeError("Inscrição repetida no sorteio.");

  const inscricoes = entries.map((entrada) => ({ entrada, chaves: chavesDescanso(entrada) }));
  // Diversifica os desempates quando a escolha gulosa trava. Limita o trabalho síncrono no Hub.
  for (let tentativa = 0; tentativa < 16; tentativa++) {
    const ordem = sortearOrdem(inscricoes, minRestGap, ((seed | 0) + tentativa) | 0);
    if (ordem) return ordem;
  }
  throw new RangeError("O sorteio não encontrou ordem que respeite o descanso configurado.");
}

function sortearOrdem<T>(
  inscricoes: readonly { entrada: T; chaves: Set<string> }[], minRestGap: number, seed: number,
): T[] | null {
  const random = mulberry32(seed);
  const candidatas = inscricoes.slice();
  for (let i = candidatas.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const primeiro = candidatas[i];
    const segundo = candidatas[j];
    if (primeiro && segundo) {
      candidatas[i] = segundo;
      candidatas[j] = primeiro;
    }
  }

  const ordem: T[] = [];
  const ultimo = new Map<string, number>();
  const restantes = new Map<string, number>();
  for (const candidata of candidatas) {
    for (const chave of candidata.chaves) restantes.set(chave, (restantes.get(chave) ?? 0) + 1);
  }
  while (candidatas.length) {
    const posicao = ordem.length;
    let melhorIndice = -1;
    let melhorPrioridade = -1;
    for (const [indice, candidata] of candidatas.entries()) {
      if ([...candidata.chaves].some((chave) => posicao - (ultimo.get(chave) ?? -Infinity) <= minRestGap)) continue;
      const prioridade = [...candidata.chaves].reduce((total, chave) => total + (restantes.get(chave) ?? 0), 0);
      if (prioridade > melhorPrioridade) {
        melhorIndice = indice;
        melhorPrioridade = prioridade;
      }
    }
    if (melhorIndice < 0) return null;
    const [selecionada] = candidatas.splice(melhorIndice, 1);
    if (!selecionada) throw new Error("Inscrição do sorteio não encontrada.");
    for (const chave of selecionada.chaves) {
      ultimo.set(chave, posicao);
      restantes.set(chave, (restantes.get(chave) ?? 1) - 1);
    }
    ordem.push(selecionada.entrada);
  }
  return ordem;
}

export function insertIntoLiveQueue<T extends EntradaOrdem>(
  currentQueue: readonly PosicaoOrdem<T>[], newEntry: T, minRestGap: number,
): { fila: PosicaoOrdem<T>[]; posicao: number } | null {
  validarDescanso(minRestGap);
  if (currentQueue.some(({ entrada }) => entrada.id === newEntry.id)) {
    throw new RangeError("A inscrição já está na ordem.");
  }
  let ultimaTravada = -1;
  let chamadasProtegidas = 0;
  for (const [index, item] of currentQueue.entries()) {
    if (item.locked || item.status !== "AGUARDANDO") ultimaTravada = index;
    if (item.status === "NA_BRETE") chamadasProtegidas = 0;
    if (item.status === "AGUARDANDO" && chamadasProtegidas < 3) {
      ultimaTravada = index;
      chamadasProtegidas++;
    }
  }
  const chaves = chavesDescanso(newEntry);
  const conflita = ({ entrada }: PosicaoOrdem<T>) => [...chavesDescanso(entrada)].some((chave) => chaves.has(chave));
  // O descanso se mede em chamadas reais: equipe pulada ocupa posição, mas não corre.
  // Quem está na brete conta sempre, mesmo sem horário gravado, e é a chamada mais recente.
  const instante = ({ status, chamado_em }: PosicaoOrdem<T>) => chamado_em ?? (status === "NA_BRETE" ? "~" : "");
  const chamadas = currentQueue.filter(({ status, chamado_em }) => status === "NA_BRETE" || (status === "CONCLUIDO" && chamado_em !== null))
    .sort((a, b) => (instante(a) < instante(b) ? -1 : instante(a) > instante(b) ? 1 : 0)).map(conflita);
  for (let indice = ultimaTravada + 1; indice <= currentQueue.length; indice++) {
    const aguardando = (itens: readonly PosicaoOrdem<T>[]) => itens.filter(({ status }) => status === "AGUARDANDO").map(conflita);
    const antes = [...chamadas, ...aguardando(currentQueue.slice(0, indice))], depois = aguardando(currentQueue.slice(indice));
    const conflito = antes.slice(Math.max(0, antes.length - minRestGap)).some(Boolean) || depois.slice(0, minRestGap).some(Boolean);
    if (!conflito) {
      const novaPosicao: PosicaoOrdem<T> = { entrada: newEntry, status: "AGUARDANDO" };
      return {
        fila: [...currentQueue.slice(0, indice), novaPosicao, ...currentQueue.slice(indice)],
        posicao: indice + 1,
      };
    }
  }
  return null;
}

/** Confere o descanso na sequência real de chamadas, que muda quando uma equipe é pulada ou rechamada. */
export function verificarDescanso(
  chamadas: readonly EntradaOrdem[], proximas: readonly EntradaOrdem[], minRestGap: number,
): { id: string; equipes_de_intervalo: number | null; insuficiente: boolean }[] {
  validarDescanso(minRestGap);
  const ultimo = new Map<string, number>();
  const registrar = (entrada: EntradaOrdem, indice: number) => { for (const chave of chavesDescanso(entrada)) ultimo.set(chave, indice); };
  for (const [indice, entrada] of chamadas.entries()) registrar(entrada, indice);
  return proximas.map((entrada, i) => {
    const indice = chamadas.length + i;
    const anterior = Math.max(...[...chavesDescanso(entrada)].map((chave) => ultimo.get(chave) ?? -1));
    registrar(entrada, indice);
    const intervalo = anterior < 0 ? null : indice - anterior - 1;
    return { id: entrada.id, equipes_de_intervalo: intervalo, insuficiente: intervalo !== null && intervalo < minRestGap };
  });
}
