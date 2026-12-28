import { z } from "zod";

export const uuidV7Schema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "UUIDv7 inválido.");
export const dateCivilSchema = z.string().refine((value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}, "Data civil inválida (AAAA-MM-DD).");
export const utcTimestampSchema = z.string().refine((value) => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}, "Use data e hora ISO-8601 em UTC.");
export const centavosSchema = z.number().int().safe().nonnegative();
export const flagSchema = z.union([z.literal(0), z.literal(1)]);
export const pinSchema = z.string().regex(/^\d{6}$/, "Informe o PIN de seis dígitos.");
export const roleSchema = z.enum(["SUPER_ADMIN", "PATRAO", "DIRETOR_CAMPEIRO", "TESOUREIRO", "SECRETARIA", "JUIZ_CHEFE", "JUIZ", "NARRADOR", "MIDIA"]);
export const statusRodeioSchema = z.enum(["RASCUNHO", "INSCRICOES_ABERTAS", "EM_ANDAMENTO", "ENCERRADO", "CANCELADO_CHUVA", "ARQUIVADO"]);
export const statusPagamentoSchema = z.enum(["PENDENTE", "PAGO", "PARCIAL", "CANCELADO", "ESTORNADO", "CONVERTIDO_CREDITO"]);
export const modoAvaliacaoSchema = z.enum(["ACUMULATIVO_FORCAS", "ELIMINACAO_DIRETA"]);
export const tipoMotorSchema = z.enum(["TIRO_DE_LACO", "VACA_PARADA", "GINETEADA", "REDEAS", "PALETEADA", "TEMPO_DESTREZA"]);
export const resultadoBinarioSchema = z.enum(["POSITIVA", "NEGATIVA", "REPETICAO", "FALTA", "WO"]);
export const metodoPagamentoSchema = z.enum(["PIX", "CARTAO_CREDITO", "CARTAO_DEBITO", "DINHEIRO", "CREDITO"]);
export const codigoCurtoSchema = z.string().regex(/^[A-HJ-NP-Z2-9]{4}$/, "Código de pré-fila inválido.");
export const modeloCobrancaSchema = z.enum(["SPLIT_COM_PISO", "PACOTE_EVENTO", "CORTESIA"]);
export const mutationSchema = z.object({ client_mutation_id: uuidV7Schema }).strict();
export const cpfSchema = z.string().refine((cpf) => {
  if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false;
  const digits = [...cpf].map(Number);
  const digit = (size: number) => {
    const sum = digits.slice(0, size).reduce((total, number, i) => total + number * (size + 1 - i), 0);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  return digit(9) === digits[9] && digit(10) === digits[10];
}, "CPF inválido.");
const nomeSchema = z.string().trim().min(1, "Informe o nome.").max(200);
const count = z.number().int().safe().nonnegative();
const positiveCount = count.positive();
const percent = z.number().finite().min(0).max(100);
const criterioPositivasSchema = z.enum(["TOTAL_EQUIPE", "POR_LACADOR"]);
const armadasPorIntegranteSchema = z.array(positiveCount).min(1).max(10);
export const tiroDeLacoConfigSchema = z.object({
  modo_avaliacao: modoAvaliacaoSchema,
  armadas_por_volta: positiveCount,
  armadas_por_integrante: armadasPorIntegranteSchema.optional(),
  voltas_classificatorias: positiveCount,
  forcas: z.array(z.object({ nome: nomeSchema, min_armadas: count, max_armadas: count }).strict()),
  eliminacao_direta: z.object({
    min_armadas_por_volta_para_seguir: positiveCount,
    volta_corte_recompra: count,
    criterio_positivas: criterioPositivasSchema.optional(),
    regras_por_volta: z.array(z.object({
      numero_volta: positiveCount,
      min_armadas_para_seguir: positiveCount,
      criterio_positivas: criterioPositivasSchema.optional(),
    }).strict()).optional(),
  }).strict().optional(),
  desempate: z.enum(["MATA_MATA_MORTE_SUBITA", "REDUCAO_RAIA"]),
  permite_acordo_racha: z.boolean(),
  premiacao: z.object({ tipo: z.enum(["VALOR_FIXO", "PERCENTUAL_ARRECADADO"]), percentual_pote: percent.optional(), valores_fixos_centavos: z.record(z.string(), centavosSchema).optional(), distribuicao_percentual: z.record(z.string(), percent).optional() }).strict(),
}).strict().superRefine((v, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  if (v.modo_avaliacao === "ELIMINACAO_DIRETA" && !v.eliminacao_direta) issue(["eliminacao_direta"], "Configure a eliminação direta.");
  if (v.modo_avaliacao === "ACUMULATIVO_FORCAS" && v.eliminacao_direta) issue(["eliminacao_direta"], "Configuração incompatível com forças.");
  if (v.modo_avaliacao === "ACUMULATIVO_FORCAS" && v.forcas.length === 0) issue(["forcas"], "Informe as faixas de forças.");
  if (v.armadas_por_integrante && v.armadas_por_integrante.reduce((total, quantidade) => total + quantidade, 0) !== v.armadas_por_volta) {
    issue(["armadas_por_integrante"], "A soma das armadas por integrante deve ser o total de armadas da equipe.");
  }
  const voltas = new Set<number>();
  for (const [i, regra] of (v.eliminacao_direta?.regras_por_volta ?? []).entries()) {
    if (voltas.has(regra.numero_volta) || regra.numero_volta > v.voltas_classificatorias) {
      issue(["eliminacao_direta", "regras_por_volta", i, "numero_volta"], "Informe uma volta classificatória válida e sem regra duplicada.");
    }
    voltas.add(regra.numero_volta);
  }
  const names = new Set<string>();
  const ranges = [...v.forcas].sort((a, b) => a.min_armadas - b.min_armadas);
  for (const [i, f] of ranges.entries()) {
    const prior = ranges[i - 1];
    if (names.has(f.nome) || f.min_armadas > f.max_armadas || (prior && prior.max_armadas >= f.min_armadas)) issue(["forcas"], "Forças duplicadas, invertidas ou sobrepostas.");
    names.add(f.nome);
  }
  const p = v.premiacao;
  if (p.tipo === "VALOR_FIXO" && (!p.valores_fixos_centavos || Object.keys(p.valores_fixos_centavos).length === 0)) issue(["premiacao"], "Informe valores fixos em centavos.");
  if (p.tipo === "PERCENTUAL_ARRECADADO" && (p.percentual_pote === undefined || !p.distribuicao_percentual || Math.abs(Object.values(p.distribuicao_percentual).reduce((a, b) => a + b, 0) - 100) > 1e-8)) issue(["premiacao"], "Informe o pote e uma distribuição de 100%.");
});
export type TiroDeLacoConfig = z.infer<typeof tiroDeLacoConfigSchema>;
/** Armadas que a equipe inteira lança em uma volta. Sem distribuição por integrante, armadas_por_volta vale para cada laçador. */
export function armadasDaEquipePorVolta(regras: Pick<TiroDeLacoConfig, "armadas_por_volta" | "armadas_por_integrante">, tamanhoEquipe: number): number {
  return regras.armadas_por_integrante ? regras.armadas_por_volta : regras.armadas_por_volta * tamanhoEquipe;
}

const nomeCadastroSchema = z.string().trim().min(1, "Informe o nome.").max(80, "Use até 80 caracteres.");
export const motivoCadastroSchema = z.string().trim().min(10, "Descreva o motivo com pelo menos 10 caracteres.").max(1000);
export const canchaCadastroSchema = z.strictObject({
  nome: nomeCadastroSchema,
  codigo: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,6}$/, "Use de 1 a 6 letras ou números, como C1 ou VP."),
});
export const criarCanchaSchema = canchaCadastroSchema.extend({ client_mutation_id: uuidV7Schema });
// A cancha não guarda data de alteração: a edição informa o que foi lido, para não apagar a mudança de outra pessoa.
export const editarCanchaSchema = canchaCadastroSchema.extend({
  client_mutation_id: uuidV7Schema, ativa: flagSchema, motivo: motivoCadastroSchema.optional(),
  esperada: z.strictObject({ nome: z.string(), codigo: z.string(), ativa: flagSchema }),
});
const idadeSchema = z.number().int().min(0).max(120);
export const categoriaCadastroSchema = z.strictObject({
  id: uuidV7Schema.optional(), nome: nomeCadastroSchema,
  idade_min: idadeSchema.nullable(), idade_max: idadeSchema.nullable(), genero: z.enum(["M", "F"]).nullable(),
  exige_responsavel_menor: flagSchema, distancia_raia_metros: z.number().finite().positive().max(500).nullable(), valor_override_centavos: centavosSchema.nullable(),
}).refine((v) => v.idade_min === null || v.idade_max === null || v.idade_min <= v.idade_max, { path: ["idade_max"], message: "A idade máxima deve ser igual ou maior que a mínima." });
export type CategoriaCadastro = z.infer<typeof categoriaCadastroSchema>;

/** Lote de preço da internet: vale até o dia informado, inclusive. Depois do último lote vale o preço normal da prova. */
export const lotePrecoSchema = z.strictObject({ ate: dateCivilSchema, valor_centavos: centavosSchema });
export type LotePreco = z.infer<typeof lotePrecoSchema>;
export const MAXIMO_LOTES = 5;
const modalidadeBaseSchema = z.strictObject({
  nome: nomeCadastroSchema, cancha_padrao_id: uuidV7Schema.nullable(), tipo_motor: tipoMotorSchema, tamanho_equipe: z.number().int().min(1).max(10),
  valor_online_centavos: centavosSchema, valor_balcao_centavos: centavosSchema,
  permite_recompra: flagSchema, max_recompras: count.max(10), valor_recompra_centavos: centavosSchema.nullable(),
  permite_inscricao_porteira_aberta: flagSchema, intervalo_minimo_descanso: count.max(500), ordem_exibicao: count.max(9999),
  regras: tiroDeLacoConfigSchema, categorias: z.array(categoriaCadastroSchema).max(40), lotes: z.array(lotePrecoSchema).max(MAXIMO_LOTES, `Use até ${MAXIMO_LOTES} lotes.`),
});
/** Recusa no cadastro o que só travaria no dia da prova: regra inalcançável, contraditória ou sem apuração disponível. */
function conferirModalidade(v: z.infer<typeof modalidadeBaseSchema>, ctx: z.RefinementCtx): void {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: "custom", path, message });
  const { regras } = v;
  if (v.tipo_motor !== "TIRO_DE_LACO" && v.tipo_motor !== "VACA_PARADA") issue(["tipo_motor"], "A apuração desta prova ainda não está disponível no sistema.");
  if (v.tipo_motor === "VACA_PARADA" && v.tamanho_equipe !== 1) issue(["tamanho_equipe"], "A Vaca Parada em equipe ainda não está disponível no sistema; cadastre a prova individual.");
  if (regras.desempate !== "MATA_MATA_MORTE_SUBITA") issue(["regras", "desempate"], "O desempate por redução de raia ainda não está disponível no sistema.");
  const limites = regras.armadas_por_integrante;
  if (limites && limites.length !== v.tamanho_equipe) issue(["regras", "armadas_por_integrante"], "Informe as armadas de cada integrante da equipe.");
  const porVolta = armadasDaEquipePorVolta(regras, v.tamanho_equipe);
  const total = porVolta * regras.voltas_classificatorias;
  for (const [i, forca] of regras.forcas.entries()) {
    if (forca.max_armadas > total) issue(["regras", "forcas", i, "max_armadas"], `A equipe lança ${total} armadas na classificatória; ajuste a faixa da força ${forca.nome}.`);
  }
  const eliminacao = regras.eliminacao_direta;
  if (eliminacao) {
    const maximo = (criterio: z.infer<typeof criterioPositivasSchema> | undefined) =>
      criterio === "POR_LACADOR" ? Math.min(...(limites ?? [regras.armadas_por_volta])) : porVolta;
    if (eliminacao.min_armadas_por_volta_para_seguir > maximo(eliminacao.criterio_positivas)) issue(["regras", "eliminacao_direta", "min_armadas_por_volta_para_seguir"], "O mínimo para seguir é maior que as armadas da volta.");
    for (const [i, regra] of (eliminacao.regras_por_volta ?? []).entries()) {
      if (regra.min_armadas_para_seguir > maximo(regra.criterio_positivas ?? eliminacao.criterio_positivas)) issue(["regras", "eliminacao_direta", "regras_por_volta", i, "min_armadas_para_seguir"], "O mínimo para seguir é maior que as armadas da volta.");
    }
    if (eliminacao.volta_corte_recompra > regras.voltas_classificatorias) issue(["regras", "eliminacao_direta", "volta_corte_recompra"], "O corte da recompra passa da última volta classificatória.");
  }
  if (v.permite_recompra) {
    if (!eliminacao) issue(["permite_recompra"], "A recompra só existe em provas de eliminação direta.");
    else if (eliminacao.volta_corte_recompra < 1) issue(["regras", "eliminacao_direta", "volta_corte_recompra"], "Informe até qual volta a recompra é aceita.");
    if (v.max_recompras < 1) issue(["max_recompras"], "Informe quantas recompras cada inscrição pode fazer.");
    if (v.valor_recompra_centavos === null) issue(["valor_recompra_centavos"], "Informe o valor da recompra.");
  } else {
    if (v.max_recompras !== 0) issue(["max_recompras"], "Sem recompra, o limite deve ser zero.");
    if (v.valor_recompra_centavos !== null) issue(["valor_recompra_centavos"], "Sem recompra, não informe valor.");
    if (eliminacao && eliminacao.volta_corte_recompra !== 0) issue(["regras", "eliminacao_direta", "volta_corte_recompra"], "Sem recompra, o corte deve ser zero.");
  }
  for (const [i, lote] of v.lotes.entries()) {
    const anterior = v.lotes[i - 1];
    if (anterior && lote.ate <= anterior.ate) issue(["lotes", i, "ate"], "Cada lote precisa terminar depois do lote anterior.");
  }
  const repetidos = (valores: string[]) => new Set(valores).size !== valores.length;
  if (repetidos(v.categorias.map(({ nome }) => nome.toLocaleLowerCase("pt-BR")))) issue(["categorias"], "Há categorias com o mesmo nome.");
  if (repetidos(v.categorias.flatMap(({ id }) => id ? [id] : []))) issue(["categorias"], "A mesma categoria foi enviada duas vezes.");
}
export const modalidadeCadastroSchema = modalidadeBaseSchema.superRefine(conferirModalidade);
export type ModalidadeCadastro = z.infer<typeof modalidadeCadastroSchema>;
export const criarModalidadeSchema = z.strictObject({ client_mutation_id: uuidV7Schema, modalidade: modalidadeCadastroSchema });
export const editarModalidadeSchema = criarModalidadeSchema.extend({ versao_esperada: utcTimestampSchema, motivo: motivoCadastroSchema.optional() });
export const excluirModalidadeSchema = z.strictObject({ client_mutation_id: uuidV7Schema, versao_esperada: utcTimestampSchema, motivo: motivoCadastroSchema });
export const canchaRodeioSchema = z.strictObject({ id: uuidV7Schema, nome: z.string(), codigo: z.string(), ativa: flagSchema });
/** Leitura do cadastro. Não reaplica as travas de coerência: um registro antigo precisa abrir para ser corrigido. */
export const modalidadeRodeioSchema = modalidadeBaseSchema.extend({
  id: uuidV7Schema, nome: z.string(), porteira_fechada_em: utcTimestampSchema.nullable(), updated_at: utcTimestampSchema,
  categorias: z.array(z.strictObject({ id: uuidV7Schema, nome: z.string(), idade_min: z.number().int().nullable(), idade_max: z.number().int().nullable(), genero: z.enum(["M", "F"]).nullable(),
    exige_responsavel_menor: flagSchema, distancia_raia_metros: z.number().nullable(), valor_override_centavos: centavosSchema.nullable() })),
  inscricoes: count, prefilas_ativas: count,
});
export type ModalidadeRodeio = z.infer<typeof modalidadeRodeioSchema>;
export const porteiraSchema = z.strictObject({ client_mutation_id: uuidV7Schema, device_id: z.string().trim().min(1).max(200), acao: z.enum(["FECHAR", "REABRIR"]), motivo: motivoCadastroSchema });
export const porteiraEventoSchema = z.strictObject({ modalidade_id: uuidV7Schema, audit_id: uuidV7Schema, acao: z.enum(["FECHAR", "REABRIR"]), motivo: motivoCadastroSchema, porteira_fechada_em: utcTimestampSchema.nullable(), registrado_em: utcTimestampSchema });
export type PorteiraEvento = z.infer<typeof porteiraEventoSchema>;

export const configMidiaSchema = z.object({ intervaloRotacaoSegundos: positiveCount, broadcastDelayMs: count, mostrarPatrocinadoresOverlay: z.boolean() }).strict();
const versaoLinhaSchema = z.string().regex(/^[0-9a-f]{16}$/, "Versão inválida.");
const textoCadastro = (maximo: number) => z.string().trim().min(1, "Preencha este campo.").max(maximo, `Use até ${maximo} caracteres.`);
export const UFS = ["AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA", "MT", "MS", "MG", "PA", "PB", "PR", "PE", "PI", "RJ", "RN", "RS", "RO", "RR", "SC", "SP", "SE", "TO"] as const;
/** Vira o endereço público `/r/[slug]`: sem acento, sem espaço e sem nada que precise ser codificado no link. */
export const slugRodeioSchema = z.string().trim().min(3, "Use pelo menos 3 caracteres.").max(80, "Use até 80 caracteres.").regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Use só letras minúsculas sem acento, números e hífens.");
/** O intervalo de conferência nunca é zero: ele dá tempo de desfazer um toque errado antes de ir ao ar. */
export const midiaCadastroSchema = z.strictObject({
  intervaloRotacaoSegundos: z.number().int().min(3, "Use de 3 a 120 segundos.").max(120, "Use de 3 a 120 segundos."),
  broadcastDelayMs: z.number().int().min(1000, "Use de 1 a 30 segundos.").max(30_000, "Use de 1 a 30 segundos."),
  mostrarPatrocinadoresOverlay: z.boolean(),
});
const DURACAO_MAXIMA_DIAS = 30;
export const MAXIMO_PARCELAS = 6;
/** 1 quer dizer que o CTG não parcela. */
const parcelasMaximasSchema = z.number().int().min(1, `Use de 1 a ${MAXIMO_PARCELAS} parcelas.`).max(MAXIMO_PARCELAS, `Use de 1 a ${MAXIMO_PARCELAS} parcelas.`);
export const rodeioCadastroSchema = z.strictObject({
  nome: textoCadastro(120), slug: slugRodeioSchema, local_parque: textoCadastro(120), cidade: textoCadastro(80), uf: z.enum(UFS, "Escolha o estado."),
  data_inicio: dateCivilSchema, data_fim: dateCivilSchema, aceitar_cartao_online: flagSchema,
  cartao_cutoff_dias_antes: z.number().int().min(5, "O cartão fecha no mínimo 5 dias antes do início.").max(60, "Use até 60 dias."), midia: midiaCadastroSchema,
  pix_dividido: flagSchema, pix_parcelas_max: parcelasMaximasSchema, cartao_parcelas_max: parcelasMaximasSchema,
}).superRefine((v, ctx) => {
  const dias = (Date.parse(v.data_fim) - Date.parse(v.data_inicio)) / 86_400_000;
  if (dias < 0) ctx.addIssue({ code: "custom", path: ["data_fim"], message: "O fim não pode ser antes do início." });
  else if (dias >= DURACAO_MAXIMA_DIAS) ctx.addIssue({ code: "custom", path: ["data_fim"], message: `O rodeio pode durar até ${DURACAO_MAXIMA_DIAS} dias.` });
});
export type RodeioCadastro = z.infer<typeof rodeioCadastroSchema>;
export const criarRodeioSchema = z.strictObject({ client_mutation_id: uuidV7Schema, rodeio: rodeioCadastroSchema });
export const editarRodeioSchema = criarRodeioSchema.extend({ versao_esperada: utcTimestampSchema, motivo: motivoCadastroSchema.optional() });
export const abrirInscricoesSchema = z.strictObject({ client_mutation_id: uuidV7Schema, versao_esperada: utcTimestampSchema });
/** Leitura do cadastro. Não reaplica as travas: um registro antigo precisa abrir para ser corrigido. */
export const rodeioConfiguradoSchema = z.strictObject({
  id: uuidV7Schema, nome: z.string(), slug: z.string(), local_parque: z.string(), cidade: z.string(), uf: z.string(), data_inicio: z.string(), data_fim: z.string(),
  regulamento_base: z.string(), modelo_cobranca: modeloCobrancaSchema, piso_minimo_centavos: centavosSchema, aceitar_cartao_online: flagSchema, cartao_cutoff_dias_antes: z.number().int(),
  pix_dividido: flagSchema, pix_parcelas_max: z.number().int(), cartao_parcelas_max: z.number().int(),
  status: statusRodeioSchema, midia: configMidiaSchema, updated_at: utcTimestampSchema,
});
export type RodeioConfigurado = z.infer<typeof rodeioConfiguradoSchema>;

/** Imagem já reduzida pelo navegador: endereço HTTPS ou o próprio arquivo embutido, que funciona no parque sem internet. */
const imagemSchema = (maximo: number) => z.string().trim().min(1, "Escolha uma imagem.").max(maximo, "A imagem ficou grande demais. Envie uma menor.").nullable();
export const LIMITE_LOGO = 120_000, LIMITE_BANNER = 260_000;
export const cotaPatrocinioSchema = z.enum(["MASTER", "OURO", "PRATA", "APOIO"]);
export const patrocinadorCadastroSchema = z.strictObject({
  nome_empresa: textoCadastro(80), cota: cotaPatrocinioSchema, peso_rotacao: z.number().int().min(1, "Use de 1 a 10.").max(10, "Use de 1 a 10."),
  exibir_telao: flagSchema, exibir_overlay: flagSchema, exibir_mobile: flagSchema, valor_cota_centavos: centavosSchema, ativo: flagSchema,
});
/** Sem o campo, a imagem gravada fica como está; nulo retira. */
const imagensPatrocinador = { logo: imagemSchema(LIMITE_LOGO).optional(), banner: imagemSchema(LIMITE_BANNER).optional() };
export const criarPatrocinadorSchema = z.strictObject({ client_mutation_id: uuidV7Schema, patrocinador: patrocinadorCadastroSchema, ...imagensPatrocinador });
export const editarPatrocinadorSchema = criarPatrocinadorSchema.extend({ versao_esperada: versaoLinhaSchema });
export const patrocinadorRodeioSchema = patrocinadorCadastroSchema.extend({ id: uuidV7Schema, nome_empresa: z.string(), peso_rotacao: z.number().int(), logo: z.string().nullable(), banner: z.string().nullable(), versao: versaoLinhaSchema });
export type PatrocinadorRodeio = z.infer<typeof patrocinadorRodeioSchema>;

export const configuracaoRodeioSchema = z.strictObject({
  rodeio: rodeioConfiguradoSchema, patrocinadores: z.array(patrocinadorRodeioSchema), inscricoes: count,
  /** Só o servidor: o link do ERP costuma trazer uma chave. */
  erp_servidor: z.string().nullable(),
  /** O que falta para abrir as inscrições. Vazio quando já pode abrir, ou quando já abriu. */
  pendencias: z.array(z.string()),
});
export type ConfiguracaoRodeio = z.infer<typeof configuracaoRodeioSchema>;

/** Faixas de rede local (RFC 1918): é onde fica o computador do parque, qualquer que seja o roteador ou o celular que faz a rede. */
export function ipPrivado(ip: string): boolean {
  if (!/^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(ip)) return false;
  const [a = 0, b = 0, c = 0, d = 0] = ip.split(".").map(Number);
  return Math.max(a, b, c, d) <= 255 && (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
}
/** Endereço do computador do parque para os aparelhos: sempre HTTPS, sempre pelo número da rede local, sem nada depois. */
export const enderecoParqueSchema = z.string().refine((valor) => valor.startsWith("https://") && ipPrivado(valor.slice(8)), "Endereço da rede do parque inválido.");
/** O que o computador do parque confere em si mesmo ao terminar a instalação, com o nome que se lê na tela. */
export const ITENS_CONFERENCIA = {
  REDE: "Rede do parque", CERTIFICADO: "Certificado", HUB: "Programa do rodeio", TELAS: "Telas", NUVEM: "Conversa com a nuvem", RELOGIO: "Relógio", IMPRESSORA: "Impressora", ENERGIA: "Energia e descanso de tela", DISCO: "Espaço em disco",
} as const satisfies Record<string, string>;
export const itemConferenciaSchema = z.enum(["REDE", "CERTIFICADO", "HUB", "TELAS", "NUVEM", "RELOGIO", "IMPRESSORA", "ENERGIA", "DISCO"]);
export type ItemConferencia = z.infer<typeof itemConferenciaSchema>;
/** `ATENCAO` deixa trabalhar, mas alguém precisa olhar; `FALHA` impede o rodeio de funcionar. */
export const conferenciaParqueSchema = z.array(z.strictObject({ item: itemConferenciaSchema, situacao: z.enum(["OK", "ATENCAO", "FALHA"]), detalhe: z.string().trim().min(1).max(400) })).min(1).max(20)
  .refine((itens) => new Set(itens.map(({ item }) => item)).size === itens.length, "Cada item da conferência aparece uma vez só.");
export type ConferenciaParque = z.infer<typeof conferenciaParqueSchema>;

/** Letras e números que não se confundem (base32 de Crockford). Lido de volta, O vale 0, e I ou L valem 1. */
export const ALFABETO_CODIGO = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const codigoDigitadoSchema = z.string().max(60).transform((valor) => valor.toUpperCase().replace(/[\s-]/g, "").replaceAll("O", "0").replace(/[IL]/g, "1")).refine((valor) => /^[0-9A-HJKMNP-TV-Z]{12}$/.test(valor), "Confira o código: são 12 letras e números, como aparecem no painel.");
export const VALIDADE_CODIGO_HORAS = 24;
/** `codigo` vem com traços, como a pessoa lê. */
const codigoInstalacaoSchema = z.strictObject({ id: uuidV7Schema, nome: z.string(), device_id: uuidV7Schema, codigo: z.string().regex(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/), comando: z.string(), expira_em: utcTimestampSchema });
export type CodigoInstalacao = z.infer<typeof codigoInstalacaoSchema>;
/** PRONTO: instalado e livre. OPERANDO: comanda um rodeio que ainda não terminou. TROCADO: a direção pôs outro no lugar. RETIRADO: a nuvem não aceita mais. */
export const situacaoComputadorSchema = z.enum(["PRONTO", "OPERANDO", "TROCADO", "RETIRADO"]);
const computadorInstaladoSchema = z.strictObject({
  device_id: uuidV7Schema, nome: z.string(), maquina: z.string(), versao: z.string(), endereco: enderecoParqueSchema.nullable(), /** Número da autoridade do certificado: igual nos computadores que os mesmos aparelhos já aceitam. */ certificado: z.string().regex(/^[0-9A-F]{8}$/).nullable(), instalado_em: utcTimestampSchema,
  conferido_em: utcTimestampSchema.nullable(), conferencia: conferenciaParqueSchema.nullable(), situacao: situacaoComputadorSchema, /** Rodeios em andamento que ele comanda. */ rodeios: z.array(z.string()), retirado_em: utcTimestampSchema.nullable(),
});
export type ComputadorInstalado = z.infer<typeof computadorInstaladoSchema>;
/** `disponivel`: esta nuvem sabe instalar com código. Sem isso, a instalação é feita à mão por quem cuida do sistema. */
export const computadoresSchema = z.strictObject({ disponivel: z.boolean(), codigos: z.array(codigoInstalacaoSchema), computadores: z.array(computadorInstaladoSchema) });
export type Computadores = z.infer<typeof computadoresSchema>;
/** `device_id` só quando a direção já registrou uma troca e este é o computador que vai entrar. */
export const gerarCodigoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, nome: z.string().trim().min(3, "Dê um nome que a equipe reconheça, como Notebook da secretaria.").max(60), device_id: uuidV7Schema.optional() });
export const cancelarCodigoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, codigo_id: uuidV7Schema });
export const retirarComputadorSchema = z.strictObject({ client_mutation_id: uuidV7Schema, device_id: uuidV7Schema, motivo: motivoCadastroSchema });

/** O que o próprio computador manda ao se instalar. */
const maquinaSchema = z.string().trim().min(1).max(80), versaoPacoteSchema = z.string().regex(/^[0-9A-Za-z][0-9A-Za-z._-]{0,59}$/);
export const instalarComputadorSchema = z.strictObject({ client_mutation_id: uuidV7Schema, codigo: codigoDigitadoSchema, maquina: maquinaSchema, versao: versaoPacoteSchema });
export const computadorConfiguradoSchema = z.strictObject({ device_id: uuidV7Schema, nome: z.string(), entidade: z.string(), token: z.string().min(32), jwt_secret: z.string().min(32), portal_url: z.url(),
  /** Chave da autoridade que assina os certificados do parque: a mesma nos computadores do CTG, para os aparelhos confiarem uma vez só. */
  autoridade_pem: z.string().regex(/^-----BEGIN PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+-----END PRIVATE KEY-----\n$/) });
export type ComputadorConfigurado = z.infer<typeof computadorConfiguradoSchema>;
export const situacaoParqueSchema = z.strictObject({ client_mutation_id: uuidV7Schema, maquina: maquinaSchema, versao: versaoPacoteSchema, endereco: enderecoParqueSchema.nullable(), certificado_pem: z.string().min(1).max(8_192).nullable(), conferencia: conferenciaParqueSchema });
/** O pacote de programas que a nuvem entrega ao computador, com a conta que prova que chegou inteiro. */
export const pacoteParqueSchema = z.strictObject({ versao: versaoPacoteSchema, sistema: z.literal("linux-x64"), arquivo: z.string().regex(/^[0-9A-Za-z][0-9A-Za-z._-]{0,99}$/), bytes: z.number().int().positive(), sha256: z.string().regex(/^[0-9a-f]{64}$/) });
export type PacoteParque = z.infer<typeof pacoteParqueSchema>;
/** CARREGAR traz o rodeio que começou; RECUPERAR refaz o de um computador trocado; AGUARDAR ainda não é hora; OUTRO já é de outro computador. */
export const rodeiosDoComputadorSchema = z.strictObject({ computador: z.string(), entidade: z.string(), rodeios: z.array(z.strictObject({ id: uuidV7Schema, nome: z.string(), data_inicio: z.string(), acao: z.enum(["CARREGAR", "RECUPERAR", "AGUARDAR", "OUTRO"]),
  /** Só em RECUPERAR: onde os aparelhos ainda procuram o rodeio. Quem entra assume esse endereço. */
  endereco_anterior: enderecoParqueSchema.nullable() })) });
export type RodeiosDoComputador = z.infer<typeof rodeiosDoComputadorSchema>;

/** O Hub contando de si para quem cuida do computador em que ele roda. */
export const situacaoHubSchema = z.strictObject({ device_id: uuidV7Schema, trocado: z.boolean(), rodeios: z.array(z.strictObject({ id: uuidV7Schema, nome: z.string(), status: statusRodeioSchema })), /** Registros que a nuvem ainda não confirmou. */ por_enviar: count });
export type SituacaoHub = z.infer<typeof situacaoHubSchema>;

/** O que o computador do parque mostra a quem abre o endereço dele sem saber a tela: os rodeios que estão nele e as canchas. Sem PIN, só vai o que já é público. */
export const inicioParqueSchema = z.strictObject({ rodeios: z.array(z.strictObject({ id: uuidV7Schema, nome: z.string(), status: statusRodeioSchema, canchas: z.array(z.strictObject({ id: uuidV7Schema, nome: z.string() })) })) });
export type InicioParque = z.infer<typeof inicioParqueSchema>;

/** O computador que opera o rodeio no parque, visto da nuvem, e as trocas já feitas. */
export const computadorParqueSchema = z.strictObject({
  /** Nulo enquanto nenhum computador assumiu o rodeio. `nome` é nulo no computador instalado à mão. */
  atual: z.strictObject({ device_id: uuidV7Schema, nome: z.string().nullable(), assumiu_em: utcTimestampSchema, ultima_seq: count, ultimo_registro_em: utcTimestampSchema.nullable() }).nullable(),
  /** Instalados e que nunca comandaram rodeio: podem entrar numa troca. */
  reservas: z.array(z.strictObject({ device_id: uuidV7Schema, nome: z.string(), maquina: z.string() })),
  /** Esta nuvem instala computador com código. Sem isso, a tela ensina a instalação à mão. */
  instalacao: z.boolean(),
  /** Por que a troca não pode ser feita agora. Nulo quando pode. */
  impedimento: z.string().nullable(),
  /** Outros rodeios que o mesmo computador ainda opera: cada um precisa da própria troca. */
  outros_rodeios: z.array(z.string()),
  trocas: z.array(z.strictObject({ device_anterior: uuidV7Schema, device_novo: uuidV7Schema, ultima_seq: count, criado_em: utcTimestampSchema, motivo: z.string(), por: z.string() })),
});
export type ComputadorParque = z.infer<typeof computadorParqueSchema>;
/** `ultima_seq` é o que a direção viu antes de assinar: se algo novo chegou do computador antigo, ele ainda está vivo. */
export const trocarHubSchema = z.strictObject({ client_mutation_id: uuidV7Schema, device_novo: uuidV7Schema, ultima_seq: count, motivo: motivoCadastroSchema });

/** Quem trabalha no rodeio. O perfil de suporte da plataforma não é criado nem visto por aqui. */
export const papelEquipeSchema = roleSchema.exclude(["SUPER_ADMIN"]);
export const emailSchema = z.string().trim().toLowerCase().pipe(z.email("E-mail inválido.").max(254, "Use até 254 caracteres."));
const PIN_OBVIO = new Set(["012345", "123456", "234567", "345678", "456789", "567890", "987654", "876543", "765432", "654321", "543210", "121212", "123123", "112233"]);
export const pinNovoSchema = pinSchema.refine((pin) => new Set(pin).size > 1 && !PIN_OBVIO.has(pin), "Este PIN é fácil de adivinhar. Escolha outro.");
/** O bcrypt só considera os primeiros 72 bytes: passar disso daria a impressão de uma senha mais forte do que a gravada. */
export const senhaNovaSchema = z.string().min(10, "Use pelo menos 10 caracteres.").refine((senha) => new TextEncoder().encode(senha).length <= 72, "Use uma senha mais curta.");
export const membroEquipeCadastroSchema = z.strictObject({ nome: textoCadastro(120), email: emailSchema.nullable(), papel: papelEquipeSchema, ativo: flagSchema });
export const criarMembroEquipeSchema = z.strictObject({ client_mutation_id: uuidV7Schema, membro: membroEquipeCadastroSchema.omit({ ativo: true }) });
export const editarMembroEquipeSchema = z.strictObject({ client_mutation_id: uuidV7Schema, membro: membroEquipeCadastroSchema, versao_esperada: versaoLinhaSchema, motivo: motivoCadastroSchema.optional() });
export const definirPinSchema = z.strictObject({ client_mutation_id: uuidV7Schema, pin: pinNovoSchema.nullable() });
export const definirSenhaSchema = z.strictObject({ client_mutation_id: uuidV7Schema, senha: senhaNovaSchema.nullable() });
export const membroEquipeSchema = z.strictObject({ id: uuidV7Schema, nome: z.string(), email: z.string().nullable(), papel: papelEquipeSchema, ativo: flagSchema, tem_pin: z.boolean(), tem_senha: z.boolean(), versao: versaoLinhaSchema });
export type MembroEquipe = z.infer<typeof membroEquipeSchema>;
export const equipeRodeioSchema = z.strictObject({ equipe: z.array(membroEquipeSchema), eu: uuidV7Schema, pode_editar: z.boolean() });
export type EquipeRodeio = z.infer<typeof equipeRodeioSchema>;
/** Tirar e devolver o acesso de um jurado no computador do parque, durante o rodeio, mesmo sem internet. */
const acaoAcessoSchema = z.enum(["RETIRAR", "DEVOLVER"]);
export const acessoParqueSchema = z.strictObject({ client_mutation_id: uuidV7Schema, device_id: z.string().trim().min(1).max(200), acao: acaoAcessoSchema, motivo: motivoCadastroSchema, pin: pinSchema });
export const acessoParqueEventoSchema = z.strictObject({ usuario_id: uuidV7Schema, audit_id: uuidV7Schema, acao: acaoAcessoSchema, motivo: motivoCadastroSchema, registrado_em: utcTimestampSchema });
export type AcessoParqueEvento = z.infer<typeof acessoParqueEventoSchema>;
/** `corte` diz quem tirou o acesso aqui no parque. Sem acesso e sem corte, quem tirou foi o patrão, pela internet, e só ele devolve. */
export const acessosParqueSchema = z.strictObject({ jurados: z.array(z.strictObject({ id: uuidV7Schema, nome: nomeSchema, ativo: flagSchema, tem_pin: z.boolean(),
  corte: z.strictObject({ motivo: z.string(), em: utcTimestampSchema, responsavel: nomeSchema }).nullable() })) });
export type AcessosParque = z.infer<typeof acessosParqueSchema>;

export const enderecoErpSchema = z.strictObject({ client_mutation_id: uuidV7Schema, url: z.string().trim().max(2_000).nullable(), motivo: motivoCadastroSchema });
export const canchaEventTypeSchema = z.enum([
  "INSCRICAO_PRESENCIAL_CRIADA", "PRE_FILA_RESGATADA", "RECOMPRA_CRIADA", "CHECKIN_CANCHA_REGISTRADO", "CAIXA_MOVIMENTO_REGISTRADO", "ORDEM_VOLTA_GERADA", "INSCRICAO_ENCAIXADA_FILA_VIVA", "BRETE_PONTEIRO_ATUALIZADO", "INSCRICAO_PULADA_FILA", "INSCRICAO_RECHAMADA_FILA", "INSCRICAO_WO_PIN", "JULGAMENTO_REGISTRADO", "JULGAMENTO_DESFEITO", "JULGAMENTO_OFFLINE_DESFEITO", "JULGAMENTO_REVISADO", "ARMADA_RECUSADA_DESCONSIDERADA", "VOLTA_HOMOLOGADA_PIN", "FORCA_ENCERRADA_RACHA_PIN", "PREMIACAO_HOMOLOGADA_PIN", "PORTEIRA_MODALIDADE_ATUALIZADA", "ACESSO_EQUIPE_ATUALIZADO", "INSCRICAO_ONLINE_DECIDIDA", "CREDITOS_CHUVA_CONVERTIDOS_PIN", "OPERACAO_ENCERRADA",
]);
export type CanchaEventType = z.infer<typeof canchaEventTypeSchema>;
// The SPEC deliberately leaves payload open; reject non-JSON values and never send PINs in the event stream.
export type JsonValue = null | string | number | boolean | JsonValue[] | { [key: string]: JsonValue };
export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([z.null(), z.string(), z.number().finite(), z.boolean(), z.array(jsonValueSchema), z.record(z.string(), jsonValueSchema)]));
function hasCredential(value: JsonValue): boolean {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasCredential);
  return Object.entries(value).some(([key, child]) => /^(pin|pin_cancha_hash|password|password_hash|senha|jwt_secret|hub_sync_token)$/i.test(key) || hasCredential(child));
}
const eventPayloadSchema = z.record(z.string(), jsonValueSchema).refine((value) => !hasCredential(value), "Credenciais não podem integrar o stream de eventos.");
export const canchaEventEnvelopeSchema = mutationSchema.extend({
  seq: positiveCount.optional(), device_id: z.string().min(1).max(200), tenant_id: uuidV7Schema, rodeio_id: uuidV7Schema, cancha_id: uuidV7Schema.optional(), event_type: canchaEventTypeSchema, actor_user_id: uuidV7Schema, occurred_at: utcTimestampSchema, payload: eventPayloadSchema,
}).strict();
export type CanchaEventEnvelope = z.infer<typeof canchaEventEnvelopeSchema>;
export const syncBatchSchema = z.array(canchaEventEnvelopeSchema).min(1);
export const consentimentoLgpdSchema = z.object({ responsavel_legal_nome: nomeSchema, responsavel_legal_cpf: cpfSchema, responsavel_legal_telefone: z.string().min(1).max(30).optional(), consentimento_lgpd_em: utcTimestampSchema, consentimento_lgpd_versao: z.string().trim().min(1), mascarar_nome_publico: flagSchema.default(0) }).strict();
export const generoSchema = z.enum(["M", "F"]);
export const membroInscricaoSchema = z.object({ cpf: cpfSchema, nome: nomeSchema, data_nascimento: dateCivilSchema.optional(), genero: generoSchema.optional(), entidade_padrao_id: uuidV7Schema.optional(), nome_cavalo_opcional: nomeSchema.optional(), chave_cavalo_compartilhado: z.string().trim().min(1).optional(), consentimento: consentimentoLgpdSchema.optional() }).strict();
export const preFilaSchema = mutationSchema.extend({ modalidade_id: uuidV7Schema, categoria_id: uuidV7Schema.optional(), membros: z.array(membroInscricaoSchema).min(1).max(10), termo_aceite_versao: z.string().trim().min(1) }).strict();
/** CTG, piquete ou outra entidade do diretório nacional. Não é dado pessoal. */
export const entidadeOpcaoSchema = z.strictObject({ id: uuidV7Schema, nome: z.string(), cidade_uf: z.string() });
export type EntidadeOpcao = z.infer<typeof entidadeOpcaoSchema>;
export const buscaEntidadesSchema = z.strictObject({ entidades: z.array(entidadeOpcaoSchema).max(10) });
export const tipoEntidadeSchema = z.enum(["CTG", "PIQUETE", "CABANA", "DTG", "PTG"]);
/** O diretório é de todas as organizações: daqui só se inclui, nunca se altera nem se apaga o que outra já usa. */
export const criarEntidadeSchema = z.strictObject({ client_mutation_id: uuidV7Schema, entidade: z.strictObject({
  nome: textoCadastro(120), tipo: tipoEntidadeSchema, cidade: textoCadastro(80), uf: z.enum(UFS, "Escolha o estado."),
}) });
/** Texto provisório, derivado da SPEC 9.6; precisa de validação jurídica da organização. Mudou o texto, muda a versão. */
export const TERMO_INSCRICAO = {
  versao: "1",
  texto: "Declaro que os dados informados são verdadeiros, que conheço o regulamento do rodeio e que estou autorizado a inscrever os integrantes da equipe. Declaro ciência de que não há reembolso da inscrição depois do início da prova.",
} as const;
/** Aceite do responsável por menor de 18 anos (LGPD, art. 14). Texto provisório, precisa de validação jurídica da organização. Mudou o texto, muda a versão. */
export const TERMO_RESPONSAVEL = {
  versao: "1",
  texto: "Como responsável legal, autorizo a participação do menor neste rodeio e o uso do nome, do CPF, da data de nascimento e da entidade dele para a inscrição, a chamada na cancha e a divulgação dos resultados.",
} as const;
export const metodoOnlineSchema = z.enum(["PIX", "CARTAO_CREDITO"]);
export type MetodoOnline = z.infer<typeof metodoOnlineSchema>;
/** Como a inscrição é dividida. UNICA é uma cobrança só; nas demais há uma transação por parte. */
export const formaOnlineSchema = z.enum(["UNICA", "PIX_DIVIDIDO", "PIX_PARCELADO", "CARTAO_PARCELADO"]);
export type FormaOnline = z.infer<typeof formaOnlineSchema>;
/** Empresas que cobram a inscrição. SANDBOX é a demonstração, que não move dinheiro. Cada CTG recebe por uma delas. */
export const provedorPagamentoSchema = z.enum(["SANDBOX", "ASAAS", "MERCADO_PAGO"]);
export type ProvedorPagamento = z.infer<typeof provedorPagamentoSchema>;
const pagadorSchema = z.strictObject({ nome: nomeSchema, cpf: cpfSchema });
const parcelasSchema = z.number().int().min(2).max(MAXIMO_PARCELAS);
export const planoPagamentoSchema = z.discriminatedUnion("forma", [
  z.strictObject({ forma: z.literal("UNICA") }),
  /** Uma parte por integrante. O `pagador` paga a primeira; a mesma pessoa pode pagar mais de uma. */
  z.strictObject({ forma: z.literal("PIX_DIVIDIDO"), demais_pagadores: z.array(pagadorSchema).min(1).max(9) }),
  z.strictObject({ forma: z.literal("PIX_PARCELADO"), parcelas: parcelasSchema }),
  z.strictObject({ forma: z.literal("CARTAO_PARCELADO"), parcelas: parcelasSchema }),
]);
export type PlanoPagamento = z.infer<typeof planoPagamentoSchema>;
/** O pagador só é repassado ao provedor de pagamento; o sistema não o guarda. */
export const checkoutSchema = mutationSchema.extend({
  modalidade_id: uuidV7Schema, categoria_id: uuidV7Schema.optional(), entidade_representada_id: uuidV7Schema.optional(),
  membros: z.array(membroInscricaoSchema).min(1).max(10), metodo: metodoOnlineSchema.default("PIX"),
  pagador: pagadorSchema, plano: planoPagamentoSchema.default({ forma: "UNICA" }),
  /** Só o Mercado Pago pede. Vale para todas as partes e, como o pagador, não fica guardado. */
  email_pagador: emailSchema.optional(),
  /** Quanto a tela mostrou. Se o lote virou nesse meio-tempo, a inscrição é recusada em vez de cobrar outro valor. */
  valor_previsto_centavos: centavosSchema.optional(),
  termo_aceite_versao: z.string().trim().min(1).max(40), ciente_sem_reembolso: z.literal(true),
}).strict().superRefine((v, ctx) => {
  if (v.plano.forma !== "UNICA" && (v.metodo === "CARTAO_CREDITO") !== (v.plano.forma === "CARTAO_PARCELADO")) ctx.addIssue({ code: "custom", path: ["plano", "forma"], message: "A forma de dividir não combina com o meio de pagamento." });
  if (v.plano.forma === "PIX_DIVIDIDO" && v.plano.demais_pagadores.length !== v.membros.length - 1) ctx.addIssue({ code: "custom", path: ["plano", "demais_pagadores"], message: "Informe quem paga a parte de cada integrante." });
});
/** PAGA quer dizer equipe inscrita. Com o rodeio em andamento o dinheiro pode chegar antes da decisão da secretaria, e isso aparece como tal. */
export const situacaoCobrancaSchema = z.enum(["EM_PREPARACAO", "AGUARDANDO_PAGAMENTO", "PAGA_EM_PARTE", "PAGA", "PAGA_AGUARDANDO_SECRETARIA", "PAGA_A_DEVOLVER", "CANCELADA", "ESTORNADA"]);
/** Uma parte da inscrição. O cartão parcelado aparece como uma só, com o número de parcelas: quem paga autoriza tudo de uma vez. */
export const parteCobrancaSchema = z.strictObject({
  numero: positiveCount, parcelas: positiveCount, situacao: z.enum(["EM_PREPARACAO", "AGUARDANDO_PAGAMENTO", "PAGA", "CANCELADA", "ESTORNADA"]),
  valor_total_centavos: centavosSchema, vence_em: dateCivilSchema, pix_copia_e_cola: z.string().nullable(), url_pagamento: z.string().nullable(),
});
export type ParteCobranca = z.infer<typeof parteCobrancaSchema>;
/** Tudo o que o portal mostra de uma cobrança: nenhum nome, documento ou contato. */
export const cobrancaPublicaSchema = z.strictObject({
  inscricao_id: uuidV7Schema, codigo_formacao: z.string(), modalidade: z.string(), situacao: situacaoCobrancaSchema, metodo: metodoOnlineSchema,
  valor_inscricao_centavos: centavosSchema, valor_total_centavos: centavosSchema, vence_em: dateCivilSchema,
  pix_copia_e_cola: z.string().nullable(), url_pagamento: z.string().nullable(), demonstracao: z.boolean(),
  /** Na forma UNICA há uma parte só, igual aos campos acima. Dividida, os campos acima somam as partes e os códigos ficam em cada uma. */
  forma: formaOnlineSchema, partes: z.array(parteCobrancaSchema).min(1), provedor: provedorPagamentoSchema,
});
export type CobrancaPublica = z.infer<typeof cobrancaPublicaSchema>;
const precoPublicoSchema = z.strictObject({
  inscricao_centavos: centavosSchema, total_pix_centavos: centavosSchema.nullable(), total_cartao_centavos: centavosSchema.nullable(), balcao_centavos: centavosSchema,
  /** Preço promocional em vigor: até quando vale e quanto passa a custar no dia seguinte. */
  lote: z.strictObject({ ate: dateCivilSchema, proximo_centavos: centavosSchema }).nullable(),
  /** Um valor por integrante, na ordem das partes. */
  pix_dividido: z.strictObject({ valores_centavos: z.array(centavosSchema).min(2) }).nullable(),
  pix_parcelado: z.array(z.strictObject({ parcelas: z.array(z.strictObject({ valor_centavos: centavosSchema, vence_em: dateCivilSchema })).min(2) })),
  cartao_parcelado: z.array(z.strictObject({ parcelas: positiveCount, valor_parcela_centavos: centavosSchema, total_centavos: centavosSchema })),
});
export type PrecoPublico = z.infer<typeof precoPublicoSchema>;
export const rodeioPublicoSchema = z.strictObject({
  nome: z.string(), slug: z.string(), entidade: z.string(), local_parque: z.string(), cidade: z.string(), uf: z.string(), data_inicio: dateCivilSchema, data_fim: dateCivilSchema,
  status: statusRodeioSchema, inscricoes_abertas: z.boolean(), termo: z.strictObject({ versao: z.string(), texto: z.string() }),
  pagamento_online: z.strictObject({ disponivel: z.boolean(), demonstracao: z.boolean(), cartao: z.boolean(), motivo_bloqueio_cartao: z.string().nullable(), dias_ate_inicio: z.number().int(),
    provedor: provedorPagamentoSchema.nullable(), /** O provedor exige o e-mail de quem paga. */ exige_email: z.boolean(),
    /** Em quantas vezes o cartão pode ser dividido na página do provedor, com os juros dele por conta de quem paga. Nulo quando o parcelamento é escolhido aqui, com o valor em `cartao_parcelado`. */
    cartao_vezes_na_pagina: positiveCount.nullable() }),
  modalidades: z.array(z.strictObject({
    id: uuidV7Schema, nome: z.string(), tipo_motor: tipoMotorSchema, tamanho_equipe: positiveCount, porteira_aberta: z.boolean(), preco: precoPublicoSchema,
    recompra: z.strictObject({ valor_centavos: centavosSchema, maximo: positiveCount }).nullable(),
    categorias: z.array(z.strictObject({ id: uuidV7Schema, nome: z.string(), idade_min: z.number().int().nullable(), idade_max: z.number().int().nullable(), genero: z.enum(["M", "F"]).nullable(), exige_responsavel_menor: z.boolean(), preco: precoPublicoSchema })),
  })),
});
export type RodeioPublico = z.infer<typeof rodeioPublicoSchema>;
/** Formas de receber dinheiro no balcão. O crédito por chuva vai à parte, em `creditos`. */
export const metodoBalcaoSchema = z.enum(["DINHEIRO", "PIX", "CARTAO_CREDITO", "CARTAO_DEBITO"]);
export type MetodoBalcao = z.infer<typeof metodoBalcaoSchema>;
/** Dados do cadastro que podem contradizer o que foi informado no balcão. */
export const campoCadastroSchema = z.enum(["nome", "data_nascimento", "genero", "responsavel_legal"]);
export type CampoCadastro = z.infer<typeof campoCadastroSchema>;
export const decisaoCadastroSchema = z.enum(["MANTER_CADASTRO", "USAR_INFORMADO"]);
export type DecisaoCadastro = z.infer<typeof decisaoCadastroSchema>;
const pagamentoBalcao = {
  client_mutation_id: uuidV7Schema, sessao_caixa_id: uuidV7Schema, device_id: z.string().trim().min(1).max(200),
  // Fica de fora só quando os créditos cobrem o valor inteiro.
  metodo: metodoBalcaoSchema.optional(),
  /** Créditos por chuva dos integrantes, na ordem em que devem ser gastos. */
  creditos: z.array(uuidV7Schema).min(1).max(50).refine((ids) => new Set(ids).size === ids.length, "Informe cada crédito uma única vez.").optional(),
  // Só vale quando nenhuma posição respeita o descanso configurado. A secretaria assume a escolha, que fica na auditoria.
  aceitar_descanso_reduzido: z.literal(true).optional(),
  /** Quanto a tela mostrou à equipe. Se o preço mudou no Hub nesse meio-tempo, a gravação é recusada em vez de cobrar outro valor. */
  valor_previsto_centavos: centavosSchema.optional(),
};
const temPagamento = ({ metodo, creditos }: { metodo?: unknown; creditos?: unknown }) => metodo !== undefined || creditos !== undefined;
const conferencias = z.array(z.strictObject({ cpf: cpfSchema, decisao: decisaoCadastroSchema })).min(1).max(10)
  .refine((itens) => new Set(itens.map(({ cpf }) => cpf)).size === itens.length, "Informe uma decisão por integrante.").optional();
/** Laçadores diferentes montando o mesmo cavalo: a fila passa a respeitar o descanso dele. O parceiro pode ser da própria equipe ou já estar inscrito na modalidade. */
const cavalosCompartilhados = z.array(z.strictObject({ cpf: cpfSchema, com_cpf: cpfSchema }).refine(({ cpf, com_cpf }) => cpf !== com_cpf, "Escolha outra pessoa para dividir o cavalo.")).min(1).max(10)
  .refine((pares) => new Set(pares.map(({ cpf }) => cpf)).size === pares.length, "Informe um parceiro de cavalo por integrante.").optional();
const equipeBalcao = { modalidade_id: uuidV7Schema, categoria_id: uuidV7Schema.optional(), membros: z.array(membroInscricaoSchema).min(1).max(10), cavalos_compartilhados: cavalosCompartilhados };
const codigoBalcao = { codigo_curto: codigoCurtoSchema, cavalos_compartilhados: cavalosCompartilhados };
/** Modo Turbo: código da pré-fila ou equipe digitada, nunca os dois. */
export const inscricaoBalcaoSchema = z.union([
  z.strictObject({ ...pagamentoBalcao, ...codigoBalcao, conferencias }).refine(temPagamento, "Informe a forma de pagamento."),
  z.strictObject({ ...pagamentoBalcao, ...equipeBalcao, conferencias }).refine(temPagamento, "Informe a forma de pagamento."),
]);
export const recompraBalcaoSchema = z.strictObject(pagamentoBalcao).refine(temPagamento, "Informe a forma de pagamento.");
/** Prévia do pagamento. Com as decisões sobre o cadastro, ela já confere idade e categoria antes de a equipe pagar. */
export const consultaBalcaoSchema = z.union([z.strictObject({ ...codigoBalcao, conferencias }), z.strictObject({ ...equipeBalcao, conferencias }), z.strictObject({ inscricao_id: uuidV7Schema })]);
/** Resposta do Hub a uma inscrição ou recompra recebida no balcão. */
export const inscricaoRecebidaSchema = z.strictObject({ inscricao_id: uuidV7Schema, codigo_formacao: z.string(), posicao: positiveCount.nullable(), comprovante_base64: z.string().optional() });
/** Código de recompra pedido pelo celular. O CPF prova que a pessoa é da equipe; quem erra não descobre se o código existe. */
export const recompraPublicaSchema = mutationSchema.extend({ codigo_formacao: z.string().trim().toUpperCase().regex(/^(ON|SEC)-\d{4,9}$/), cpf: cpfSchema, termo_aceite_versao: z.string().trim().min(1).max(40) }).strict();
export const preFilaRespostaSchema = z.strictObject({ codigo_curto: codigoCurtoSchema, expira_em: utcTimestampSchema });
export const recompraPublicaRespostaSchema = preFilaRespostaSchema.extend({ valor_centavos: centavosSchema });
/**
 * Pagamento ou estorno online que chegou depois de o rodeio começar. Uma pessoa decide cada caso no Hub:
 * INCLUIR ou DEVOLVER um pagamento tardio, ou COMPLETAR no caixa o que faltou de um pagamento em partes (secretaria); RETIRAR ou MANTER a equipe cujo pagamento foi estornado (direção).
 */
export const acaoOnlineSchema = z.enum(["INCLUIR", "COMPLETAR", "DEVOLVER", "RETIRAR", "MANTER"]);
export type AcaoOnline = z.infer<typeof acaoOnlineSchema>;
const decisaoOnlineBase = { client_mutation_id: uuidV7Schema, device_id: z.string().trim().min(1).max(200), transacao_id: uuidV7Schema };
export const decisaoOnlineSchema = z.discriminatedUnion("acao", [
  z.strictObject({ ...decisaoOnlineBase, acao: z.literal("INCLUIR"), aceitar_descanso_reduzido: z.literal(true).optional() }),
  // Recebe a diferença no turno aberto e já coloca a equipe na ordem. O valor é o que a tela mostrou.
  z.strictObject({ ...decisaoOnlineBase, acao: z.literal("COMPLETAR"), sessao_caixa_id: uuidV7Schema, metodo: metodoBalcaoSchema, valor_previsto_centavos: centavosSchema, aceitar_descanso_reduzido: z.literal(true).optional() }),
  z.strictObject({ ...decisaoOnlineBase, acao: z.enum(["DEVOLVER", "RETIRAR", "MANTER"]), motivo: motivoCadastroSchema }),
]);
export type DecisaoOnline = z.infer<typeof decisaoOnlineSchema>;
const encaixePrevistoSchema = z.strictObject({ numero_volta: positiveCount, posicao: positiveCount, equipes_na_frente: count, descanso_reduzido: z.boolean() });
export const pendenciaOnlineSchema = z.strictObject({
  inscricao_id: uuidV7Schema, transacao_id: uuidV7Schema, codigo_formacao: z.string(), modalidade_id: uuidV7Schema, modalidade: z.string(), categoria: z.string().nullable(), integrantes: z.array(z.string()),
  situacao: z.enum(["PAGAMENTO_TARDIO", "PAGAMENTO_EM_PARTE", "ESTORNO"]), valor_inscricao_centavos: centavosSchema, valor_pago_centavos: centavosSchema, metodo: metodoOnlineSchema,
  /** Quanto do preço combinado ainda não entrou; zero quando a inscrição está inteira. */
  falta_centavos: centavosSchema, partes: z.strictObject({ pagas: count, total: positiveCount }),
  // Ações possíveis agora. Quando incluir ou retirar não é possível, o impedimento diz por quê.
  acoes: z.array(acaoOnlineSchema).min(1), impedimento: z.string().nullable(), encaixe: encaixePrevistoSchema.nullable(),
  // Códigos pagos da mesma equipe na mesma modalidade: pode ser pagamento em dobro.
  outras_inscricoes: z.array(z.string()),
});
export type PendenciaOnline = z.infer<typeof pendenciaOnlineSchema>;
/** O que a tela mostra antes do pagamento. Nada é gravado, e a posição pode mudar até a confirmação. */
export const previaBalcaoSchema = z.strictObject({
  tipo: z.enum(["INSCRICAO", "PRE_FILA", "RECOMPRA"]), modalidade: z.string(), categoria: z.string().nullable(), valor_centavos: centavosSchema,
  encaixe: encaixePrevistoSchema.nullable(),
  integrantes: z.array(z.strictObject({ cpf: cpfSchema, nome: z.string(), situacao: z.enum(["NOVO", "COMPLETADO", "IGUAL", "CONFERIR"]), conferir: z.array(campoCadastroSchema) })),
  /** Créditos por chuva que os integrantes podem usar agora, neste rodeio. */
  creditos: z.array(z.strictObject({ id: uuidV7Schema, titular: z.string(), valor_centavos: z.number().int().positive().safe() })),
});
export type PreviaBalcao = z.infer<typeof previaBalcaoSchema>;
/** Parte do nome, para a secretaria achar a pessoa na lista. Vai no corpo da requisição: o que se procura não pode acabar em histórico e registro de acesso. */
export const buscaCompetidorSchema = z.strictObject({ busca: z.string().trim().min(3, "Digite pelo menos três letras do nome.").max(120) });
/** O que a lista mostra: o bastante para separar homônimos, sem CPF completo nem nascimento de quem não está no balcão. */
export const achadoBalcaoSchema = z.strictObject({ nome: z.string().min(1).max(200), /** Do quarto ao nono número do CPF. */ cpf_parcial: z.string().regex(/^\d{6}$/), do_quadro_social: z.boolean() });
/** O cadastro inteiro sai para uma pessoa por vez: a que foi escolhida na lista ou a do CPF completo. */
export const consultaCadastroSchema = z.union([z.strictObject({ cpf: cpfSchema }), achadoBalcaoSchema.omit({ do_quadro_social: true })]);
export const competidorBalcaoSchema = z.strictObject({
  cpf: cpfSchema, nome: z.string(), data_nascimento: dateCivilSchema.nullable(), genero: generoSchema.nullable(), entidade_padrao_id: uuidV7Schema.nullable(), responsavel_registrado: z.boolean(),
  /** Nunca laçou em rodeio daqui: os dados vieram do quadro social do CTG e ainda não são cadastro deste sistema. */
  do_quadro_social: z.boolean(),
});
/** O que a tela da secretaria precisa ao abrir: quem está no balcão, o turno de caixa que ficou aberto e se há impressora ligada ao Hub. */
export const balcaoSchema = z.strictObject({
  rodeio: z.strictObject({ nome: z.string(), slug: z.string(), status: z.string(), data_inicio: dateCivilSchema }), operador: z.string(),
  turno: z.strictObject({ sessao_id: uuidV7Schema, aberto_em: utcTimestampSchema, saldo_inicial_centavos: centavosSchema }).nullable(), impressora: z.boolean(),
  entidades: z.array(entidadeOpcaoSchema),
});
export type Balcao = z.infer<typeof balcaoSchema>;
/** Turno de caixa e a conferência da gaveta. Só o dinheiro em espécie entra no esperado. */
export const turnoCaixaSchema = z.strictObject({
  sessao_id: uuidV7Schema, operador_id: uuidV7Schema, aberto_em: utcTimestampSchema, fechado_em: utcTimestampSchema.nullable(), saldo_inicial_centavos: centavosSchema,
  totais_centavos: z.strictObject({ DINHEIRO: z.number().int().safe(), PIX: z.number().int().safe(), CARTAO_CREDITO: z.number().int().safe(), CARTAO_DEBITO: z.number().int().safe(), CREDITO: z.number().int().safe() }),
  esperado_centavos: z.number().int().safe(), declarado_centavos: centavosSchema.nullable(), diferenca_centavos: z.number().int().safe().nullable(),
});
export type TurnoCaixa = z.infer<typeof turnoCaixaSchema>;
/** Sem busca, as últimas inscrições recebidas pelo próprio operador. Com busca: código da inscrição, CPF completo ou parte do nome. */
export const buscaInscricaoSchema = z.strictObject({ busca: z.string().trim().min(1).max(120).optional() });
export const inscricaoEncontradaSchema = z.strictObject({
  inscricao_id: uuidV7Schema, codigo_formacao: z.string(), modalidade: z.string(), categoria: z.string().nullable(), integrantes: z.array(z.string()), status_pagamento: statusPagamentoSchema, valor_pago_centavos: centavosSchema,
  criada_em: utcTimestampSchema, is_recompra: z.boolean(), eliminada: z.boolean(), fila: z.strictObject({ numero_volta: positiveCount, posicao: positiveCount, status: z.string() }).nullable(),
});
export type InscricaoEncontrada = z.infer<typeof inscricaoEncontradaSchema>;
export const julgamentoSchema = mutationSchema.extend({ volta_id: uuidV7Schema, inscricao_id: uuidV7Schema, competidor_id: uuidV7Schema, numero_tentativa: positiveCount, resultado_binario: resultadoBinarioSchema, device_id: z.string().min(1).max(200), occurred_at: utcTimestampSchema, observacao: z.string().max(1000).optional() }).strict();
const membroFilaSchema = z.strictObject({ competidor_id: uuidV7Schema, nome: nomeSchema, ordem: positiveCount });
const itemFilaSchema = z.strictObject({ inscricao_id: uuidV7Schema, codigo: nomeSchema, posicao: positiveCount, status: z.enum(["AGUARDANDO", "NA_BRETE", "CONCLUIDO", "PULADO"]),
  membros: z.array(membroFilaSchema).min(1).max(10),
  armadas: z.array(z.strictObject({ competidor_id: uuidV7Schema, numero_tentativa: positiveCount, resultado_binario: resultadoBinarioSchema })),
  ponteiro: z.strictObject({ competidor_id: uuidV7Schema, ordem_membro: positiveCount, numero_tentativa: positiveCount }).nullable(), conflitos_pendentes: count });
// Último evento conhecido do rodeio. O par identifica o histórico: um Hub restaurado de cópia antiga reutiliza números de sequência, nunca identificadores.
export const ancoraHistoricoSchema = z.strictObject({ seq: positiveCount, client_mutation_id: uuidV7Schema });
export type AncoraHistorico = z.infer<typeof ancoraHistoricoSchema>;
export const ancoraConferidaSchema = ancoraHistoricoSchema.extend({ reconhecida: z.boolean() });
export function escreverAncora(ancora: AncoraHistorico): string { return `${ancora.seq}.${ancora.client_mutation_id}`; }
/** Forma textual usada na consulta HTTP; o conteúdo é conferido pelo mesmo contrato. */
export const ancoraConsultaSchema = z.string().regex(/^[1-9]\d{0,15}\.[0-9a-f-]{36}$/).transform((texto) => { const [seq, id] = texto.split("."); return { seq: Number(seq), client_mutation_id: id }; }).pipe(ancoraHistoricoSchema);
export const estadoJuradoSchema = z.strictObject({
  tenant_id: uuidV7Schema, rodeio_id: uuidV7Schema, usuario_id: uuidV7Schema, cancha_id: uuidV7Schema, cursor_seq: count, gerado_em: utcTimestampSchema,
  ancora: ancoraHistoricoSchema.nullable(), ancora_conferida: ancoraConferidaSchema.nullable(),
  volta: z.strictObject({ id: uuidV7Schema, numero: positiveCount, fase: z.enum(["CLASSIFICATORIA", "FORCA_FINAL", "MATA_MATA", "DESEMPATE"]), forca: z.string().nullable(), modalidade_id: uuidV7Schema, modalidade_nome: nomeSchema, tipo_motor: z.enum(["TIRO_DE_LACO", "VACA_PARADA"]), regras: tiroDeLacoConfigSchema }).nullable(),
  fila: z.array(itemFilaSchema),
});
// Acompanha a confirmação de uma armada quando o terminal pede: o tablet sai da rede já com o retrato que inclui o que acabou de enviar.
export const confirmacaoJuradoSchema = z.strictObject({ evento: ancoraHistoricoSchema.nullable(), ancora_conferida: ancoraConferidaSchema.nullable(), retrato: estadoJuradoSchema.nullable() });
export type ConfirmacaoJurado = z.infer<typeof confirmacaoJuradoSchema>;
// Recusa específica: o Hub não reconhece o último evento que o aparelho já tinha visto, sinal de cópia antiga restaurada.
export const recusaHistoricoSchema = z.object({ erro: z.string(), codigo: z.literal("HISTORICO_DIVERGENTE") });
const entidadeFilaSchema = z.strictObject({ nome: nomeSchema, cidade_uf: nomeSchema, regiao: z.string().nullable() });
// Retrato do cockpit: acrescenta somente dados de anúncio público, sem documentos nem contatos.
export const estadoNarradorSchema = estadoJuradoSchema.extend({
  cancha_nome: nomeSchema, descanso_minimo: count.nullable(), insight: z.string().nullable(),
  fila: z.array(itemFilaSchema.extend({
    nome_equipe: z.string().nullable(), entidade: entidadeFilaSchema.nullable(),
    membros: z.array(membroFilaSchema.extend({ cavalo: z.string().nullable(), entidade: entidadeFilaSchema.nullable() })).min(1).max(10),
    descanso: z.strictObject({ equipes_de_intervalo: count.nullable(), insuficiente: z.boolean() }).nullable(),
    pulo: z.strictObject({ motivo: z.string(), pulado_em: utcTimestampSchema }).nullable(),
  })),
  ultimo_lancamento: z.strictObject({ julgamento_id: uuidV7Schema, inscricao_id: uuidV7Schema, codigo: nomeSchema, competidor_nome: nomeSchema, numero_tentativa: positiveCount,
    resultado_binario: resultadoBinarioSchema, registrado_em: utcTimestampSchema, situacao: z.enum(["ATIVO", "DESFEITO", "SUBSTITUIDO", "CONFLITO"]), positivas_equipe: count }).nullable(),
});
export type EstadoNarrador = z.infer<typeof estadoNarradorSchema>;
// Aviso para a sala da cancha: somente nomes de exibição, nunca o resultado de uma armada.
export const breteAtualizadaSchema = z.strictObject({ cancha_id: uuidV7Schema, volta_id: uuidV7Schema, atualizada_em: utcTimestampSchema,
  inscricao: z.strictObject({ id: uuidV7Schema, codigo: nomeSchema, membro_atual: positiveCount, membros: z.array(z.strictObject({ ordem: positiveCount, nome: nomeSchema })).min(1).max(10) }).nullable() });
export type BreteAtualizada = z.infer<typeof breteAtualizadaSchema>;
export const homologacaoPinSchema = mutationSchema.extend({ pin: pinSchema }).strict();
export const revisaoJulgamentoSchema = homologacaoPinSchema.extend({ motivo: z.string().trim().min(10).max(1000), resultado_binario: resultadoBinarioSchema }).strict();
export const cancelamentoLocalSchema = z.strictObject({ client_mutation_id: uuidV7Schema, ocorrido_no_dispositivo_em: utcTimestampSchema });
/** Armada guardada no aparelho que o Hub não aceitou; o jurado de origem acompanha a decisão da comissão. */
export const armadaRecusadaSchema = z.strictObject({ juiz_id: uuidV7Schema, julgamento: julgamentoSchema, cancelamento: cancelamentoLocalSchema.nullable() });
export const desconsiderarArmadasSchema = homologacaoPinSchema.extend({ motivo: z.string().trim().min(10).max(1000), device_id: z.string().trim().min(1).max(200), armadas: z.array(armadaRecusadaSchema).min(1).max(50) }).strict();
/** Equipe pulada que não voltou: só a comissão, com PIN e motivo, transforma a ausência em W.O. */
export const declararWoSchema = homologacaoPinSchema.extend({ motivo: z.string().trim().min(10).max(1000), device_id: z.string().trim().min(1).max(200), volta_id: uuidV7Schema, inscricao_id: uuidV7Schema }).strict();
export const woDeclaradoSchema = z.strictObject({ volta_id: uuidV7Schema, inscricao_id: uuidV7Schema, declarado_em: utcTimestampSchema, armadas: positiveCount });
export type WoDeclarado = z.infer<typeof woDeclaradoSchema>;
/** Escolhas que a SPEC não define e que só a comissão pode fazer, assinando a homologação. */
export const decisaoComissaoSchema = z.enum(["DECLARAR_CAMPEA", "SEGUIR_DISPUTA", "MANTER_TODAS"]);
export type DecisaoComissao = z.infer<typeof decisaoComissaoSchema>;
/** O que a volta deixou na disputa, quando isso não sai da apuração comum. `decisoes` lista o que a comissão pode escolher; vazia, a homologação segue sem escolha. */
export const desfechoSugeridoSchema = z.strictObject({ situacao: z.enum(["SEGUE", "EQUIPE_UNICA", "NINGUEM_PASSOU"]), inscricoes: z.array(uuidV7Schema), decisoes: z.array(decisaoComissaoSchema) });
export type DesfechoSugerido = z.infer<typeof desfechoSugeridoSchema>;
/** Conferência antes de homologar. Tudo aqui é sugestão: `versao` volta na assinatura e prova que quem assinou viu estes números. */
export const previaHomologacaoSchema = z.strictObject({
  volta_id: uuidV7Schema, status: z.enum(["PENDENTE", "EM_ANDAMENTO", "PAUSADA", "ENCERRADA", "HOMOLOGADA"]), modo_avaliacao: modoAvaliacaoSchema,
  resultados: z.array(z.strictObject({
    inscricao_id: uuidV7Schema, codigo_formacao: nomeSchema, posicao: positiveCount, status: z.enum(["AGUARDANDO", "NA_BRETE", "CONCLUIDO", "PULADO"]),
    positivas: count, concluida: z.boolean(), classificacao_sugerida: z.enum(["AGUARDANDO", "CLASSIFICA", "NAO_CLASSIFICA", "PONTUA"]),
    forca_sugerida: z.string().nullable(), situacao_forca_sugerida: z.enum(["CLASSIFICADA_EM_FORCA", "SEM_FORCA"]).nullable(), conflitos_pendentes: count, historico_pendente: z.boolean(),
  })),
  pronta_para_conferencia: z.boolean(),
  apuracao_final_sugerida: z.strictObject({ status: z.enum(["CAMPEAO_DEFINIDO", "MATA_MATA_CONTINUA", "REPETIR_RODADA_TODOS_ERRARAM"]), finalistas: z.array(uuidV7Schema) }).nullable(),
  resultado_homologado: z.strictObject({ campeao_inscricao_id: uuidV7Schema, forca: z.string().nullable(), homologado_em: utcTimestampSchema }).nullable(),
  versao: z.string().regex(/^[0-9a-f]{64}$/), desfecho_sugerido: desfechoSugeridoSchema.nullable(),
  /** Quem são as equipes citadas acima, também quando a final ainda não foi sorteada. Fica fora de `versao`. */
  equipes: z.array(z.strictObject({ inscricao_id: uuidV7Schema, codigo_formacao: nomeSchema, integrantes: z.array(nomeSchema).min(1) })),
});
export type PreviaHomologacao = z.infer<typeof previaHomologacaoSchema>;
const poteSchema = z.number().int().positive().safe();
/** Encerramento de uma final por acordo. O valor do pote é sempre informado por quem assina; o sistema não o deduz do cadastro. */
export const acordoRachaSchema = homologacaoPinSchema.extend({
  motivo: motivoCadastroSchema, device_id: z.string().trim().min(1).max(200), versao_previa: z.string().regex(/^[0-9a-f]{64}$/), valor_pote_centavos: poteSchema,
}).strict();
const parcelaRachaSchema = z.strictObject({ inscricao_id: uuidV7Schema, valor_centavos: poteSchema });
export const resultadoRachaSchema = z.strictObject({
  volta_id: uuidV7Schema, forca: nomeSchema.nullable(), valor_pote_centavos: poteSchema, homologada_em: utcTimestampSchema,
  premiacoes: z.array(parcelaRachaSchema.extend({ id: uuidV7Schema, recibo_codigo: z.string().min(1) })).min(2),
});
export const previaRachaSchema = z.strictObject({
  volta_id: uuidV7Schema, modalidade_nome: nomeSchema, forca: nomeSchema.nullable(), fase: z.enum(["FORCA_FINAL", "MATA_MATA"]), numero_volta: positiveCount,
  aviso: z.string().min(1), versao: z.string().regex(/^[0-9a-f]{64}$/),
  finalistas: z.array(z.strictObject({ inscricao_id: uuidV7Schema, codigo_formacao: z.string().min(1), integrantes: z.array(nomeSchema).min(1) })).min(2),
  /** Soma dos valores fixos cadastrados para as colocações em disputa. É só um lembrete: quem assina informa o pote. */
  referencia_cadastro_centavos: poteSchema.nullable(),
  divisao: z.array(parcelaRachaSchema).min(2).nullable(),
});
export type PreviaRacha = z.infer<typeof previaRachaSchema>;
/** SPEC 9.6: acompanha toda prévia de homologação ou de acordo. */
export const AVISO_HOMOLOGACAO = "Os cálculos abaixo são sugestão técnica. A homologação esportiva é soberana da Comissão Julgadora.";
const colocacaoSchema = z.number().int().min(1).max(100);
const colocacaoPremiadaSchema = z.strictObject({ inscricao_id: uuidV7Schema, colocacao: colocacaoSchema, valor_centavos: centavosSchema });
/** Prêmios por colocação. A comissão digita colocação e valor de cada equipe; valor zero serve para quem recebe só troféu. */
export const homologarPremiacaoSchema = homologacaoPinSchema.extend({
  motivo: motivoCadastroSchema, device_id: z.string().trim().min(1).max(200),
  colocacoes: z.array(colocacaoPremiadaSchema).min(1).max(100).refine((itens) => new Set(itens.map(({ inscricao_id }) => inscricao_id)).size === itens.length, "Informe cada equipe uma única vez."),
}).strict();
export const resultadoPremiacaoSchema = z.strictObject({
  volta_id: uuidV7Schema, forca: nomeSchema.nullable(), homologada_em: utcTimestampSchema,
  premiacoes: z.array(colocacaoPremiadaSchema.extend({ id: uuidV7Schema, recibo_codigo: z.string().min(1) })).min(1),
});
export const previaPremiacaoSchema = z.strictObject({
  volta_id: uuidV7Schema, modalidade_nome: nomeSchema, forca: nomeSchema.nullable(), aviso: z.string().min(1), homologada_em: utcTimestampSchema,
  /** Nulo quando a disputa terminou em acordo de racha: o primeiro lugar já foi dividido. */
  campeao_inscricao_id: uuidV7Schema.nullable(),
  equipes: z.array(z.strictObject({ inscricao_id: uuidV7Schema, codigo_formacao: z.string().min(1), integrantes: z.array(nomeSchema).min(1), premiacao: z.strictObject({ colocacao: colocacaoSchema, valor_centavos: centavosSchema, acordo_racha: z.boolean() }).nullable() })).min(1),
  /** Lembrete do cadastro da modalidade. Com mais de uma força, o cadastro não diz como dividir o pote entre elas. */
  referencia: z.strictObject({ tipo: z.enum(["VALOR_FIXO", "PERCENTUAL_ARRECADADO"]), quantidade_forcas: z.number().int().nonnegative(), arrecadado_liquido_centavos: centavosSchema.nullable(), pote_centavos: centavosSchema.nullable(), colocacoes: z.array(z.strictObject({ colocacao: colocacaoSchema, valor_centavos: centavosSchema })) }).nullable(),
});
export type PreviaPremiacao = z.infer<typeof previaPremiacaoSchema>;
export const metodoPremioSchema = z.enum(["DINHEIRO", "PIX"]);
export const pagarPremioSchema = z.strictObject({ client_mutation_id: uuidV7Schema, device_id: z.string().trim().min(1).max(200), sessao_caixa_id: uuidV7Schema, metodo: metodoPremioSchema });
export const resultadoPagamentoPremioSchema = z.strictObject({ premiacao_id: uuidV7Schema, transacao_id: uuidV7Schema, recibo_codigo: z.string().min(1), valor_centavos: z.number().int().positive().safe(), pago_em: utcTimestampSchema });
export const premiacaoListadaSchema = z.strictObject({
  id: uuidV7Schema, recibo_codigo: z.string().min(1), modalidade_id: uuidV7Schema, modalidade_nome: nomeSchema, forca: nomeSchema.nullable(), colocacao: colocacaoSchema, acordo_racha: z.boolean(), valor_centavos: centavosSchema,
  inscricao_id: uuidV7Schema, codigo_formacao: z.string().min(1), integrantes: z.array(nomeSchema).min(1), homologada_por: nomeSchema, homologada_em: utcTimestampSchema, pago_em: utcTimestampSchema.nullable(),
});
export type PremiacaoListada = z.infer<typeof premiacaoListadaSchema>;
/** Acompanha a prévia da conversão por chuva: quem assina precisa ler isto antes do PIN. */
export const AVISO_CREDITOS = "O rodeio será cancelado e não poderá ser reaberto. Cada integrante recebe um crédito com a parte igual dele no valor da inscrição, sem as taxas do pagamento online. A conversão não pode ser desfeita.";
/** Cada modalidade com inscrição paga precisa de uma resposta explícita: converter ou deixar como está. */
export const converterCreditosSchema = homologacaoPinSchema.extend({
  motivo: motivoCadastroSchema, device_id: z.string().trim().min(1).max(200), versao_previa: z.string().regex(/^[0-9a-f]{64}$/),
  modalidades: z.array(z.strictObject({ modalidade_id: uuidV7Schema, converter: z.boolean() })).min(1).max(200)
    .refine((itens) => new Set(itens.map(({ modalidade_id }) => modalidade_id)).size === itens.length, "Informe cada modalidade uma única vez."),
}).strict();
export const previaCreditosSchema = z.strictObject({
  rodeio_id: uuidV7Schema, versao: z.string().regex(/^[0-9a-f]{64}$/), aviso: z.string().min(1), alertas: z.array(z.string().min(1)),
  /** Só as modalidades com inscrição paga. Com campeão ou prêmio assinado, a modalidade não converte e o impedimento diz por quê. */
  modalidades: z.array(z.strictObject({
    modalidade_id: uuidV7Schema, nome: nomeSchema, situacao: z.enum(["NAO_INICIADA", "EM_DISPUTA", "CONCLUIDA"]), impedimento: z.string().min(1).nullable(),
    inscricoes: count, creditos: count, valor_centavos: centavosSchema,
  })),
});
export type PreviaCreditos = z.infer<typeof previaCreditosSchema>;
export const resultadoCreditosSchema = z.strictObject({
  rodeio_id: uuidV7Schema, status: z.literal("CANCELADO_CHUVA"), inscricoes: positiveCount, creditos: positiveCount, valor_centavos: z.number().int().positive().safe(), convertido_em: utcTimestampSchema,
});
/** O que cada competidor tem a receber da entidade por causa deste rodeio. Lista interna: traz nome completo. */
export const creditoListadoSchema = z.strictObject({
  id: uuidV7Schema, competidor: nomeSchema, codigo_formacao: z.string().min(1).nullable(), valor_centavos: z.number().int().positive().safe(),
  situacao: z.enum(["DISPONIVEL", "RESERVADO", "UTILIZADO"]), saldo_de_outro_credito: z.boolean(), criado_em: utcTimestampSchema,
});
export type CreditoListado = z.infer<typeof creditoListadoSchema>;
/** Fim do rodeio. Impedimento precisa ser resolvido antes; alerta só precisa ter sido lido, e por isso a versão volta na confirmação. */
export const previaEncerramentoSchema = z.strictObject({ rodeio_id: uuidV7Schema, versao: z.string().regex(/^[0-9a-f]{64}$/), impedimentos: z.array(z.string().min(1)), alertas: z.array(z.string().min(1)) });
export type PreviaEncerramento = z.infer<typeof previaEncerramentoSchema>;
export const encerrarOperacaoSchema = mutationSchema.extend({ device_id: z.string().trim().min(1).max(200), motivo: motivoCadastroSchema, versao_previa: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
export const resultadoEncerramentoSchema = z.strictObject({ rodeio_id: uuidV7Schema, status: z.literal("ENCERRADO"), encerrado_em: utcTimestampSchema });
export const tipoTransacaoSchema = z.enum(["INSCRICAO", "RECOMPRA", "PREMIO_PAGO", "PATROCINIO", "ESTORNO", "CREDITO_CHUVA"]);
export const origemTransacaoSchema = z.enum(["ONLINE", "SECRETARIA"]);
/** Lançamento com o que o fechamento precisa saber da inscrição. */
export const lancamentoFinanceiroSchema = z.object({
  tipo: tipoTransacaoSchema, origem: origemTransacaoSchema, metodo: metodoPagamentoSchema, status: statusPagamentoSchema,
  valor_bruto_centavos: centavosSchema, taxa_plataforma_centavos: centavosSchema, taxa_gateway_centavos: centavosSchema, valor_liquido_ctg_centavos: centavosSchema,
  /** Já devolvido de um pagamento que continua pago, e quanto disso saiu da entidade. */
  estornado_centavos: centavosSchema, estornado_entidade_centavos: centavosSchema,
  /** Cartão pela internet: quando o provedor liberou o dinheiro. Nulo quer dizer pago, mas ainda por cair. */
  disponivel_em: utcTimestampSchema.nullable(),
  modalidade_id: uuidV7Schema.nullable(), status_inscricao: statusPagamentoSchema.nullable(),
});
export type LancamentoFinanceiro = z.infer<typeof lancamentoFinanceiroSchema>;
/** Saldo pode ficar negativo; os demais valores do fechamento, não. */
const saldoSchema = z.number().int().safe();
const parcelaOnlineSchema = z.strictObject({ quantidade: count, bruto_centavos: centavosSchema, taxa_gateway_centavos: centavosSchema, taxa_plataforma_centavos: centavosSchema, liquido_centavos: centavosSchema });
/**
 * Prestação de contas do rodeio. PARCIAL: ainda pode mudar, porque o rodeio não acabou ou porque o Hub não conhece o que chega à nuvem depois do encerramento.
 * CONFERIR: o rodeio acabou, mas há assunto para resolver em `avisos`. FECHADO: acabou e nada ficou pendente.
 */
export const fechamentoFinanceiroSchema = z.strictObject({
  rodeio: z.strictObject({ id: uuidV7Schema, nome: nomeSchema, entidade: nomeSchema, cnpj: z.string().nullable(), data_inicio: dateCivilSchema, data_fim: dateCivilSchema, status: statusRodeioSchema }),
  gerado_em: utcTimestampSchema, fonte: z.enum(["HUB", "NUVEM"]), situacao: z.enum(["PARCIAL", "CONFERIR", "FECHADO"]),
  /** Só na nuvem: último registro recebido do Hub deste rodeio. Nulo quando nenhum Hub enviou nada. */
  dados_do_hub_ate: utcTimestampSchema.nullable(),
  online: z.strictObject({ recebido: parcelaOnlineSchema, estornado: parcelaOnlineSchema, liquido_centavos: saldoSchema }),
  /** Dinheiro que entrou na secretaria. Pagamento com crédito não entra aqui: ele já foi recebido em outro rodeio. */
  balcao: z.strictObject({ quantidade: count, metodos_centavos: z.strictObject({ DINHEIRO: saldoSchema, PIX: saldoSchema, CARTAO_CREDITO: saldoSchema, CARTAO_DEBITO: saldoSchema }), total_centavos: saldoSchema }),
  patrocinio_centavos: centavosSchema,
  creditos: z.strictObject({ usados_centavos: centavosSchema, gerados_centavos: centavosSchema }),
  piso: z.strictObject({ modelo_cobranca: modeloCobrancaSchema, aplicavel: z.boolean(), minimo_centavos: centavosSchema, split_online_centavos: centavosSchema, complementar_centavos: centavosSchema }),
  premios: z.strictObject({ homologados_centavos: centavosSchema, pagos_centavos: centavosSchema, a_pagar_centavos: centavosSchema }),
  /** Realizado: o que entrou menos o que já saiu. Previsto: o realizado menos os compromissos que ainda faltam cumprir. */
  saldo: z.strictObject({ realizado_centavos: saldoSchema, premios_a_pagar_centavos: centavosSchema, piso_complementar_centavos: centavosSchema, a_devolver_centavos: centavosSchema, previsto_centavos: saldoSchema,
    /** Parte do realizado que o cartão ainda vai depositar. É só informação: não muda o realizado nem o previsto. */
    a_cair_centavos: centavosSchema }),
  modalidades: z.array(z.strictObject({ modalidade_id: uuidV7Schema, nome: nomeSchema, inscricoes: count, recompras: count, online_centavos: saldoSchema, balcao_centavos: saldoSchema, creditos_usados_centavos: centavosSchema, premios_centavos: centavosSchema })),
  turnos: z.array(z.strictObject({ sessao_id: uuidV7Schema, operador: nomeSchema, aberto_em: utcTimestampSchema, fechado_em: utcTimestampSchema.nullable(), saldo_inicial_centavos: centavosSchema, esperado_centavos: saldoSchema, declarado_centavos: centavosSchema.nullable(), diferenca_centavos: saldoSchema.nullable() })),
  avisos: z.array(z.strictObject({
    codigo: z.enum(["PAGAMENTO_SEM_DECISAO", "PAGAMENTO_A_DEVOLVER", "PAGAMENTO_A_MAIS", "ESTORNO_SEM_DECISAO", "ESTORNO_EQUIPE_COMPETIU", "PROVEDOR_CONFERIR", "PREMIO_A_PAGAR", "TURNO_ABERTO", "DIFERENCA_CAIXA"]),
    /** Falso quando é só informação e não há o que resolver. */
    exige_acao: z.boolean(), mensagem: z.string().min(1), valor_centavos: saldoSchema.nullable(), inscricoes: z.array(z.string().min(1)),
    /** Só no aviso do provedor: é o que a tesouraria informa para dar baixa depois de conferir. */
    aviso_provedor_id: uuidV7Schema.nullable(),
  })),
  erp: z.strictObject({ configurado: z.boolean(), enviado_em: utcTimestampSchema.nullable() }),
});
export type FechamentoFinanceiro = z.infer<typeof fechamentoFinanceiroSchema>;
export const enviarErpSchema = mutationSchema;
export const conferirAvisoSchema = mutationSchema.extend({ motivo: motivoCadastroSchema }).strict();
export const resultadoConferenciaSchema = z.strictObject({ aviso_provedor_id: uuidV7Schema, conferido_em: utcTimestampSchema });
export const resultadoErpSchema = z.strictObject({ rodeio_id: uuidV7Schema, situacao: z.enum(["CONFERIR", "FECHADO"]), enviado_em: utcTimestampSchema });
/** Como o Hub enxerga uma armada enviada por um aparelho; permite retomar decisões cuja resposta se perdeu. */
export const situacaoArmadaSchema = z.strictObject({ client_mutation_id: uuidV7Schema, situacao: z.enum(["REGISTRADA", "CONFLITO_PENDENTE", "DESCONSIDERADA", "DESCONHECIDA"]), resultado_ativo: resultadoBinarioSchema.nullable() });
export type SituacaoArmada = z.infer<typeof situacaoArmadaSchema>;
export const situacaoArmadasSchema = z.strictObject({ armadas: z.array(situacaoArmadaSchema).max(40) });
export const publicCompetidorDTOSchema = z.object({ id: uuidV7Schema, nomeExibicao: nomeSchema, entidadeNome: nomeSchema.nullable(), cidadeUf: z.string().nullable() }).strict();
export type PublicCompetidorDTO = z.infer<typeof publicCompetidorDTOSchema>;
export function formatPublicDisplayName(nome: string, apelidoCancha: string | null, isMenor: boolean, mascararNomePublico: boolean): string {
  const base = (apelidoCancha?.trim() || nome).trim();
  if (!mascararNomePublico) return base;
  const [first = "", ...parts] = base.split(/\s+/);
  return [first, ...parts.map((part) => `${part.charAt(0).toUpperCase()}.`)].join(" ");
}
export function sanitizePublicCompetidor(input: { id: string; nome: string; apelido_cancha: string | null; isMenor: boolean; mascarar_nome_publico: 0 | 1; entidadeNome: string | null; cidadeUf: string | null }): PublicCompetidorDTO {
  return publicCompetidorDTOSchema.parse({ id: input.id, nomeExibicao: formatPublicDisplayName(input.nome, input.apelido_cancha, input.isMenor, input.mascarar_nome_publico === 1), entidadeNome: input.entidadeNome, cidadeUf: input.cidadeUf });
}

export function calculateAgeOnDate(nascimento: string, dataCivil: string): number {
  const birth = dateCivilSchema.parse(nascimento);
  const date = dateCivilSchema.parse(dataCivil);
  if (birth > date) throw new RangeError("Nascimento posterior ao rodeio.");
  const years = Number(date.slice(0, 4)) - Number(birth.slice(0, 4));
  return years - (date.slice(5) < birth.slice(5) ? 1 : 0);
}

export function validarLgpdMenor(input: {
  dataNascimento: string | null;
  dataInicioRodeio: string;
  consentimento?: unknown;
  categoriaExigeNascimento: boolean;
  categoriaExigeResponsavel: boolean;
  permiteTurboSimplificado: boolean;
}) {
  const dataRodeio = dateCivilSchema.safeParse(input.dataInicioRodeio);
  if (!dataRodeio.success) {
    return { valido: false, campo: "data_inicio", motivo: "Data de início do rodeio inválida." } as const;
  }

  if (input.dataNascimento === null) {
    if (input.permiteTurboSimplificado && !input.categoriaExigeNascimento && !input.categoriaExigeResponsavel) {
      return { valido: true, idade: null } as const;
    }
    return { valido: false, campo: "data_nascimento", motivo: "Informe a data de nascimento." } as const;
  }

  const nascimento = dateCivilSchema.safeParse(input.dataNascimento);
  if (!nascimento.success) {
    return { valido: false, campo: "data_nascimento", motivo: "Data de nascimento inválida para o rodeio." } as const;
  }
  if (nascimento.data > dataRodeio.data) {
    return { valido: false, campo: "data_nascimento", motivo: "Nascimento posterior ao rodeio." } as const;
  }
  const idade = calculateAgeOnDate(nascimento.data, dataRodeio.data);
  if ((idade < 18 || input.categoriaExigeResponsavel) && !consentimentoLgpdSchema.safeParse(input.consentimento).success) {
    return { valido: false, campo: "consentimento", motivo: "Informe CPF válido e aceite datado do responsável legal." } as const;
  }
  return { valido: true, idade } as const;
}

// Context is server-owned; never accept the event date or age requirement from an untrusted request.
export function membrosParaRodeioSchema(context: { dataInicio: string; exigeIdade: boolean; exigeResponsavel: boolean; tamanhoEquipe: number; permiteTurboSimplificado: boolean }) {
  const date = dateCivilSchema.parse(context.dataInicio);
  const size = z.number().int().min(1).max(10).parse(context.tamanhoEquipe);
  return z.array(membroInscricaoSchema).length(size).superRefine((members, ctx) => {
    const cpfs = new Set<string>();
    for (const [i, member] of members.entries()) {
      const add = (path: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, path], message });
      if (cpfs.has(member.cpf)) add("cpf", "Competidor duplicado na equipe.");
      cpfs.add(member.cpf);
      const lgpd = validarLgpdMenor({
        dataNascimento: member.data_nascimento ?? null,
        dataInicioRodeio: date,
        consentimento: member.consentimento,
        categoriaExigeNascimento: context.exigeIdade,
        categoriaExigeResponsavel: context.exigeResponsavel,
        permiteTurboSimplificado: context.permiteTurboSimplificado,
      });
      if (!lgpd.valido) add(lgpd.campo, lgpd.motivo);
      else if (lgpd.idade !== null && lgpd.idade < 18 && member.consentimento?.responsavel_legal_cpf === member.cpf) add("consentimento", "O responsável legal precisa ser outra pessoa.");
    }
  });
}

/**
 * Evento `sistema:sync_status`, enviado só pelo Hub. ONLINE: o último ciclo terminou com a nuvem confirmando. OFFLINE: sem contato confirmado, o Hub tenta de novo sozinho.
 * RECUSADO: a nuvem respondeu e não aceitou; repetir não resolve e alguém precisa olhar. LOCAL: Hub sem nuvem configurada.
 * SUBSTITUIDO: a direção trocou este computador por outro; ele não aceita mais nada e deve ser desligado.
 */
export const syncStatusSchema = z.strictObject({ modo: z.enum(["ONLINE", "OFFLINE", "RECUSADO", "LOCAL", "SUBSTITUIDO"]), pendingEventsCount: z.number().int().nonnegative(), lastSyncAt: utcTimestampSchema.nullable() });
export type SyncStatus = z.infer<typeof syncStatusSchema>;

/** Papéis que o Hub manda à impressora. O registro é a inscrição, a premiação ou o turno de caixa. */
export const documentoImpressoSchema = z.strictObject({ tipo: z.enum(["INSCRICAO", "PREMIACAO", "TURNO_CAIXA"]), registro_id: uuidV7Schema });
export const imprimirSchema = documentoImpressoSchema.extend({ client_mutation_id: uuidV7Schema, device_id: z.string().trim().min(1).max(200) });
/** ENVIADO: a impressora aceitou os dados, o que não prova papel impresso. PREVIA: não há impressora ligada ao Hub, use o PDF. INCERTO: confira o papel antes de pedir outra via. */
export const impressaoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, ...documentoImpressoSchema.shape, estado: z.enum(["EM_ENVIO", "ENVIADO", "PREVIA", "INCERTO"]), criado_em: utcTimestampSchema, atualizado_em: utcTimestampSchema });

/** Fase da volta como o banco guarda. */
export const faseVoltaSchema = z.enum(["CLASSIFICATORIA", "FORCA_FINAL", "MATA_MATA", "DESEMPATE"]);
export const AVISO_PARCIAL = "Parcial. O resultado só vale depois da homologação da Comissão Julgadora.";
/*
 * Retratos públicos de telão, transmissão e portal. São objetos fechados: um campo novo do banco nunca aparece sozinho em tela pública.
 * Só entram armadas que já passaram do intervalo anti-gafe. Eliminação, força e campeão só entram depois da assinatura por PIN.
 */
const armadaMidiaSchema = z.strictObject({ numero: positiveCount, resultado: resultadoBinarioSchema, revisada: z.boolean() });
const equipeMidiaSchema = z.strictObject({
  inscricao_id: uuidV7Schema, codigo: nomeSchema, nome_equipe: z.string().nullable(), entidade: z.string().nullable(),
  integrantes: z.array(publicCompetidorDTOSchema).min(1).max(10),
});
export type EquipeMidia = z.infer<typeof equipeMidiaSchema>;
const voltaMidiaSchema = z.strictObject({
  id: uuidV7Schema, modalidade_id: uuidV7Schema, modalidade: nomeSchema, numero: positiveCount, voltas_classificatorias: positiveCount, fase: faseVoltaSchema, forca: z.string().nullable(),
  situacao: z.enum(["EM_ANDAMENTO", "AGUARDANDO_HOMOLOGACAO", "HOMOLOGADA"]),
  homologada_em: utcTimestampSchema.nullable(), acordo_racha: z.boolean(), total_equipes: count, equipes_concluidas: count,
});
const breteMidiaSchema = z.strictObject({
  equipe: equipeMidiaSchema, membro_atual: positiveCount.nullable(), positivas: count, armadas_feitas: count, armadas_total: positiveCount,
  integrantes: z.array(z.strictObject({ competidor_id: uuidV7Schema, limite: positiveCount, armadas: z.array(armadaMidiaSchema) })).min(1).max(10),
});
const ultimaMidiaSchema = armadaMidiaSchema.extend({ julgamento_id: uuidV7Schema, codigo: nomeSchema, competidor: publicCompetidorDTOSchema, positivas_equipe: count });
const linhaClassificacaoSchema = z.strictObject({
  equipe: equipeMidiaSchema, positivas: count, armadas_feitas: count, armadas_total: positiveCount, acumulado: count.nullable(),
  /** Todas as armadas da volta foram W.O.: a tela diz por que a equipe aparece zerada. */
  wo: z.boolean(),
  /** Nulo enquanto a volta não foi homologada. */
  resultado: z.enum(["SEGUE", "ELIMINADA", "CAMPEA"]).nullable(), forca: z.string().nullable(),
});
export type LinhaClassificacao = z.infer<typeof linhaClassificacaoSchema>;
/** `logo` nula: o endereço cadastrado não serve para tela pública, e a tela mostra o nome da empresa. Endereço que começa com `/api/` é servido por esta API. */
const patrocinadorMidiaSchema = z.strictObject({ id: uuidV7Schema, nome: nomeSchema, cota: cotaPatrocinioSchema, logo: z.string().min(1).nullable(), banner: z.string().min(1).nullable(), peso: positiveCount });
export type PatrocinadorMidia = z.infer<typeof patrocinadorMidiaSchema>;
const rodeioMidiaSchema = z.strictObject({ id: uuidV7Schema, nome: nomeSchema, entidade: nomeSchema, cidade_uf: nomeSchema, data_inicio: dateCivilSchema, status: statusRodeioSchema.exclude(["RASCUNHO"]) });
const canchaMidiaSchema = z.strictObject({ id: uuidV7Schema, nome: nomeSchema, codigo: nomeSchema });

/** `/overlay`: o mínimo para a faixa da transmissão. */
export const retratoOverlaySchema = z.strictObject({
  gerado_em: utcTimestampSchema, rodeio: rodeioMidiaSchema, cancha: canchaMidiaSchema, intervalo_rotacao_segundos: positiveCount,
  volta: voltaMidiaSchema.nullable(), brete: breteMidiaSchema.nullable(), ultimas: z.array(ultimaMidiaSchema).max(5), campeas: z.array(equipeMidiaSchema), patrocinadores: z.array(patrocinadorMidiaSchema),
});
export type RetratoOverlay = z.infer<typeof retratoOverlaySchema>;
/** `/telao`: acrescenta a fila e a classificação. `total_na_classificacao` diz quantas equipes existem quando a lista vem cortada. */
export const retratoTelaoSchema = retratoOverlaySchema.extend({ proximas: z.array(equipeMidiaSchema).max(5), classificacao: z.array(linhaClassificacaoSchema), total_na_classificacao: count });
export type RetratoTelao = z.infer<typeof retratoTelaoSchema>;

/** `em_conferencia`: há algo a corrigir na volta e nenhum número é publicado até a mesa conferir. */
const canchaPortalSchema = retratoTelaoSchema.pick({ cancha: true, volta: true, brete: true, proximas: true, classificacao: true, total_na_classificacao: true }).extend({ em_conferencia: z.boolean() });
const resultadoPortalSchema = z.strictObject({ modalidade_id: uuidV7Schema, modalidade: nomeSchema, forca: z.string().nullable(), colocacao: positiveCount, acordo_racha: z.boolean(), equipe: equipeMidiaSchema });
/** Placar do portal. `dados_ate` é o último envio do Hub que chegou à nuvem: sem internet no parque, a tela precisa dizer que está atrasada. */
export const placarPortalSchema = z.strictObject({
  gerado_em: utcTimestampSchema, dados_ate: utcTimestampSchema.nullable(), rodeio: rodeioMidiaSchema,
  canchas: z.array(canchaPortalSchema), resultados: z.array(resultadoPortalSchema), patrocinadores: z.array(patrocinadorMidiaSchema),
});
export type PlacarPortal = z.infer<typeof placarPortalSchema>;
/** Aviso do canal público `/midia`: só diz que há retrato novo. `revisado` acende o selo de correção. */
export const avisoMidiaSchema = z.strictObject({ cancha_id: uuidV7Schema, revisado: z.boolean() });
export type AvisoMidia = z.infer<typeof avisoMidiaSchema>;

/* Painel da patronagem: leitura interna, só para quem tem sessão. */
const equipeInternaSchema = z.strictObject({ inscricao_id: uuidV7Schema, codigo_formacao: nomeSchema, integrantes: z.array(nomeSchema).min(1) });
export const voltaPainelSchema = z.strictObject({
  id: uuidV7Schema, cancha_id: uuidV7Schema, numero_volta: positiveCount, fase: faseVoltaSchema, forca: z.string().nullable(), status: z.enum(["PENDENTE", "EM_ANDAMENTO", "PAUSADA", "ENCERRADA", "HOMOLOGADA"]),
  /** Sorteadas. Antes do sorteio, as que ainda estão na disputa. */
  equipes: count, concluidas: count, puladas: count,
  /** Armadas que chegaram com resultado diferente do registrado e esperam a comissão. */
  conflitos: count,
  /** Como a disputa terminou nesta volta. Nulo enquanto ela segue. */
  desfecho: z.enum(["CAMPEA", "RACHA"]).nullable(), campea: equipeInternaSchema.nullable(), premio_assinado: z.boolean(),
  homologada_por: nomeSchema.nullable(), homologada_em: utcTimestampSchema.nullable(),
});
export type VoltaPainel = z.infer<typeof voltaPainelSchema>;
export const provaPainelSchema = z.strictObject({
  modalidade_id: uuidV7Schema, nome: nomeSchema, cancha_padrao_id: uuidV7Schema.nullable(), permite_racha: z.boolean(), porteira_aberta: z.boolean(),
  inscricoes: count, pagamentos_a_decidir: count, voltas: z.array(voltaPainelSchema),
});
export type ProvaPainel = z.infer<typeof provaPainelSchema>;
export const painelRodeioSchema = z.strictObject({
  gerado_em: utcTimestampSchema, fonte: z.enum(["HUB", "NUVEM"]),
  rodeio: z.strictObject({ id: uuidV7Schema, nome: nomeSchema, slug: z.string().min(1), status: statusRodeioSchema, data_inicio: dateCivilSchema, data_fim: dateCivilSchema }),
  canchas: z.array(z.strictObject({ id: uuidV7Schema, nome: nomeSchema, codigo: nomeSchema, ativa: z.boolean(), volta_ativa_id: uuidV7Schema.nullable() })),
  provas: z.array(provaPainelSchema),
  /** Só no Hub: quanto falta enviar para a nuvem. */
  sincronizacao: syncStatusSchema.nullable(),
});
export type PainelRodeio = z.infer<typeof painelRodeioSchema>;

/** Armadas de uma volta para a comissão conferir e revisar. `conflitos` são decisões diferentes para a mesma armada que ainda esperam revisão. */
const armadaConferenciaSchema = z.strictObject({ julgamento_id: uuidV7Schema, resultado: resultadoBinarioSchema, juiz: nomeSchema.nullable(), registrada_em: utcTimestampSchema });
const decisaoFilaSchema = z.strictObject({ motivo: z.string(), em: utcTimestampSchema, responsavel: nomeSchema });
export const armadasVoltaSchema = z.strictObject({
  volta_id: uuidV7Schema, revisavel: z.boolean(),
  equipes: z.array(equipeInternaSchema.omit({ integrantes: true }).extend({
    posicao: positiveCount, status: z.enum(["AGUARDANDO", "NA_BRETE", "CONCLUIDO", "PULADO"]),
    /** Por que a equipe espera a comissão, e a decisão assinada quando ela saiu por W.O. */
    pulo: decisaoFilaSchema.nullable(), wo: decisaoFilaSchema.nullable(),
    integrantes: z.array(z.strictObject({ competidor_id: uuidV7Schema, nome: nomeSchema, armadas: z.array(armadaConferenciaSchema.extend({ numero: positiveCount, revisada: z.boolean(), conflitos: z.array(armadaConferenciaSchema) })) })).min(1),
  })),
});
export type ArmadasVolta = z.infer<typeof armadasVoltaSchema>;

export const grupoAuditoriaSchema = z.enum(["PROVA", "DINHEIRO", "CADASTRO", "OPERACAO"]);
export type GrupoAuditoria = z.infer<typeof grupoAuditoriaSchema>;
/** Toda ação que o sistema grava na auditoria, com o nome que a patronagem lê. */
export const ACOES_AUDITORIA = {
  SORTEAR_ORDEM: ["PROVA", "Ordem de chamada sorteada"],
  HOMOLOGAR_VOLTA: ["PROVA", "Volta homologada"], ACORDO_RACHA: ["PROVA", "Acordo de racha assinado"], HOMOLOGAR_PREMIACAO: ["PROVA", "Premiação assinada"], REVISAR_JULGAMENTO: ["PROVA", "Armada revisada"],
  DESFAZER_JULGAMENTO: ["PROVA", "Armada desfeita pelo jurado"], DESCONSIDERAR_ARMADA_RECUSADA: ["PROVA", "Armada recusada e desconsiderada"], PULAR_INSCRICAO: ["PROVA", "Equipe pulada"], RECHAMAR_INSCRICAO: ["PROVA", "Equipe rechamada"], DECLARAR_WO: ["PROVA", "W.O. assinado pela comissão"],
  COMPARTILHAR_CAVALO: ["PROVA", "Cavalo compartilhado"], ENCAIXE_DESCANSO_REDUZIDO: ["PROVA", "Encaixe com descanso reduzido"], FECHAR_PORTEIRA: ["PROVA", "Porteira fechada"], REABRIR_PORTEIRA: ["PROVA", "Porteira reaberta"],
  PAGAMENTO_ONLINE_INCLUIDO: ["DINHEIRO", "Pagamento online incluído na prova"], PAGAMENTO_ONLINE_A_DEVOLVER: ["DINHEIRO", "Pagamento online a devolver"], ESTORNO_EQUIPE_RETIRADA: ["DINHEIRO", "Equipe retirada após estorno"], ESTORNO_EQUIPE_MANTIDA: ["DINHEIRO", "Equipe mantida após estorno"],
  CONVERTER_CREDITOS: ["DINHEIRO", "Inscrições convertidas em crédito"], CONFERIR_AVISO_PAGAMENTO: ["DINHEIRO", "Aviso do provedor conferido"], ENVIAR_FECHAMENTO_ERP: ["DINHEIRO", "Fechamento enviado à contabilidade"],
  CRIAR_RODEIO: ["CADASTRO", "Rodeio criado"], EDITAR_RODEIO: ["CADASTRO", "Rodeio alterado"], CRIAR_CANCHA: ["CADASTRO", "Cancha criada"], EDITAR_CANCHA: ["CADASTRO", "Cancha alterada"], CRIAR_MODALIDADE: ["CADASTRO", "Prova criada"], EDITAR_MODALIDADE: ["CADASTRO", "Prova alterada"], EXCLUIR_MODALIDADE: ["CADASTRO", "Prova excluída"],
  CRIAR_PATROCINADOR: ["CADASTRO", "Patrocinador criado"], EDITAR_PATROCINADOR: ["CADASTRO", "Patrocinador alterado"], CRIAR_USUARIO: ["CADASTRO", "Pessoa incluída na equipe"], EDITAR_USUARIO: ["CADASTRO", "Pessoa da equipe alterada"],
  GERAR_LINK_ACESSO: ["CADASTRO", "Link de acesso gerado"], DEFINIR_PIN: ["CADASTRO", "PIN definido"], RETIRAR_PIN: ["CADASTRO", "PIN retirado"], DEFINIR_SENHA: ["CADASTRO", "Senha definida"], RETIRAR_SENHA: ["CADASTRO", "Senha retirada"], DEFINIR_ERP: ["CADASTRO", "Endereço da contabilidade alterado"], CRIAR_ENTIDADE: ["CADASTRO", "Entidade tradicionalista incluída"],
  CONFERIR_CADASTRO: ["CADASTRO", "Cadastro conferido no balcão"], CADASTRO_DIVERGENTE: ["CADASTRO", "Cadastro diferente entre nuvem e Hub"],
  ABRIR_INSCRICOES: ["OPERACAO", "Inscrições abertas"], INICIAR_OPERACAO: ["OPERACAO", "Rodeio iniciado"], OVERRIDE_PREFLIGHT: ["OPERACAO", "Rodeio iniciado sem o pré-voo aprovado"], ENCERRAR_OPERACAO: ["OPERACAO", "Rodeio encerrado"], TROCAR_HUB: ["OPERACAO", "Computador do parque trocado"],
  RETIRAR_ACESSO: ["OPERACAO", "Acesso de jurado retirado no parque"], DEVOLVER_ACESSO: ["OPERACAO", "Acesso de jurado devolvido no parque"],
  LIBERAR_PREFLIGHT: ["OPERACAO", "Pré-voo liberado"], REABRIR_PREFLIGHT: ["OPERACAO", "Pré-voo reaberto"], CONFIRMAR_IMPRESSORA_PREFLIGHT: ["OPERACAO", "Impressora conferida no pré-voo"], CONFIRMAR_CONTINGENCIA_PREFLIGHT: ["OPERACAO", "Contingência conferida no pré-voo"], CONFIRMAR_CONEXAO_JURADO_PREFLIGHT: ["OPERACAO", "Aparelho do jurado conferido no pré-voo"],
} as const satisfies Record<string, readonly [GrupoAuditoria, string]>;
const mudancaSchema = z.strictObject({ campo: z.string().min(1), de: z.string().nullable(), para: z.string().nullable() });
export const registroAuditoriaSchema = z.strictObject({
  id: uuidV7Schema, em: utcTimestampSchema, acao: z.string().min(1), titulo: z.string().min(1), grupo: grupoAuditoriaSchema.nullable(),
  /** De que se trata: código da equipe, nome da prova, da cancha ou da pessoa da equipe de trabalho. */
  alvo: z.string().nullable(), responsavel: nomeSchema, papel: papelEquipeSchema.nullable(), com_pin: z.boolean(), motivo: z.string(), aparelho: z.string().nullable(),
  mudancas: z.array(mudancaSchema), mudancas_omitidas: count,
});
export type RegistroAuditoria = z.infer<typeof registroAuditoriaSchema>;
/** `proximo`: passe em `antes` para ver os registros mais antigos. Nulo no fim da lista. */
export const auditoriaRodeioSchema = z.strictObject({ registros: z.array(registroAuditoriaSchema), proximo: uuidV7Schema.nullable() });
export type AuditoriaRodeio = z.infer<typeof auditoriaRodeioSchema>;

/* Administração do sistema: quem cadastra os CTGs e convida o patrão. */
/** Entidade reservada, onde ficam as contas da administração. Nunca tem rodeio e não aparece entre os CTGs. */
export const SLUG_PLATAFORMA = "plataforma";
const PESOS_CNPJ = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
/** Desde julho de 2026 as doze primeiras posições também podem ter letras. Cada caractere vale o código ASCII menos 48; os dois dígitos finais continuam numéricos. */
export function cnpjValido(cnpj: string): boolean {
  if (!/^[0-9A-Z]{12}\d{2}$/.test(cnpj) || /^(.)\1{13}$/.test(cnpj)) return false;
  const digito = (tamanho: 12 | 13) => {
    const pesos = PESOS_CNPJ.slice(13 - tamanho), resto = pesos.reduce((soma, peso, i) => soma + peso * (cnpj.charCodeAt(i) - 48), 0) % 11;
    return resto < 2 ? 0 : 11 - resto;
  };
  return digito(12) === cnpj.charCodeAt(12) - 48 && digito(13) === cnpj.charCodeAt(13) - 48;
}
export const cnpjSchema = z.string().max(30, "CNPJ inválido.").transform((texto) => texto.toUpperCase().replace(/[\s./-]/g, "")).refine(cnpjValido, "CNPJ inválido.");
export const slugEntidadeSchema = slugRodeioSchema.refine((slug) => slug !== SLUG_PLATAFORMA, "Este identificador é reservado. Escolha outro.");
const LIMITE_TAXA_BPS = 3000, LIMITE_PISO_CENTAVOS = 10_000_000;
export const entidadeCadastroSchema = z.strictObject({
  nome_entidade: textoCadastro(120), slug: slugEntidadeSchema, cnpj: cnpjSchema.nullable(), regiao_tradicionalista: textoCadastro(60).nullable(), cidade: textoCadastro(80), uf: z.enum(UFS, "Escolha o estado."),
  modelo_cobranca_padrao: modeloCobrancaSchema, piso_minimo_rodeio_centavos: centavosSchema.max(LIMITE_PISO_CENTAVOS, "Use até R$ 100.000,00."),
  taxa_split_padrao_bps: z.number().int().min(0, "Use de 0 a 30%.").max(LIMITE_TAXA_BPS, "Use de 0 a 30%."), repassar_taxa_competidor: flagSchema,
});
export type EntidadeCadastro = z.infer<typeof entidadeCadastroSchema>;
/** O que faz parte do acordo com o CTG ou do endereço que ele divulgou: mudar pede motivo. */
export const ACORDO_ENTIDADE = ["slug", "cnpj", "modelo_cobranca_padrao", "piso_minimo_rodeio_centavos", "taxa_split_padrao_bps", "repassar_taxa_competidor"] as const satisfies readonly (keyof EntidadeCadastro)[];
export const patraoCadastroSchema = z.strictObject({ nome: textoCadastro(120), email: emailSchema });
/** Identificador do CTG no GestãoCTG. Vem de lá e só serve para devolver a eles. */
export const ctgExternoIdSchema = z.string().regex(/^[0-9A-Za-z_-]{1,40}$/, "CTG inválido.");
export const cadastrarEntidadeSchema = z.strictObject({ client_mutation_id: uuidV7Schema, entidade: entidadeCadastroSchema, patrao: patraoCadastroSchema, gestaoctg_id: ctgExternoIdSchema.optional() });
export const editarEntidadeSchema = z.strictObject({ client_mutation_id: uuidV7Schema, entidade: entidadeCadastroSchema, versao_esperada: utcTimestampSchema, motivo: motivoCadastroSchema.optional() });
export const situacaoEntidadeSchema = z.strictObject({ client_mutation_id: uuidV7Schema, ativo: flagSchema, versao_esperada: utcTimestampSchema, motivo: motivoCadastroSchema });
export const incluirPatraoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, patrao: patraoCadastroSchema, motivo: motivoCadastroSchema });
export const editarPatraoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, patrao: patraoCadastroSchema.extend({ ativo: flagSchema }), versao_esperada: versaoLinhaSchema, motivo: motivoCadastroSchema });

/** CONVITE vale para quem ainda não tem senha; REDEFINIR_SENHA, para quem esqueceu. O link serve uma vez só. */
export const tipoLinkAcessoSchema = z.enum(["CONVITE", "REDEFINIR_SENHA"]);
export const VALIDADE_CONVITE_DIAS = 7, VALIDADE_REDEFINICAO_HORAS = 24, VALIDADE_PEDIDO_MINUTOS = 60;
/** `caminho` leva o código depois do `#`, que o navegador não envia a servidor nenhum e por isso não fica em registro de acesso. */
export const linkAcessoSchema = z.strictObject({ tipo: tipoLinkAcessoSchema, caminho: z.string().regex(/^\/acesso#[0-9A-Za-z._-]+$/), expira_em: utcTimestampSchema });
export type LinkAcesso = z.infer<typeof linkAcessoSchema>;
export const gerarLinkSchema = z.strictObject({ client_mutation_id: uuidV7Schema });
const codigoLinkSchema = z.string().trim().min(1).max(200);
export const consultarLinkSchema = z.strictObject({ codigo: codigoLinkSchema });
export const linkConsultadoSchema = z.strictObject({ tipo: tipoLinkAcessoSchema, nome: z.string(), email: z.string(), entidade: z.string(), papel: roleSchema, expira_em: utcTimestampSchema });
export type LinkConsultado = z.infer<typeof linkConsultadoSchema>;
export const usarLinkSchema = z.strictObject({ client_mutation_id: uuidV7Schema, codigo: codigoLinkSchema, senha: senhaNovaSchema });
export const linkUsadoSchema = z.strictObject({ email: z.string(), papel: roleSchema });
export const esqueciSenhaSchema = z.strictObject({ client_mutation_id: uuidV7Schema, email: emailSchema });
/** A resposta é a mesma para qualquer e-mail: dizer se a conta existe ajudaria quem está adivinhando. `envio` só conta se o serviço consegue mandar e-mail. */
export const esqueciSenhaRespostaSchema = z.strictObject({ envio: z.boolean() });

/* Conta de recebimento: a conta do CTG no provedor de pagamento, para onde vai a parte dele em cada inscrição paga online. */
export const parteContaSchema = z.enum(["PENDENTE", "EM_ANALISE", "APROVADA", "RECUSADA"]);
export type ParteConta = z.infer<typeof parteContaSchema>;
export const situacaoContaSchema = z.enum([...parteContaSchema.options, "ENCERRADA"]);
/** No Asaas: ABERTA por este sistema; ENCONTRADA já aberta aqui para o mesmo CNPJ; INFORMADA pelo patrão, que já tinha conta. No Mercado Pago: AUTORIZADA pelo patrão, na página de lá. */
export const origemContaSchema = z.enum(["ABERTA", "ENCONTRADA", "INFORMADA", "AUTORIZADA"]);
/** Provedores em que o CTG tem conta própria. */
export const provedorContaSchema = provedorPagamentoSchema.exclude(["SANDBOX"]);
export type ProvedorConta = z.infer<typeof provedorContaSchema>;
/** Como a Receita registra o CNPJ do CTG. */
export const TIPOS_EMPRESA = ["ASSOCIACAO", "LIMITADA", "INDIVIDUAL", "MEI"] as const;
const soDigitos = (texto: string) => texto.replace(/\D/g, "");
/** Dados que só o provedor precisa: passam pelo serviço e não ficam gravados. */
export const dadosContaSchema = z.strictObject({
  tipo_empresa: z.enum(TIPOS_EMPRESA, "Escolha o tipo da entidade."), email: emailSchema,
  celular: z.string().max(30, "Celular inválido.").transform(soDigitos).refine((numero) => /^[1-9]{2}9\d{8}$/.test(numero), "Digite o celular com DDD."),
  faturamento_mensal_centavos: centavosSchema.min(1, "Informe quanto o CTG arrecada por mês, em média.").max(10_000_000_000, "Confira o valor."),
  cep: z.string().max(12, "CEP inválido.").transform(soDigitos).refine((cep) => /^\d{8}$/.test(cep), "O CEP tem 8 números."),
  endereco: textoCadastro(120), numero: textoCadastro(20), complemento: textoCadastro(80).nullable(), bairro: textoCadastro(80),
});
export type DadosConta = z.infer<typeof dadosContaSchema>;
/** Escolher para onde vai o dinheiro do CTG pede a senha de novo: um aparelho esquecido aberto não basta. */
const senhaAtualSchema = z.string("Digite a sua senha.").min(1, "Digite a sua senha.").max(128, "Senha inválida.");
/** `aceite`: o patrão concorda em mandar os dados do CTG ao provedor e em abrir a conta em nome dele. */
export const abrirContaSchema = z.strictObject({ client_mutation_id: uuidV7Schema, conta: dadosContaSchema, aceite: z.literal(true, "Marque que você autoriza a abertura da conta."), senha: senhaAtualSchema, motivo: motivoCadastroSchema.optional() });
export const informarCarteiraSchema = z.strictObject({ client_mutation_id: uuidV7Schema, senha: senhaAtualSchema, carteira: z.string().trim().toLowerCase().pipe(z.guid("Confira o Wallet ID: é um código com letras, números e traços.")), motivo: motivoCadastroSchema.optional() });
/** Leva o patrão à página do Mercado Pago. O que ele autorizar lá volta por `concluirLigacaoSchema`. */
export const ligarMercadoPagoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, senha: senhaAtualSchema, motivo: motivoCadastroSchema.optional() });
export const ligacaoIniciadaSchema = z.strictObject({ url: z.url() });
/** `codigo` e `estado` vêm no endereço de volta, exatamente como o Mercado Pago mandou. */
export const concluirLigacaoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, codigo: z.string().trim().min(1).max(500), estado: z.string().trim().min(1).max(200) });
/** `email`: de quem vai pagar o teste. O Mercado Pago exige, e não aceita o da própria conta que recebe. */
export const testarRecebimentoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, email: emailSchema.optional() });
export const confirmarContaSchema = z.strictObject({ client_mutation_id: uuidV7Schema, conta_id: uuidV7Schema, motivo: motivoCadastroSchema });
export const COBRANCA_TESTE_CENTAVOS = 500, COBRANCAS_TESTE_POR_DIA = 5;
/** No Mercado Pago quem recebe a sobra é o CTG, então o teste retém 1 centavo: é a prova de que a divisão com a plataforma funciona. */
export const PLATAFORMA_TESTE_CENTAVOS = 1;
export const contaRecebimentoSchema = z.strictObject({
  id: uuidV7Schema, provedor: provedorContaSchema, origem: origemContaSchema, /** CRIANDO e FALHOU falam do pedido de abertura; a aprovação só começa em PRONTA. */ pedido: z.enum(["CRIANDO", "FALHOU", "PRONTA"]), carteira: z.string().nullable(), email: z.string().nullable(),
  situacao: situacaoContaSchema, dados_comerciais: parteContaSchema.nullable(), conta_bancaria: parteContaSchema.nullable(), documentos: parteContaSchema.nullable(),
  confirmacao_anual: z.enum(["VENCENDO", "VENCIDA"]).nullable(), encerra_em: z.string().nullable(), criada_em: utcTimestampSchema,
  /** Só no Mercado Pago. RECONECTAR: a autorização caiu e o patrão precisa ligar a conta de novo. A renovação é automática, bem antes de `valida_ate`. */
  ligacao: z.strictObject({ situacao: z.enum(["VALIDA", "RECONECTAR"]), valida_ate: utcTimestampSchema }).nullable(),
});
export type ContaRecebimento = z.infer<typeof contaRecebimentoSchema>;
export const cobrancaTesteSchema = z.strictObject({
  id: uuidV7Schema, status: z.enum(["CRIANDO", "FALHOU", "ABERTA", "VENCIDA", "PAGA", "CANCELADA"]), valor_centavos: centavosSchema, /** Parte que vai para a conta do CTG. */ repasse_centavos: centavosSchema,
  /** O que sobrou depois da taxa que o provedor cobrou de verdade. */ liquido_centavos: centavosSchema.nullable(), pix_copia_e_cola: z.string().nullable(), vence_em: z.string(), criada_em: utcTimestampSchema, paga_em: utcTimestampSchema.nullable(), repasse: z.enum(["FEITO", "RECUSADO"]).nullable(),
});
export type CobrancaTeste = z.infer<typeof cobrancaTesteSchema>;
/** DESLIGADO: instalação sem pagamento online. DEMONSTRACAO: cobra sem mover dinheiro, e não precisa de conta. `recebe`: a inscrição online deste CTG já pode ser cobrada. */
export const recebimentoSchema = z.strictObject({ modo: z.enum(["DESLIGADO", "DEMONSTRACAO", "CONTA"]), /** O que esta instalação oferece ao CTG. */ provedores: z.array(provedorContaSchema), recebe: z.boolean(), tem_cnpj: z.boolean(), conta: contaRecebimentoSchema.nullable(), teste: cobrancaTesteSchema.nullable() });
export type Recebimento = z.infer<typeof recebimentoSchema>;
export const recebimentoSalvoSchema = z.strictObject({ recebimento: recebimentoSchema });

/* Ligação com o GestãoCTG, o sistema em que o CTG cuida do quadro social o ano inteiro. */
/** Lá o CNPJ é opcional, então o e-mail do patrão também acha o CTG. */
export const buscarCtgSchema = z.union([z.strictObject({ cnpj: cnpjSchema }), z.strictObject({ email: emailSchema })], "Digite o CNPJ do CTG ou o e-mail do patrão.");
export const ctgEncontradoSchema = z.strictObject({
  id: ctgExternoIdSchema, nome: z.string(), cnpj: z.string().nullable(), cidade: z.string().nullable(), uf: z.enum(UFS).nullable(),
  /** O patrão já autorizou o Gestão Campeira do lado de lá. Sem isso `patroes` vem sempre vazio, e vazio não quer dizer que o CTG não tem patrão. */ autorizado: z.boolean(),
  patroes: z.array(z.strictObject({ nome: z.string(), email: z.string().nullable() })), /** Entidade daqui que já está ligada a este CTG. */ ligado_a: z.string().nullable(),
});
export type CtgEncontrado = z.infer<typeof ctgEncontradoSchema>;
export const ctgsEncontradosSchema = z.strictObject({ ctgs: z.array(ctgEncontradoSchema) });
export const ligarCtgSchema = z.strictObject({ client_mutation_id: uuidV7Schema, gestaoctg_id: ctgExternoIdSchema, motivo: motivoCadastroSchema });
export const desligarCtgSchema = z.strictObject({ client_mutation_id: uuidV7Schema, motivo: motivoCadastroSchema });
/** `lacadores` é nulo enquanto o patrão não pede: são dados pessoais, e quem responde por eles é o CTG. */
export const ligacaoCtgSchema = z.strictObject({
  ctg: z.string(), ligado_em: utcTimestampSchema,
  lacadores: z.strictObject({ buscando: z.boolean(), atualizado_em: utcTimestampSchema.nullable(), total: count, /** Ficaram de fora por não terem CPF válido lá. */ sem_cpf: count, /** O GestãoCTG só envia quem tem 18 anos confirmados. Estes a secretaria preenche à mão: menor, juvenil, sem data de nascimento, data inválida ou diferente entre laçador e sócio. */ sem_maioridade: count,
    /** Desde quando o GestãoCTG recusa por falta da autorização do patrão, dada do lado de lá. Enquanto durar, nada fica guardado aqui. */ sem_autorizacao_desde: utcTimestampSchema.nullable(), falha: z.string().nullable() }).nullable(),
});
export type LigacaoCtg = z.infer<typeof ligacaoCtgSchema>;
/** `disponivel`: esta instalação sabe falar com o GestãoCTG. */
export const gestaoctgSchema = z.strictObject({ disponivel: z.boolean(), ligacao: ligacaoCtgSchema.nullable() });
export type GestaoCtg = z.infer<typeof gestaoctgSchema>;
export const minhaEntidadeSchema = z.strictObject({ nome_entidade: z.string(), cidade: z.string(), uf: z.string(), gestaoctg: gestaoctgSchema, recebimento: recebimentoSchema });
export type MinhaEntidade = z.infer<typeof minhaEntidadeSchema>;
export const trazerLacadoresSchema = z.strictObject({ client_mutation_id: uuidV7Schema });
export const pararLacadoresSchema = z.strictObject({ client_mutation_id: uuidV7Schema, motivo: motivoCadastroSchema });
export const gestaoctgSalvoSchema = z.strictObject({ gestaoctg: gestaoctgSchema });

const pessoaEntidadeSchema = z.strictObject({ id: uuidV7Schema, nome: z.string(), email: z.string().nullable(), ativo: flagSchema, tem_senha: z.boolean(), /** Até quando vale o último link que ainda não foi usado. */ link_ate: utcTimestampSchema.nullable(), versao: versaoLinhaSchema });
export type PessoaEntidade = z.infer<typeof pessoaEntidadeSchema>;
export const entidadeResumoSchema = z.strictObject({ id: uuidV7Schema, nome_entidade: z.string(), slug: z.string(), cidade: z.string(), uf: z.string(), ativo: flagSchema, patrao_entrou: z.boolean(), rodeios: count, em_andamento: count });
export type EntidadeResumo = z.infer<typeof entidadeResumoSchema>;
/** `gestaoctg`: dá para procurar o CTG no GestãoCTG antes de cadastrar. */
export const entidadesPlataformaSchema = z.strictObject({ entidades: z.array(entidadeResumoSchema), gestaoctg: z.boolean() });
/** Leitura do cadastro. Não reaplica as travas: um registro antigo precisa abrir para ser corrigido. */
export const entidadeGravadaSchema = z.strictObject({
  id: uuidV7Schema, nome_entidade: z.string(), slug: z.string(), cnpj: z.string().nullable(), regiao_tradicionalista: z.string().nullable(), cidade: z.string(), uf: z.string(),
  modelo_cobranca_padrao: modeloCobrancaSchema, piso_minimo_rodeio_centavos: centavosSchema, taxa_split_padrao_bps: count, repassar_taxa_competidor: flagSchema, ativo: flagSchema, created_at: utcTimestampSchema, updated_at: utcTimestampSchema,
});
export type EntidadeGravada = z.infer<typeof entidadeGravadaSchema>;
export const origemAuditoriaSchema = z.enum(["ADMINISTRACAO", "ENTIDADE", "PROPRIA_PESSOA", "COMANDO", "PROVEDOR"]);
/** O que o sistema grava na vida da entidade fora de um rodeio, com o nome que se lê na tela. */
export const ACOES_ENTIDADE = {
  CRIAR_ENTIDADE: "CTG cadastrado", EDITAR_ENTIDADE: "Cadastro do CTG alterado", SUSPENDER_ENTIDADE: "CTG suspenso", REATIVAR_ENTIDADE: "CTG reativado",
  INCLUIR_PATRAO: "Patrão incluído", PROMOVER_PATRAO: "Pessoa da equipe passou a patrão", EDITAR_PATRAO: "Patrão alterado", CRIAR_ADMINISTRADOR: "Conta da administração criada",
  GERAR_LINK_ACESSO: "Link de acesso gerado", PEDIR_LINK_ACESSO: "Pedido de senha nova", USAR_LINK_ACESSO: "Senha definida pela própria pessoa",
  LIGAR_GESTAOCTG: "Ligado ao GestãoCTG", DESLIGAR_GESTAOCTG: "Desligado do GestãoCTG", TRAZER_LACADORES: "Laçadores do GestãoCTG liberados para o balcão", PARAR_LACADORES: "Laçadores do GestãoCTG retirados", LACADORES_SEM_AUTORIZACAO: "Laçadores apagados: sem autorização no GestãoCTG",
  ABRIR_CONTA_RECEBIMENTO: "Conta de recebimento aberta", INFORMAR_CONTA_RECEBIMENTO: "Conta de recebimento informada", LIGAR_MERCADO_PAGO: "Conta do Mercado Pago ligada", RELIGAR_MERCADO_PAGO: "Autorização do Mercado Pago refeita", TROCAR_CONTA_RECEBIMENTO: "Conta de recebimento anterior fora de uso",
  SITUACAO_CONTA_RECEBIMENTO: "Situação da conta de recebimento", TESTAR_RECEBIMENTO: "Cobrança de teste criada", RECEBIMENTO_COMPROVADO: "Cobrança de teste paga e repassada", CONFIRMAR_CONTA_RECEBIMENTO: "Conta de recebimento confirmada pela administração",
  GERAR_CODIGO_INSTALACAO: "Código para instalar um computador do parque", CANCELAR_CODIGO_INSTALACAO: "Código de instalação cancelado", INSTALAR_COMPUTADOR: "Computador do parque instalado", RETIRAR_COMPUTADOR: "Computador do parque retirado",
} as const satisfies Record<string, string>;
const registroEntidadeSchema = z.strictObject({ id: uuidV7Schema, em: utcTimestampSchema, acao: z.string(), titulo: z.string(), origem: origemAuditoriaSchema, por: z.string().nullable(), motivo: z.string(), alvo: z.string().nullable(), mudancas: z.array(mudancaSchema), mudancas_omitidas: count });
export type RegistroEntidade = z.infer<typeof registroEntidadeSchema>;
export const entidadeDetalheSchema = z.strictObject({
  entidade: entidadeGravadaSchema, patroes: z.array(pessoaEntidadeSchema), rodeios: z.array(z.strictObject({ id: uuidV7Schema, nome: z.string(), status: statusRodeioSchema, data_inicio: z.string() })), historico: z.array(registroEntidadeSchema), gestaoctg: gestaoctgSchema, recebimento: recebimentoSchema,
});
export type EntidadeDetalhe = z.infer<typeof entidadeDetalheSchema>;
export const entidadeCriadaSchema = z.strictObject({ entidade: entidadeGravadaSchema, link: linkAcessoSchema });
/** `era_da_equipe`: a função que a pessoa tinha no CTG antes de virar patrão. */
export const patraoIncluidoSchema = z.strictObject({ pessoa: pessoaEntidadeSchema, era_da_equipe: papelEquipeSchema.nullable(), link: linkAcessoSchema.nullable() });
export const patraoSalvoSchema = z.strictObject({ pessoa: pessoaEntidadeSchema });
export const linkGeradoSchema = z.strictObject({ link: linkAcessoSchema });
