import type { z } from "zod";
import type { resultadoBinarioSchema } from "@gestao-campeira/contracts";

type Resultado = z.infer<typeof resultadoBinarioSchema>;
type ConfiguracaoSinal = { frequencia: number; duracao: number; inicio: number[]; vibracao: number | number[] };
const sinais: Record<Resultado, ConfiguracaoSinal> = {
  POSITIVA: { frequencia: 880, duracao: 0.12, inicio: [0], vibracao: 60 },
  NEGATIVA: { frequencia: 240, duracao: 0.10, inicio: [0, 0.15], vibracao: [80, 50, 80] },
  REPETICAO: { frequencia: 520, duracao: 0.14, inicio: [0], vibracao: 140 },
  FALTA: { frequencia: 240, duracao: 0.10, inicio: [0, 0.15], vibracao: [80, 50, 80] },
  WO: { frequencia: 240, duracao: 0.10, inicio: [0, 0.15], vibracao: [80, 50, 80] },
};

/** Criar e preparar durante gesto do usuário; emitir somente após gravar a armada. */
export function criarSinaisJurado() {
  let contexto: AudioContext | null = null;
  let preparacao: Promise<boolean> | null = null;
  let encerrado = false;
  return {
    preparar(): Promise<boolean> {
      if (encerrado || typeof window === "undefined" || typeof window.AudioContext !== "function") return Promise.resolve(false);
      if (preparacao) return preparacao;
      try {
        contexto ??= new window.AudioContext();
        const atual = contexto;
        preparacao = (atual.state === "running" ? Promise.resolve() : atual.resume())
          .then(() => !encerrado && atual.state === "running", () => false)
          .finally(() => { preparacao = null; });
        return preparacao;
      } catch { return Promise.resolve(false); }
    },
    emitir(resultado: Resultado): { somAgendado: boolean; vibracaoAceita: boolean } {
      const sinal = sinais[resultado];
      let somAgendado = false, vibracaoAceita = false;
      if (!encerrado && contexto?.state === "running") {
        try {
          const inicio = contexto.currentTime + 0.01;
          for (const intervalo of sinal.inicio) {
            const oscilador = contexto.createOscillator();
            const volume = contexto.createGain();
            oscilador.type = "sine"; oscilador.frequency.value = sinal.frequencia;
            volume.gain.setValueAtTime(0.12, inicio + intervalo);
            volume.gain.setValueAtTime(0, inicio + intervalo + sinal.duracao);
            oscilador.connect(volume); volume.connect(contexto.destination);
            oscilador.onended = () => { oscilador.disconnect(); volume.disconnect(); };
            oscilador.start(inicio + intervalo); oscilador.stop(inicio + intervalo + sinal.duracao);
          }
          somAgendado = true;
        } catch { /* indisponibilidade de áudio não altera o julgamento */ }
      }
      try { if (!encerrado && typeof navigator !== "undefined" && typeof navigator.vibrate === "function") vibracaoAceita = navigator.vibrate(sinal.vibracao); }
      catch { /* vibração pode ser recusada pelo aparelho */ }
      return { somAgendado, vibracaoAceita };
    },
    async encerrar(): Promise<void> {
      encerrado = true;
      const atual = contexto; contexto = null;
      if (atual && atual.state !== "closed") { try { await atual.close(); } catch { /* o aparelho pode já ter encerrado o áudio */ } }
    },
  };
}
