"use client";

import { createContext, useContext, useEffect, useMemo } from "react";
import type { ReactNode } from "react";
import type { z } from "zod";
import type { AreaCadastro } from "../../../lib/cadastro";
import { usarTerminal } from "../../terminal";
import { usarConsulta } from "../../usar-consulta";
import type { Consulta } from "../../usar-consulta";

/** Onde a pessoa está. Fica todo no endereço, para o botão voltar do navegador funcionar e um link levar direto ao ponto. */
export type Lugar = { rodeio: string; area: AreaCadastro; item: string; modelo: string };
export type Destino = { area: AreaCadastro; rodeio?: string; item?: string; modelo?: string };
type Cadastro = {
  /** O cadastro ainda é da nuvem. Depois que o rodeio começa, quem escreve é o Hub. */
  aberto: boolean;
  irPara: (destino: Destino) => void;
  /** Depois de gravar: segue sem perguntar pelas mudanças, que já estão salvas. */
  concluir: (destino: Destino) => void;
  avisar: (texto: string) => void;
  marcarAlterado: (alterado: boolean) => void;
};
const Contexto = createContext<Cadastro | null>(null);
export const CadastroProvider = Contexto.Provider;
export function usarCadastro(): Cadastro {
  const cadastro = useContext(Contexto);
  if (!cadastro) throw new Error("Cadastro indisponível.");
  return cadastro;
}

/** Enquanto houver mudança não salva, sair daqui pede confirmação. */
export function usarRascunho(alterado: boolean): void {
  const { marcarAlterado } = usarCadastro();
  useEffect(() => { marcarAlterado(alterado); return () => marcarAlterado(false); }, [alterado, marcarAlterado]);
}

export function usarLeitura<T>(caminho: string, contrato: z.ZodType<T>, intervaloMs = 15_000): Consulta<T> {
  const { rodeio, consultar } = usarTerminal(), endereco = `/api/v1/rodeios/${rodeio}/${caminho}`;
  const ler = useMemo(() => (sinal: AbortSignal) => consultar(endereco, contrato, sinal), [consultar, endereco, contrato]);
  return usarConsulta(endereco, ler, { intervaloMs, servico: "NUVEM" });
}

/** O que mostrar enquanto a primeira resposta não chega, e o aviso quando o que está à vista pode ter mudado. */
export function EstadoLeitura({ consultas, children }: { consultas: readonly Consulta<unknown>[]; children?: ReactNode }) {
  const falha = consultas.find((consulta) => consulta.falha !== null)?.falha ?? null, faltando = consultas.some(({ dados }) => dados === null);
  return <>{falha && <p className="alerta" role="alert">{falha}{!faltando && " O que está na tela pode estar desatualizado."}</p>}{faltando ? !falha && <p role="status">Carregando…</p> : children}</>;
}
