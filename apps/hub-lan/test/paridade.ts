import type { openDatabase } from "@gestao-campeira/db";

type Cliente = Awaited<ReturnType<typeof openDatabase>>["client"];
export type Linha = Record<string, unknown>;

/**
 * Toda tabela do banco tem lugar aqui; uma tabela nova sem classificação faz a comparação falhar.
 * COMPARADA: precisa estar igual nos dois lados. As demais existem de propósito em um lado só, com o motivo ao lado.
 */
const TABELAS: Readonly<Record<string, "COMPARADA" | "SO_HUB" | "SO_NUVEM" | "PROPRIA">> = {
  tenants: "COMPARADA", usuarios: "COMPARADA", entidades_tradicionalistas: "COMPARADA", competidores: "COMPARADA", creditos_competidores: "COMPARADA",
  rodeios: "COMPARADA", preflight_checklists: "COMPARADA", canchas: "COMPARADA", modalidades: "COMPARADA", categorias: "COMPARADA",
  pre_inscricoes_fila: "COMPARADA", inscricoes: "COMPARADA", inscricao_membros: "COMPARADA", voltas_baterias: "COMPARADA", ordem_chamada: "COMPARADA",
  julgamentos: "COMPARADA", premiacoes_homologadas: "COMPARADA", sessoes_caixa: "COMPARADA", transacoes_financeiras: "COMPARADA",
  patrocinadores_midia: "COMPARADA", audit_logs: "COMPARADA", homologacao_pin: "COMPARADA", hub_substituicoes: "COMPARADA",
  // Fila de envio, papel que saiu na impressora do parque e até onde o Hub já leu a nuvem.
  local_event_store: "SO_HUB", impressoes: "SO_HUB", preflight_impressoes: "SO_HUB", entradas_hub_cursores: "SO_HUB",
  // Recebimento dos eventos, dono do rodeio, conversa com o provedor de pagamento, pessoas unidas por CPF e o que espera o Hub ler.
  hub_sync_receipts: "SO_NUVEM", hub_authorities: "SO_NUVEM", cobrancas_online: "SO_NUVEM", webhooks_gateway: "SO_NUVEM", competidores_vinculos_hub: "SO_NUVEM", entradas_hub: "SO_NUVEM",
  // Material para refazer o banco de um Hub perdido: fica só na nuvem, e sai quando o rodeio termina.
  hub_cargas: "SO_NUVEM", hub_eventos: "SO_NUVEM",
  // Vida da entidade fora do rodeio: quem a administração cadastrou e os links para criar senha. Nada disso é usado no parque.
  auditoria_entidades: "SO_NUVEM", links_acesso: "SO_NUVEM",
  // Para onde vai o dinheiro da internet. O parque recebe no balcão e não fala com o provedor.
  contas_recebimento: "SO_NUVEM", cobrancas_teste: "SO_NUVEM", autorizacoes_recebimento: "SO_NUVEM", credenciais_recebimento: "SO_NUVEM",
  // Quem pode falar com a nuvem é a nuvem que sabe: o computador guarda só a própria senha, fora do banco.
  codigos_instalacao: "SO_NUVEM", computadores_parque: "SO_NUVEM",
  // A ligação é da nuvem. A cópia do quadro social vai com a carga para o balcão e sai do Hub no encerramento.
  ligacoes_gestaoctg: "SO_NUVEM", lacadores_entidade: "PROPRIA",
  // Cada lado guarda o recibo do pedido que atendeu; e o controle de migração é de cada banco.
  mutation_receipts: "PROPRIA", __drizzle_migrations: "PROPRIA",
};

/** O que fica só na nuvem dentro de uma tabela que os dois lados têm. No parque a coluna precisa estar vazia: qualquer valor nela aparece como diferença. */
const VAZIAS_NO_PARQUE: Readonly<Record<string, Linha>> = { usuarios: { password_hash: null } };

export async function lerTabela(cliente: Cliente, tabela: string): Promise<Linha[]> {
  const { rows, columns } = await cliente.execute(`SELECT * FROM "${tabela}"`);
  return rows.map((linha) => Object.fromEntries(columns.map((coluna, indice) => [coluna, linha[indice]])));
}
const listarTabelas = async (cliente: Cliente) => (await cliente.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).rows.map(({ name }) => String(name));

type Diferenca = { tabela: string; id: string; situacao: "SO_NO_HUB" | "SO_NA_NUVEM" } | { tabela: string; id: string; situacao: "DIFERENTE"; coluna: string; hub: unknown; nuvem: unknown };

/** Linha a linha e coluna a coluna. `iguais` conta as linhas sem nenhuma diferença. */
function compararLinhas(tabela: string, doHub: readonly Linha[], daNuvem: readonly Linha[], locais: readonly string[]): { diferencas: Diferenca[]; iguais: number } {
  const indexar = (itens: readonly Linha[]) => new Map(itens.map((item) => [String(item.id ?? item.device_novo ?? item.seq), item]));
  const noHub = indexar(doHub), naNuvem = indexar(daNuvem), diferencas: Diferenca[] = [];
  let iguais = 0;
  for (const id of new Set([...noHub.keys(), ...naNuvem.keys()])) {
    const hub = noHub.get(id), nuvem = naNuvem.get(id);
    if (!hub || !nuvem) { diferencas.push({ tabela, id, situacao: hub ? "SO_NO_HUB" : "SO_NA_NUVEM" }); continue; }
    const divergentes = [...new Set([...Object.keys(hub), ...Object.keys(nuvem)])].filter((coluna) => !locais.includes(coluna) && hub[coluna] !== nuvem[coluna]);
    for (const coluna of divergentes) diferencas.push({ tabela, id, situacao: "DIFERENTE", coluna, hub: hub[coluna], nuvem: nuvem[coluna] });
    if (!divergentes.length) iguais++;
  }
  return { diferencas, iguais };
}

/**
 * Compara os dois bancos linha a linha e coluna a coluna, em todas as tabelas. `colunasLocais` são as que cada lado preenche do seu jeito.
 * A pessoa que o Hub cadastrou sem saber que a nuvem já a conhecia tem dois identificadores; o do Hub é trocado pelo da nuvem antes de comparar.
 */
export async function compararBancos(hub: Cliente, nuvem: Cliente, colunasLocais: Readonly<Record<string, readonly string[]>>) {
  const tabelas = await listarTabelas(hub);
  const semLugar = [...new Set([...tabelas, ...await listarTabelas(nuvem)])].filter((tabela) => !(tabela in TABELAS));
  if (semLugar.length) throw new Error(`Tabela sem classificação na comparação entre Hub e nuvem: ${semLugar.join(", ")}.`);
  const canonicos = new Map((await lerTabela(nuvem, "competidores_vinculos_hub")).map((linha) => [String(linha.competidor_hub_id), String(linha.competidor_id)]));
  const traduzir = (valor: unknown) => typeof valor === "string" ? [...canonicos].reduce((texto, [doHub, daNuvem]) => texto.replaceAll(doHub, daNuvem), valor) : valor;

  const diferencas: Diferenca[] = [], linhas: Record<string, number> = {};
  for (const tabela of tabelas.filter((nome) => TABELAS[nome] === "COMPARADA")) {
    const noHub = (await lerTabela(hub, tabela)).map((linha) => Object.fromEntries(Object.entries(linha).map(([coluna, valor]) => [coluna, traduzir(valor)])));
    const { iguais, diferencas: daTabela } = compararLinhas(tabela, noHub, (await lerTabela(nuvem, tabela)).map((linha) => ({ ...linha, ...VAZIAS_NO_PARQUE[tabela] })), colunasLocais[tabela] ?? []);
    diferencas.push(...daTabela);
    linhas[tabela] = iguais;
  }
  return { diferencas, linhas, canonicos };
}

/** O que cada computador do parque preenche por conta própria: papel que saiu na impressora dele, até onde leu a nuvem e em quantas tentativas enviou. */
const DE_CADA_COMPUTADOR = ["impressoes", "preflight_impressoes", "entradas_hub_cursores"], DO_ENVIO = ["attempts", "sent_at", "last_error"];

/** Compara o banco refeito em um computador novo com o do computador que saiu, fila de eventos incluída. */
export async function compararComputadores(novo: Cliente, antigo: Cliente) {
  const diferencas: string[] = [], linhas: Record<string, number> = {};
  for (const tabela of (await listarTabelas(novo)).filter((nome) => (TABELAS[nome] === "COMPARADA" || TABELAS[nome] === "SO_HUB") && !DE_CADA_COMPUTADOR.includes(nome))) {
    const { iguais, diferencas: daTabela } = compararLinhas(tabela, await lerTabela(novo, tabela), await lerTabela(antigo, tabela), tabela === "local_event_store" ? DO_ENVIO : []);
    diferencas.push(...daTabela.map((item) => `${item.tabela} ${item.id} ${item.situacao === "DIFERENTE" ? `${item.coluna}: novo ${String(item.hub)}, antigo ${String(item.nuvem)}` : item.situacao === "SO_NO_HUB" ? "só no novo" : "só no antigo"}`));
    linhas[tabela] = iguais;
  }
  return { diferencas, linhas };
}

/** O próprio SQLite confere as páginas do arquivo e as chaves entre tabelas. */
export async function conferirIntegridade(cliente: Cliente): Promise<{ integridade: string[]; chavesQuebradas: number }> {
  const integridade = (await cliente.execute("PRAGMA integrity_check")).rows.map((linha) => String(linha[0]));
  return { integridade, chavesQuebradas: (await cliente.execute("PRAGMA foreign_key_check")).rows.length };
}
