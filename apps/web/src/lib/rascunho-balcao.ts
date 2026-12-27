import { inscricaoRecebidaSchema } from "@gestao-campeira/contracts";
import type { MetodoBalcao, ModalidadeRodeio, PreviaBalcao } from "@gestao-campeira/contracts";
import { calcularPagamento, cavalosDoPedido, identificar, integranteVazio, montarEquipe } from "./balcao-secretaria";
import type { Conferencias, Integrante, Parceria, PedidoBalcao } from "./balcao-secretaria";
import type { z } from "zod";

/** De onde vem a equipe. No código da pré-fila e na recompra ninguém digita integrante: o Hub já sabe quem são. */
export type Origem = { tipo: "DIGITADA" } | { tipo: "PRE_FILA"; codigo: string } | { tipo: "RECOMPRA"; inscricao_id: string; codigo: string };
export type Rascunho = {
  origem: Origem; modalidadeId: string; categoriaId: string; integrantes: Integrante[]; parcerias: Parceria[]; conferencias: Conferencias;
  metodo: MetodoBalcao | null; creditos: string[]; aceitouDescanso: boolean;
};
type Consulta = { faltas: string[]; corpo: object | null };

/** Só a modalidade passa de uma equipe para a outra. Forma de pagamento nunca vem marcada: o caixa fecharia errado sem ninguém notar. */
export const rascunhoVazio = (modalidade: ModalidadeRodeio | null = null): Rascunho => ({
  origem: { tipo: "DIGITADA" }, modalidadeId: modalidade?.id ?? "", categoriaId: categoriaUnica(modalidade), integrantes: equipeDe(modalidade, []), parcerias: [], conferencias: {}, metodo: null, creditos: [], aceitouDescanso: false,
});
const categoriaUnica = (modalidade: ModalidadeRodeio | null) => modalidade?.categorias.length === 1 ? modalidade.categorias[0]?.id ?? "" : "";
const equipeDe = (modalidade: ModalidadeRodeio | null, atuais: readonly Integrante[]) => Array.from({ length: modalidade?.tamanho_equipe ?? 0 }, (_, indice) => atuais[indice] ?? integranteVazio());

/** Há trabalho que se perderia: alguém digitado, um código aberto ou uma recompra em curso. */
export const rascunhoEmUso = ({ origem, integrantes }: Rascunho) => origem.tipo !== "DIGITADA" || integrantes.some(({ cpf }) => cpf !== "");

/** Trocar de modalidade mantém os laçadores que cabem. O cavalo compartilhado vale por modalidade, então o vínculo sai. */
export const trocarModalidade = (rascunho: Rascunho, modalidade: ModalidadeRodeio | null): Rascunho => ({
  ...rascunho, modalidadeId: modalidade?.id ?? "", categoriaId: categoriaUnica(modalidade), integrantes: equipeDe(modalidade, rascunho.integrantes), parcerias: [], creditos: [], aceitouDescanso: false,
});

/** Mudou algum dado da pessoa, a decisão tomada sobre o cadastro dela deixa de valer: ela foi dada para outros dados. */
export function trocarIntegrante(rascunho: Rascunho, indice: number, novo: Integrante): Rascunho {
  const anterior = rascunho.integrantes[indice];
  const cpfs = new Set([anterior?.cpf, novo.cpf]);
  return {
    ...rascunho, integrantes: rascunho.integrantes.map((integrante, i) => i === indice ? novo : integrante),
    conferencias: Object.fromEntries(Object.entries(rascunho.conferencias).filter(([cpf]) => !cpfs.has(cpf))),
    ...(anterior?.cpf === novo.cpf ? {} : { creditos: [], parcerias: rascunho.parcerias.filter(({ cpf, com }) => !cpfs.has(cpf) && !cpfs.has(com.cpf)) }),
  };
}
export const trocarParceria = (rascunho: Rascunho, cpf: string, com: Parceria["com"] | null): Rascunho =>
  ({ ...rascunho, parcerias: [...rascunho.parcerias.filter((parceria) => parceria.cpf !== cpf), ...(com ? [{ cpf, com }] : [])], aceitouDescanso: false });

/** O que perguntar ao Hub: o mesmo corpo serve à prévia e à gravação, para a equipe pagar exatamente o que foi mostrado. */
export function consultaDo(rascunho: Rascunho, modalidade: ModalidadeRodeio | null, dataInicio: string): Consulta {
  const { origem } = rascunho;
  if (origem.tipo === "RECOMPRA") return { faltas: [], corpo: { inscricao_id: origem.inscricao_id } };
  const decididas = Object.entries(rascunho.conferencias).map(([cpf, decisao]) => ({ cpf, decisao }));
  const conferencias = decididas.length ? { conferencias: decididas } : {};
  if (origem.tipo === "PRE_FILA") return { faltas: [], corpo: { codigo_curto: origem.codigo, ...cavalosDoPedido(rascunho.parcerias), ...conferencias } };
  const { faltas, corpo } = montarEquipe({ modalidade, categoriaId: rascunho.categoriaId, integrantes: rascunho.integrantes, parcerias: rascunho.parcerias, dataInicio });
  return { faltas, corpo: corpo && { ...corpo, ...conferencias } };
}

/** Pedido definitivo. Chamado só depois de `pendenciasDoRecebimento` voltar vazia. */
export function montarPedido({ rodeio, dispositivo, turnoId, rascunho, consulta, previa }: { rodeio: string; dispositivo: string; turnoId: string; rascunho: Rascunho; consulta: object; previa: PreviaBalcao }): PedidoBalcao<z.infer<typeof inscricaoRecebidaSchema>> {
  const pagamento = calcularPagamento(previa.valor_centavos, previa.creditos, rascunho.creditos), { origem } = rascunho;
  const corpo = {
    ...identificar(dispositivo), sessao_caixa_id: turnoId, valor_previsto_centavos: previa.valor_centavos, ...(pagamento.exigeMetodo && rascunho.metodo ? { metodo: rascunho.metodo } : {}),
    ...(pagamento.usados.length ? { creditos: pagamento.usados } : {}), ...(previa.encaixe?.descanso_reduzido && rascunho.aceitouDescanso ? { aceitar_descanso_reduzido: true } : {}),
  };
  const equipe = previa.integrantes.map(({ nome }) => nome).join(" e ");
  return origem.tipo === "RECOMPRA"
    ? { caminho: `/api/v1/rodeios/${rodeio}/inscricoes/${origem.inscricao_id}/recompra`, descricao: `recompra de ${equipe}`, corpo, resposta: inscricaoRecebidaSchema }
    : { caminho: `/api/v1/rodeios/${rodeio}/inscricoes/turbo`, descricao: `${previa.tipo === "RECOMPRA" ? "recompra" : "inscrição"} de ${equipe}`, corpo: { ...corpo, ...consulta }, resposta: inscricaoRecebidaSchema };
}
