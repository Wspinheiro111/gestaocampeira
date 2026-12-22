import type { EstadoNarrador } from "@gestao-campeira/contracts";
import { ErroHttp } from "./api";

export type Acompanhamento = {
  estado: EstadoNarrador | null;
  /** Verdadeiro somente enquanto o Hub confirma o retrato; dado antigo nunca passa por atual. */
  confirmado: boolean;
  recebidoEm: number | null;
  mensagem: string | null;
  /** O histórico do Hub recuou: sinal de backup restaurado ou de troca de equipamento. */
  regrediu: boolean;
};
type Opcoes = {
  ler: (sinal: AbortSignal) => Promise<EstadoNarrador>;
  aoMudar: (situacao: Acompanhamento) => void;
  aoRecusar: (erro: ErroHttp) => void;
  intervaloMs?: number; validadeMs?: number; limiteMs?: number;
};

/**
 * Mantém o retrato da cancha em dia. Avisos em tempo real apenas pedem nova consulta: a tela nunca monta
 * a fila a partir de mensagens soltas, que podem chegar fora de ordem ou se perder.
 */
export function acompanharCancha({ ler, aoMudar, aoRecusar, intervaloMs = 4000, validadeMs = 10_000, limiteMs = 5000 }: Opcoes) {
  let situacao: Acompanhamento = { estado: null, confirmado: false, recebidoEm: null, mensagem: null, regrediu: false };
  let encerrado = false, repetir = false, falhas = 0;
  let emCurso: Promise<void> | null = null;
  let proxima: ReturnType<typeof setTimeout> | undefined, validade: ReturnType<typeof setTimeout> | undefined;
  let cancelar: AbortController | null = null;
  const publicar = (mudanca: Partial<Acompanhamento>) => { situacao = { ...situacao, ...mudanca }; aoMudar(situacao); };

  async function consultar(): Promise<void> {
    do {
      repetir = false;
      const controle = new AbortController(); cancelar = controle;
      const prazo = setTimeout(() => controle.abort(), limiteMs);
      try {
        const estado = await ler(controle.signal);
        if (encerrado) return;
        falhas = 0;
        const anterior = situacao.estado;
        clearTimeout(validade);
        validade = setTimeout(() => publicar({ confirmado: false, mensagem: "O Hub parou de responder." }), validadeMs);
        publicar({ estado, confirmado: true, recebidoEm: Date.now(), mensagem: null, regrediu: situacao.regrediu || (anterior !== null && estado.cursor_seq < anterior.cursor_seq) });
      } catch (falha) {
        if (encerrado) return;
        if (falha instanceof ErroHttp && [401, 403, 404].includes(falha.status)) { encerrar(); aoRecusar(falha); return; }
        falhas++; clearTimeout(validade);
        publicar({ confirmado: false, mensagem: falha instanceof ErroHttp ? falha.message : "Sem conexão com o Hub." });
      } finally { clearTimeout(prazo); if (cancelar === controle) cancelar = null; }
    } while (repetir && !encerrado);
  }
  /** Avisos seguidos viram no máximo uma consulta em curso e outra logo depois. */
  function atualizar(): Promise<void> {
    if (encerrado) return Promise.resolve();
    if (emCurso) { repetir = true; return emCurso; }
    clearTimeout(proxima);
    emCurso = consultar().finally(() => {
      emCurso = null;
      if (!encerrado) proxima = setTimeout(() => { void atualizar(); }, falhas ? Math.min(intervaloMs, 1000 * falhas) : intervaloMs);
    });
    return emCurso;
  }
  function encerrar(): void { encerrado = true; clearTimeout(proxima); clearTimeout(validade); cancelar?.abort(); }
  /** Conferência no instante do toque: temporizadores podem atrasar com a tela apagada. */
  const valido = () => situacao.confirmado && situacao.recebidoEm !== null && Math.abs(Date.now() - situacao.recebidoEm) <= validadeMs;
  return { atualizar, encerrar, valido };
}
