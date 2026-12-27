import type { CodigoInstalacao, ComputadorInstalado, Computadores, ComputadorParque, ItemConferencia } from "@gestao-campeira/contracts";
import { ITENS_CONFERENCIA } from "@gestao-campeira/contracts";

type Situacao = ComputadorInstalado["situacao"];
export const SITUACAO_COMPUTADOR: Record<Situacao, { nome: string; texto: string }> = {
  PRONTO: { nome: "Pronto", texto: "Instalado e livre para comandar um rodeio." },
  OPERANDO: { nome: "Comandando", texto: "É quem manda no rodeio agora." },
  TROCADO: { nome: "Trocado", texto: "A direção pôs outro computador no lugar dele." },
  RETIRADO: { nome: "Retirado", texto: "A nuvem não aceita mais nada dele." },
};
/** O que veio da conferência feita no próprio computador: primeiro o que impede, depois o que pede atenção. */
export function resumoConferencia({ conferencia }: Pick<ComputadorInstalado, "conferencia">): { texto: string; ok: boolean } {
  if (!conferencia) return { texto: "Ainda não mandou a conferência. Ela vem no fim da instalação.", ok: false };
  const nomes = (situacao: "ATENCAO" | "FALHA") => conferencia.filter((item) => item.situacao === situacao).map(({ item }) => ITENS_CONFERENCIA[item]), falhas = nomes("FALHA"), atencoes = nomes("ATENCAO");
  if (falhas.length) return { texto: `Precisa resolver antes do rodeio: ${falhas.join(", ")}.`, ok: false };
  return atencoes.length ? { texto: `Funciona, mas confira: ${atencoes.join(", ")}.`, ok: true } : { texto: "Tudo certo na última conferência.", ok: true };
}
export const NOME_CONFERENCIA = { OK: "Certo", ATENCAO: "Atenção", FALHA: "Falha" } as const;
export const nomeDoItem = (item: ItemConferencia): string => ITENS_CONFERENCIA[item];

/** O código aberto para o computador que a direção já escolheu numa troca. */
export const codigoDaTroca = (codigos: readonly CodigoInstalacao[], device_id: string): CodigoInstalacao | null => codigos.find((codigo) => codigo.device_id === device_id) ?? null;

export type LugarDoParque = { device_id: string; nome: string; endereco: string };
/** `MANUAL`: o computador foi configurado à mão e as telas ficam no mesmo endereço do painel. `FALTA`: nada a oferecer enquanto nenhum computador disser onde está. */
export type EnderecoDoParque = { tipo: "MANUAL" } | { tipo: "FALTA"; motivo: string } | { tipo: "INSTALADO"; lugares: LugarDoParque[] };
/**
 * Em que endereço os aparelhos abrem as telas deste rodeio. Com o rodeio assumido, só vale o do computador que manda nele;
 * antes disso, qualquer um que esteja pronto, e a pessoa escolhe quando há mais de um.
 */
export function enderecoDoParque({ disponivel, computadores }: Pick<Computadores, "disponivel" | "computadores">, atual: Pick<NonNullable<ComputadorParque["atual"]>, "device_id" | "nome"> | null): EnderecoDoParque {
  const comEndereco = (lista: readonly ComputadorInstalado[]) => lista.flatMap(({ device_id, nome, endereco }) => endereco ? [{ device_id, nome, endereco }] : []);
  if (atual) {
    if (atual.nome === null) return { tipo: "MANUAL" };
    const lugares = comEndereco(computadores.filter(({ device_id }) => device_id === atual.device_id));
    return lugares.length ? { tipo: "INSTALADO", lugares } : { tipo: "FALTA", motivo: `${atual.nome} ainda não informou o endereço dele na rede do parque. Ligue o computador com internet e espere um minuto.` };
  }
  const servem = computadores.filter(({ situacao }) => situacao === "PRONTO" || situacao === "OPERANDO"), lugares = comEndereco(servem);
  if (lugares.length) return { tipo: "INSTALADO", lugares };
  if (servem.length) return { tipo: "FALTA", motivo: "O computador instalado ainda não informou o endereço dele na rede. Ligue-o com internet e espere um minuto." };
  return disponivel ? { tipo: "FALTA", motivo: "Os links dependem do endereço do computador do parque, e nenhum foi instalado ainda." } : { tipo: "MANUAL" };
}
