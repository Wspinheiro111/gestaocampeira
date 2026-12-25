"use client";

import { useEffect, useRef, useState } from "react";
import { io } from "socket.io-client";
import { avisoMidiaSchema } from "@gestao-campeira/contracts";
import { acompanharMidia, buscarMidia } from "../../lib/acompanhar-midia";
import type { SituacaoMidia } from "../../lib/acompanhar-midia";
import { ehRegistro, origemDoHub, SO_NO_PARQUE, TEM_HUB } from "../../lib/api";

export type Endereco = { rodeioId: string; canchaId: string };
type Leitor<T> = { parse(valor: unknown): T };
const SELO_REVISAO_MS = 10_000;

/**
 * Retrato público da cancha para telão e transmissão, sempre pelo Hub do parque: a nuvem pode estar atrasada sem saber. Fora do parque existe a
 * página pública, que diz de quando são os dados. O aviso em tempo real só manda buscar de novo: o conteúdo vem sempre da rota pública,
 * que já aplica o intervalo de conferência e a proteção de nomes.
 */
export function usarMidia<T extends { cancha: { id: string }; rodeio: { id: string } }>(tela: "telao" | "overlay", leitor: Leitor<T>, { rodeioId, canchaId }: Endereco) {
  const [situacao, setSituacao] = useState<SituacaoMidia<T>>({ retrato: null, estado: "ABRINDO", recebidoEm: null });
  const [revisado, setRevisado] = useState(false);
  const [base, setBase] = useState("");
  const [falha, setFalha] = useState<string | null>(null);
  const esquema = useRef(leitor); esquema.current = leitor;
  useEffect(() => {
    let servico: string;
    try { servico = origemDoHub(); } catch { setFalha(TEM_HUB ? "O endereço do Hub não está configurado nesta tela." : SO_NO_PARQUE); return; }
    setBase(servico);
    const sala = { rodeio_id: rodeioId, cancha_id: canchaId };
    let naSala = false, selo: ReturnType<typeof setTimeout> | undefined;
    const socket = io(`${servico}/midia`, { transports: ["websocket"] });
    const entrar = () => {
      if (naSala || !socket.connected) return;
      naSala = true;
      void socket.timeout(5000).emitWithAck("acompanhar", sala).then((resposta: unknown) => { naSala = ehRegistro(resposta) && resposta.ok === true; if (naSala) void controle.atualizar(); }).catch(() => { naSala = false; });
    };
    const controle = acompanharMidia<T>({
      ler: async (sinal) => {
        const retrato = esquema.current.parse(await buscarMidia(`${servico}/api/v1/${tela}/${rodeioId}/${canchaId}`, sinal));
        if (retrato.cancha.id !== canchaId || retrato.rodeio.id !== rodeioId) throw new Error("O serviço respondeu com dados de outra cancha.");
        return retrato;
      },
      // A tela pode ter sido aberta antes de o rodeio ser publicado: entra na sala assim que ele passa a existir.
      aoMudar: (nova) => { setSituacao(nova); if (nova.estado === "VIVO") entrar(); },
    });
    const atualizar = () => { void controle.atualizar(); };
    socket.on("connect", () => { naSala = false; entrar(); atualizar(); });
    socket.on("disconnect", () => { naSala = false; atualizar(); });
    socket.on("midia:atualizar", (dados: unknown) => {
      const aviso = avisoMidiaSchema.safeParse(dados);
      if (!aviso.success || aviso.data.cancha_id !== canchaId) return;
      if (aviso.data.revisado) { clearTimeout(selo); setRevisado(true); selo = setTimeout(() => setRevisado(false), SELO_REVISAO_MS); }
      atualizar();
    });
    atualizar();
    window.addEventListener("online", atualizar);
    return () => { window.removeEventListener("online", atualizar); clearTimeout(selo); socket.disconnect(); controle.encerrar(); };
  }, [tela, rodeioId, canchaId]);
  return { situacao, revisado, base, falha };
}
