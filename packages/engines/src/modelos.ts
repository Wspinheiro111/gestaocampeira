import type { ModalidadeCadastro, TiroDeLacoConfig } from "@gestao-campeira/contracts";

/**
 * Modelos de cadastro com base no Regulamento Campeiro do RS (MTG), atualizado em 11 e 12/04/2026.
 * O regulamento define quem pode competir em cada prova; voltas, faixas de força, descanso, premiação e
 * valores são escolhas do organizador e chegam aqui apenas como ponto de partida.
 *
 * O ranking, as forças e as finais são apurados por modalidade. Por isso cada disputa é um modelo próprio,
 * e a categoria guarda a elegibilidade (quem pode entrar), inclusive quem o regulamento deixa subir ou descer.
 */
export type GrupoModelo = "LACO_INDIVIDUAL" | "LACO_EQUIPE" | "VACA_PARADA";
export type ModeloModalidade = {
  codigo: string; nome: string; grupo: GrupoModelo;
  regulamento: { artigos: string[]; armada: string; observacoes: string[] };
  /** Itens que o regulamento não fixa e o organizador precisa confirmar. */
  confirmar: string[];
  modalidade: ModalidadeCadastro;
};
export const FONTE_MODELOS = {
  titulo: "Regulamento Campeiro do Estado do Rio Grande do Sul (MTG)",
  atualizado_em: "2026-04-12",
  url: "https://www.mtg.org.br/regulamentos-do-mtg/",
} as const;

type Categoria = ModalidadeCadastro["categorias"][number];
type Faixas = TiroDeLacoConfig["forcas"];
type Descricao = {
  codigo: string; nome: string; artigos: string[]; armada: string; observacoes?: string[]; categoria?: Partial<Categoria> & { nome: string };
};

const CONFIRMAR_PADRAO = ["Número de voltas e faixas das forças", "Intervalo mínimo de descanso", "Valores de inscrição", "Premiação", "Cancha onde a prova corre"];
const UMA_CATEGORIA = "O regulamento limita o competidor a uma categoria individual por evento. O sistema não impede a segunda inscrição: a secretaria confere.";
const CARGO = "O cargo na entidade é conferido pela organização; o sistema só confere a idade mínima.";
const PARENTESCO = "O parentesco é comprovado com documento na secretaria; o sistema não confere filiação.";

const faixas = (...limites: [string, number, number][]): Faixas =>
  limites.map(([nome, min_armadas, max_armadas]) => ({ nome, min_armadas, max_armadas }));
const regras = (forcas: Faixas, voltas: number, armadas = 1): TiroDeLacoConfig => ({
  modo_avaliacao: "ACUMULATIVO_FORCAS", armadas_por_volta: armadas, voltas_classificatorias: voltas, forcas,
  desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: true,
  premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { "1": 0, "2": 0 } },
});
const categoria = (dados: Partial<Categoria> & { nome: string }): Categoria => ({
  idade_min: null, idade_max: null, genero: null, exige_responsavel_menor: 0, distancia_raia_metros: null, valor_override_centavos: null, ...dados,
});

const FORCAS_INDIVIDUAL = faixas(["A", 4, 4], ["B", 3, 3], ["C", 2, 2]);
const FORCAS_DUPLA = faixas(["A", 7, 8], ["B", 5, 6], ["C", 4, 4]);
const FORCAS_DOZE = faixas(["A", 10, 12], ["B", 7, 9], ["C", 4, 6]);
const FORCAS_VACA = faixas(["A", 4, 5], ["B", 2, 3], ["C", 0, 1]);

function modelo(grupo: GrupoModelo, tamanho: number, regrasModelo: TiroDeLacoConfig, descanso: number, { codigo, nome, artigos, armada, observacoes = [], categoria: dados }: Descricao): Omit<ModeloModalidade, "modalidade"> & { modalidade: Omit<ModalidadeCadastro, "ordem_exibicao"> } {
  return {
    codigo, nome, grupo, regulamento: { artigos, armada, observacoes }, confirmar: CONFIRMAR_PADRAO,
    modalidade: {
      nome, cancha_padrao_id: null, tipo_motor: grupo === "VACA_PARADA" ? "VACA_PARADA" : "TIRO_DE_LACO", tamanho_equipe: tamanho,
      valor_online_centavos: 0, valor_balcao_centavos: 0, permite_recompra: 0, max_recompras: 0, valor_recompra_centavos: null,
      permite_inscricao_porteira_aberta: 1, intervalo_minimo_descanso: descanso, regras: regrasModelo,
      categorias: dados ? [categoria(dados)] : [], lotes: [],
    },
  };
}
const individual = (dados: Descricao) => modelo("LACO_INDIVIDUAL", 1, regras(FORCAS_INDIVIDUAL, 4), 8, { ...dados, observacoes: [...(dados.observacoes ?? []), UMA_CATEGORIA] });
const equipe = (tamanho: number, regrasModelo: TiroDeLacoConfig, descanso: number, dados: Descricao) => modelo("LACO_EQUIPE", tamanho, regrasModelo, descanso, { ...dados, observacoes: [...(dados.observacoes ?? []), EQUIPE] });
const dupla = (dados: Descricao) => equipe(2, regras(FORCAS_DUPLA, 4), 4, dados);
const vaca = (dados: Descricao) => modelo("VACA_PARADA", 1, regras(FORCAS_VACA, 1, 5), 0, dados);

const EQUIPE = "O mesmo cavalo não pode ser montado por mais de um laçador da mesma equipe (art. 27): a secretaria confere.";
const ARMADA_IDADE = "Conforme a idade do laçador (tabela do art. 2º)";
const ARMADA_VACA = "Tamanho livre, no mínimo 3 rodilhas (art. 59)";

const LACO = ["Art. 2º"];
const VACA = ["Art. 2º", "Art. 61"];
const MENOR = 1 as const;

const lista = [
  individual({ codigo: "LACO_PEAO", nome: "Laço Peão", armada: "8 m, 4 rodilhas de 25 cm", artigos: ["Art. 2º, § 1º"], observacoes: ["Faixa nominal: 18 a 49 anos. Todos os competidores podem participar da categoria peão, por isso não há trava de idade."] }),
  individual({ codigo: "LACO_PRENDA", nome: "Laço Prenda", armada: "6 m, 4 rodilhas livres", artigos: ["Art. 2º, § 1º"], observacoes: ["Faixa nominal: 15 anos ou mais. Menina e guria podem subir para prenda."], categoria: { nome: "Prenda", genero: "F" } }),
  individual({ codigo: "LACO_GURIA", nome: "Laço Guria", armada: "Tamanho livre, 3 rodilhas livres", artigos: ["Art. 2º, § 1º"], observacoes: ["Faixa nominal: 12 a 14 anos. Menina pode subir para guria."], categoria: { nome: "Guria", genero: "F", idade_max: 14, exige_responsavel_menor: MENOR } }),
  individual({ codigo: "LACO_GURI", nome: "Laço Guri", armada: "6 m, 4 rodilhas de 25 cm", artigos: ["Art. 2º, § 1º e § 7º"], observacoes: ["Faixa nominal: 12 a 14 anos. Piá pode subir para guri.", "Sem as provas Menina e Guria no evento, elas podem laçar em Piá e Guri: nesse caso, retire o gênero da categoria."], categoria: { nome: "Guri", genero: "M", idade_max: 14, exige_responsavel_menor: MENOR } }),
  individual({ codigo: "LACO_MENINA", nome: "Laço Menina", armada: "Tamanho livre, 3 rodilhas livres", artigos: LACO, categoria: { nome: "Menina", genero: "F", idade_max: 11, exige_responsavel_menor: MENOR } }),
  individual({ codigo: "LACO_PIA", nome: "Laço Piá", armada: "Tamanho livre, 3 rodilhas livres", artigos: ["Art. 2º, § 7º"], observacoes: ["Sem as provas Menina e Guria no evento, elas podem laçar em Piá e Guri: nesse caso, retire o gênero da categoria."], categoria: { nome: "Piá", genero: "M", idade_max: 11, exige_responsavel_menor: MENOR } }),
  individual({ codigo: "LACO_SENHOR", nome: "Laço Senhor", armada: "8 m, 4 rodilhas de 25 cm", artigos: ["Art. 2º, § 2º"], observacoes: ["Faixa nominal: 50 a 59 anos. Veterano e vaqueano podem descer de categoria."], categoria: { nome: "Senhor", idade_min: 50 } }),
  individual({ codigo: "LACO_VETERANO", nome: "Laço Veterano", armada: "7 m, 4 rodilhas de 25 cm", artigos: ["Art. 2º, § 2º"], observacoes: ["Faixa nominal: 60 a 69 anos. Vaqueano pode descer de categoria."], categoria: { nome: "Veterano", idade_min: 60 } }),
  individual({ codigo: "LACO_VAQUEANO", nome: "Laço Vaqueano", armada: "Tamanho livre, 3 rodilhas livres", artigos: LACO, categoria: { nome: "Vaqueano", idade_min: 70 } }),
  individual({ codigo: "LACO_PATRAO", nome: "Laço Patrão", armada: ARMADA_IDADE, artigos: LACO, observacoes: [CARGO], categoria: { nome: "Patrão", idade_min: 18 } }),
  individual({ codigo: "LACO_CAPATAZ", nome: "Laço Capataz", armada: ARMADA_IDADE, artigos: LACO, observacoes: [CARGO], categoria: { nome: "Capataz", idade_min: 18 } }),
  {
    ...modelo("LACO_INDIVIDUAL", 1, { ...regras([], 1), modo_avaliacao: "ELIMINACAO_DIRETA", eliminacao_direta: { min_armadas_por_volta_para_seguir: 1, volta_corte_recompra: 0 } }, 8, {
      codigo: "DUELO_INDIVIDUAL", nome: "Duelo Individual", armada: ARMADA_IDADE, artigos: ["Art. 82"],
      observacoes: ["Prova de eliminação direta: quem erra a armada sai. O regulamento não descreve este formato.", "A recompra vem desligada: o art. 82 só admite reinscrição se adotada em encontro regional da Região Tradicionalista, e apenas para não classificados."],
    }),
    confirmar: ["Recompra: se é permitida, até qual volta, quantas vezes e por qual valor", ...CONFIRMAR_PADRAO.filter((item) => !item.startsWith("Número"))],
  },
  dupla({ codigo: "LACO_DUPLA", nome: "Laço Dupla", armada: ARMADA_IDADE, artigos: LACO }),
  dupla({ codigo: "LACO_DUPLA_RAPAZ", nome: "Laço Dupla Rapaz", armada: "8 m, 4 rodilhas de 25 cm", artigos: ["Art. 2º, § 1º"], observacoes: ["Faixa nominal: 15 a 17 anos. Piá e guri podem subir para rapaz."], categoria: { nome: "Rapaz", genero: "M", idade_max: 17, exige_responsavel_menor: MENOR } }),
  dupla({ codigo: "LACO_DUPLA_PRENDA", nome: "Laço Dupla Prenda", armada: "6 m, 4 rodilhas livres", artigos: ["Art. 2º, § 1º"], observacoes: ["Faixa nominal: 15 anos ou mais. Menina e guria podem subir para prenda."], categoria: { nome: "Prenda", genero: "F" } }),
  dupla({ codigo: "LACO_PAI_E_FILHO", nome: "Laço Pai e Filho", armada: ARMADA_IDADE, artigos: ["Art. 2º, § 9º"], observacoes: [PARENTESCO] }),
  dupla({ codigo: "LACO_PAI_E_FILHA", nome: "Laço Pai e Filha", armada: ARMADA_IDADE, artigos: ["Art. 2º, § 8º e § 9º"], observacoes: ["Se o evento não tiver a prova Mãe e Filho ou Filha, as mães podem laçar aqui com filho ou filha.", PARENTESCO] }),
  dupla({ codigo: "LACO_MAE_E_FILHO", nome: "Laço Mãe e Filho ou Filha", armada: ARMADA_IDADE, artigos: ["Art. 2º, § 9º"], observacoes: [PARENTESCO] }),
  dupla({ codigo: "LACO_AVO_E_NETO", nome: "Laço Avô e Neto", armada: ARMADA_IDADE, artigos: ["Art. 2º, § 9º"], observacoes: [PARENTESCO] }),
  equipe(3, regras(FORCAS_DOZE, 4), 8, { codigo: "LACO_GERACAO", nome: "Laço Geração", armada: ARMADA_IDADE, artigos: ["Art. 2º, § 5º e § 9º"], observacoes: ["Três gerações na linha direta: avô, filho e neto.", PARENTESCO] }),
  equipe(3, regras(FORCAS_DOZE, 4), 8, { codigo: "LACO_TRIO", nome: "Laço Trio", armada: ARMADA_IDADE, artigos: LACO }),
  equipe(4, regras(FORCAS_DOZE, 3), 8, { codigo: "LACO_QUARTETO", nome: "Laço Quarteto", armada: ARMADA_IDADE, artigos: LACO }),
  vaca({ codigo: "VACA_PIAZINHO", nome: "Vaca Parada Piazinho", armada: ARMADA_VACA, artigos: VACA, observacoes: ["De 0 a 3 anos a distância é livre e o participante só pode entrar em uma categoria no rodeio."], categoria: { nome: "Piazinho", genero: "M", idade_max: 6, distancia_raia_metros: 1, exige_responsavel_menor: MENOR } }),
  vaca({ codigo: "VACA_BONEQUINHA", nome: "Vaca Parada Bonequinha", armada: ARMADA_VACA, artigos: VACA, observacoes: ["De 0 a 3 anos a distância é livre e o participante só pode entrar em uma categoria no rodeio."], categoria: { nome: "Bonequinha", genero: "F", idade_max: 6, distancia_raia_metros: 1, exige_responsavel_menor: MENOR } }),
  vaca({ codigo: "VACA_PIAZITO", nome: "Vaca Parada Piazito", armada: ARMADA_VACA, artigos: VACA, observacoes: ["Faixa nominal: 7 a 10 anos. Quem é piazinho pode subir, laçando na raia de 2 m; o contrário não é permitido."], categoria: { nome: "Piazito", genero: "M", idade_max: 10, distancia_raia_metros: 2, exige_responsavel_menor: MENOR } }),
  vaca({ codigo: "VACA_PRENDINHA", nome: "Vaca Parada Prendinha", armada: ARMADA_VACA, artigos: VACA, observacoes: ["Faixa nominal: 7 a 10 anos. Quem é bonequinha pode subir, laçando na raia de 2 m; o contrário não é permitido."], categoria: { nome: "Prendinha", genero: "F", idade_max: 10, distancia_raia_metros: 2, exige_responsavel_menor: MENOR } }),
];

export const MODELOS_MODALIDADE: readonly ModeloModalidade[] = lista.map((item, indice) => ({
  ...item, modalidade: { ...item.modalidade, ordem_exibicao: indice + 1 },
}));
