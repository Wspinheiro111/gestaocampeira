import { ErroHttp } from "./api";

export type SituacaoMidia<T> = {
  retrato: T | null;
  /**
   * VIVO: confirmado há pouco. ANTIGO: sem resposta além da validade, e nenhum número pode passar por atual.
   * CONFERENCIA: a mesa está corrigindo a volta e o serviço não publica números.
   */
  estado: "ABRINDO" | "VIVO" | "ANTIGO" | "CONFERENCIA" | "NAO_ENCONTRADA";
  recebidoEm: number | null;
};
type Opcoes<T> = { ler: (sinal: AbortSignal) => Promise<T>; aoMudar: (situacao: SituacaoMidia<T>) => void; intervaloMs?: number; validadeMs?: number; limiteMs?: number };

/** Lê uma rota pública. `no-cache` deixa o navegador reaproveitar a resposta guardada quando o serviço diz que nada mudou. */
export async function buscarMidia(endereco: string, sinal: AbortSignal): Promise<unknown> {
  const resposta = await fetch(endereco, { cache: "no-cache", redirect: "error", signal: sinal });
  if (!resposta.ok) throw new ErroHttp(resposta.status, "Leitura pública recusada.");
  return resposta.json();
}

/**
 * Mantém telão, transmissão ou portal em dia sem ninguém por perto: nunca desiste, nem quando o serviço recusa,
 * porque a tela costuma ser aberta antes do rodeio começar e fica ligada o dia inteiro.
 */
export function acompanharMidia<T>({ ler, aoMudar, intervaloMs = 5000, validadeMs = 15_000, limiteMs = 5000 }: Opcoes<T>) {
  let situacao: SituacaoMidia<T> = { retrato: null, estado: "ABRINDO", recebidoEm: null };
  let encerrado = false, pausado = false, repetir = false, falhas = 0;
  let emCurso: Promise<void> | null = null;
  let proxima: ReturnType<typeof setTimeout> | undefined, validade: ReturnType<typeof setTimeout> | undefined;
  let cancelar: AbortController | null = null;
  const publicar = (nova: SituacaoMidia<T>) => { situacao = nova; aoMudar(nova); };
  const envelhecer = () => publicar({ ...situacao, estado: "ANTIGO" });

  async function consultar(): Promise<void> {
    do {
      repetir = false;
      const controle = new AbortController(); cancelar = controle;
      const prazo = setTimeout(() => controle.abort(), limiteMs);
      try {
        const retrato = await ler(controle.signal);
        if (encerrado) return;
        falhas = 0; clearTimeout(validade); validade = setTimeout(envelhecer, validadeMs);
        publicar({ retrato, estado: "VIVO", recebidoEm: Date.now() });
      } catch (falha) {
        if (encerrado) return;
        falhas++;
        if (falha instanceof ErroHttp && (falha.status === 409 || falha.status === 404)) { clearTimeout(validade); publicar({ retrato: null, estado: falha.status === 409 ? "CONFERENCIA" : "NAO_ENCONTRADA", recebidoEm: null }); }
        // Uma falha isolada não apaga a tela: o número acabou de ser confirmado e continua valendo até o fim da validade.
        else if (situacao.recebidoEm === null || Date.now() - situacao.recebidoEm > validadeMs) { clearTimeout(validade); envelhecer(); }
      } finally { clearTimeout(prazo); if (cancelar === controle) cancelar = null; }
    } while (repetir && !encerrado);
  }
  /** Avisos seguidos viram no máximo uma consulta em curso e outra logo depois. */
  function atualizar(): Promise<void> {
    if (encerrado) return Promise.resolve();
    pausado = false;
    if (emCurso) { repetir = true; return emCurso; }
    clearTimeout(proxima);
    emCurso = consultar().finally(() => {
      emCurso = null;
      if (!encerrado && !pausado) proxima = setTimeout(() => { void atualizar(); }, falhas ? Math.min(intervaloMs, 1000 * falhas) : intervaloMs);
    });
    return emCurso;
  }
  function encerrar(): void { encerrado = true; clearTimeout(proxima); clearTimeout(validade); cancelar?.abort(); }
  /** Sem consultas enquanto ninguém vê a página: poupa a franquia do celular. */
  function pausar(): void { pausado = true; clearTimeout(proxima); }
  return { atualizar, pausar, encerrar };
}
