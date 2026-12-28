import { sql } from "drizzle-orm";
import { sqliteTable, sqliteView, text, integer, real, check, index, primaryKey, unique, uniqueIndex, type AnySQLiteColumn } from "drizzle-orm/sqlite-core";

export const tenants = sqliteTable("tenants", {
  id: text("id").primaryKey().notNull(),
  nome_entidade: text("nome_entidade").notNull(),
  slug: text("slug").notNull().unique(),
  cnpj: text("cnpj"),
  regiao_tradicionalista: text("regiao_tradicionalista"),
  cidade: text("cidade").notNull(),
  uf: text("uf").notNull(),
  modelo_cobranca_padrao: text("modelo_cobranca_padrao").notNull().default("SPLIT_COM_PISO"),
  piso_minimo_rodeio_centavos: integer("piso_minimo_rodeio_centavos").notNull().default(40000),
  gateway_provider: text("gateway_provider").notNull().default("SANDBOX"),
  gateway_subaccount_id: text("gateway_subaccount_id"),
  kyc_subconta_aprovado: integer("kyc_subconta_aprovado").notNull().default(0),
  taxa_split_padrao_bps: integer("taxa_split_padrao_bps").notNull().default(400),
  repassar_taxa_competidor: integer("repassar_taxa_competidor").notNull().default(1),
  webhook_erp_url: text("webhook_erp_url"),
  ativo: integer("ativo").notNull().default(1),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
}, (t) => [
  check("ck_tenants_uf_1", sql`length(uf) = 2`),
  check("ck_tenants_modelo_cobranca_padrao_1", sql`modelo_cobranca_padrao IN ('SPLIT_COM_PISO', 'PACOTE_EVENTO', 'CORTESIA')`),
  check("ck_tenants_piso_minimo_rodeio_centavos_1", sql`piso_minimo_rodeio_centavos IS NULL OR typeof(piso_minimo_rodeio_centavos) = 'integer'`),
  check("ck_tenants_kyc_subconta_aprovado_1", sql`kyc_subconta_aprovado IN (0, 1)`),
  check("ck_tenants_repassar_taxa_competidor_1", sql`repassar_taxa_competidor IN (0, 1)`),
  check("ck_tenants_ativo_1", sql`ativo IN (0, 1)`),
]);

export const usuarios = sqliteTable("usuarios", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id, { onDelete: "cascade" }),
  nome: text("nome").notNull(),
  email: text("email"),
  pin_cancha_hash: text("pin_cancha_hash"),
  password_hash: text("password_hash"),
  role: text("role").notNull(),
  ativo: integer("ativo").notNull().default(1),
  created_at: text("created_at").notNull(),
}, (t) => [
  check("ck_usuarios_role_1", sql`role IN (
    'SUPER_ADMIN', 'PATRAO', 'DIRETOR_CAMPEIRO', 'TESOUREIRO',
    'SECRETARIA', 'JUIZ_CHEFE', 'JUIZ', 'NARRADOR', 'MIDIA'
  )`),
  check("ck_usuarios_ativo_1", sql`ativo IN (0, 1)`),
  unique("uq_usuarios_tenant_id_email").on(t.tenant_id, t.email),
]);

export const entidades_tradicionalistas = sqliteTable("entidades_tradicionalistas", {
  id: text("id").primaryKey().notNull(),
  nome: text("nome").notNull(),
  tipo: text("tipo").notNull().default("CTG"),
  cidade: text("cidade").notNull(),
  uf: text("uf").notNull(),
  regiao_tradicionalista: text("regiao_tradicionalista"),
  created_at: text("created_at").notNull(),
}, (t) => [
  check("ck_entidades_tradicionalistas_tipo_1", sql`tipo IN ('CTG', 'PIQUETE', 'CABANA', 'DTG', 'PTG')`),
  check("ck_entidades_tradicionalistas_uf_1", sql`length(uf) = 2`),
]);

export const competidores = sqliteTable("competidores", {
  id: text("id").primaryKey().notNull(),
  cpf: text("cpf").notNull().unique(),
  nome: text("nome").notNull(),
  apelido_cancha: text("apelido_cancha"),
  data_nascimento: text("data_nascimento"),
  genero: text("genero"),
  cartao_tradicionalista: text("cartao_tradicionalista"),
  entidade_padrao_id: text("entidade_padrao_id").references((): AnySQLiteColumn => entidades_tradicionalistas.id),
  telefone_whatsapp: text("telefone_whatsapp"),
  cadastro_simplificado_turbo: integer("cadastro_simplificado_turbo").notNull().default(0),
  responsavel_legal_nome: text("responsavel_legal_nome"),
  responsavel_legal_cpf: text("responsavel_legal_cpf"),
  responsavel_legal_telefone: text("responsavel_legal_telefone"),
  consentimento_lgpd_em: text("consentimento_lgpd_em"),
  consentimento_lgpd_versao: text("consentimento_lgpd_versao"),
  mascarar_nome_publico: integer("mascarar_nome_publico").notNull().default(0),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
}, (t) => [
  check("ck_competidores_genero_1", sql`genero IN ('M', 'F')`),
  check("ck_competidores_cadastro_simplificado_turbo_1", sql`cadastro_simplificado_turbo IN (0, 1)`),
  check("ck_competidores_mascarar_nome_publico_1", sql`mascarar_nome_publico IN (0, 1)`),
  index("idx_competidores_nome").on(t.nome),
]);

export const creditos_competidores = sqliteTable("creditos_competidores", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id, { onDelete: "cascade" }),
  competidor_id: text("competidor_id").notNull().references((): AnySQLiteColumn => competidores.id),
  rodeio_origem_id: text("rodeio_origem_id").notNull(),
  valor_centavos: integer("valor_centavos").notNull(),
  utilizado: integer("utilizado").notNull().default(0),
  utilizado_inscricao_id: text("utilizado_inscricao_id"),
  motivo: text("motivo").notNull().default("Adiamento/Cancelamento por condições climáticas"),
  created_at: text("created_at").notNull(),
  // Sem chave estrangeira: no Hub do rodeio seguinte a inscrição convertida e o crédito já gasto podem não existir.
  inscricao_origem_id: text("inscricao_origem_id"),
  credito_origem_id: text("credito_origem_id"),
  reservado_rodeio_id: text("reservado_rodeio_id").references((): AnySQLiteColumn => rodeios.id),
}, (t) => [
  uniqueIndex("uq_creditos_inscricao_competidor").on(t.inscricao_origem_id, t.competidor_id).where(sql`credito_origem_id IS NULL`),
  uniqueIndex("uq_creditos_saldo").on(t.credito_origem_id),
  index("idx_creditos_competidor").on(t.tenant_id, t.competidor_id, t.utilizado),
  check("ck_creditos_competidores_valor_centavos_1", sql`typeof(valor_centavos) = 'integer' AND valor_centavos > 0`),
  check("ck_creditos_competidores_utilizado_1", sql`utilizado IN (0, 1)`),
]);

export const rodeios = sqliteTable("rodeios", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id, { onDelete: "cascade" }),
  nome: text("nome").notNull(),
  slug: text("slug").notNull().unique(),
  local_parque: text("local_parque").notNull(),
  cidade: text("cidade").notNull(),
  uf: text("uf").notNull(),
  data_inicio: text("data_inicio").notNull(),
  data_fim: text("data_fim").notNull(),
  regulamento_base: text("regulamento_base").notNull().default("MTG_RS"),
  modelo_cobranca: text("modelo_cobranca").notNull().default("SPLIT_COM_PISO"),
  piso_minimo_centavos: integer("piso_minimo_centavos").notNull().default(40000),
  aceitar_cartao_online: integer("aceitar_cartao_online").notNull().default(1),
  cartao_cutoff_dias_antes: integer("cartao_cutoff_dias_antes").notNull().default(5),
  antecipacao_cartao_ativa: integer("antecipacao_cartao_ativa").notNull().default(1),
  preflight_aprovado_em: text("preflight_aprovado_em"),
  preflight_aprovado_por: text("preflight_aprovado_por").references((): AnySQLiteColumn => usuarios.id),
  status: text("status").notNull().default("RASCUNHO"),
  config_midia_json: text("config_midia_json").notNull().default("{\"intervaloRotacaoSegundos\":10,\"broadcastDelayMs\":1500,\"mostrarPatrocinadoresOverlay\":true}"),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
  // Migração 0016: formas de facilitar a inscrição pela internet. Nascem desligadas; as faixas são cobradas por gatilho, porque um CHECK novo refaria a tabela.
  pix_dividido: integer("pix_dividido").notNull().default(0),
  pix_parcelas_max: integer("pix_parcelas_max").notNull().default(1),
  cartao_parcelas_max: integer("cartao_parcelas_max").notNull().default(1),
}, (t) => [
  check("ck_rodeios_uf_1", sql`length(uf) = 2`),
  check("ck_rodeios_modelo_cobranca_1", sql`modelo_cobranca IN ('SPLIT_COM_PISO', 'PACOTE_EVENTO', 'CORTESIA')`),
  check("ck_rodeios_piso_minimo_centavos_1", sql`piso_minimo_centavos IS NULL OR typeof(piso_minimo_centavos) = 'integer'`),
  check("ck_rodeios_aceitar_cartao_online_1", sql`aceitar_cartao_online IN (0, 1)`),
  check("ck_rodeios_antecipacao_cartao_ativa_1", sql`antecipacao_cartao_ativa IN (0, 1)`),
  check("ck_rodeios_status_1", sql`status IN ('RASCUNHO', 'INSCRICOES_ABERTAS', 'EM_ANDAMENTO', 'ENCERRADO', 'CANCELADO_CHUVA', 'ARQUIVADO')`),
]);

export const preflight_checklists = sqliteTable("preflight_checklists", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id, { onDelete: "cascade" }),
  rodeio_id: text("rodeio_id").notNull().unique().references((): AnySQLiteColumn => rodeios.id, { onDelete: "cascade" }),
  check_banco_wal_ok: integer("check_banco_wal_ok").notNull().default(0),
  check_https_lan_ok: integer("check_https_lan_ok").notNull().default(0),
  check_impressora_ok: integer("check_impressora_ok").notNull().default(0),
  check_tablet_jurado_ok: integer("check_tablet_jurado_ok").notNull().default(0),
  check_ensaio_5_armadas_ok: integer("check_ensaio_5_armadas_ok").notNull().default(0),
  check_contingencia_pdf_ok: integer("check_contingencia_pdf_ok").notNull().default(0),
  detalhes_diagnostico_json: text("detalhes_diagnostico_json").notNull().default("{}"),
  executado_por: text("executado_por").references((): AnySQLiteColumn => usuarios.id),
  executado_em: text("executado_em").notNull(),
  aprovado: integer("aprovado").notNull().default(0),
}, (t) => [
  check("ck_preflight_checklists_check_banco_wal_ok_1", sql`check_banco_wal_ok IN (0, 1)`),
  check("ck_preflight_checklists_check_https_lan_ok_1", sql`check_https_lan_ok IN (0, 1)`),
  check("ck_preflight_checklists_check_impressora_ok_1", sql`check_impressora_ok IN (0, 1)`),
  check("ck_preflight_checklists_check_tablet_jurado_ok_1", sql`check_tablet_jurado_ok IN (0, 1)`),
  check("ck_preflight_checklists_check_ensaio_5_armadas_ok_1", sql`check_ensaio_5_armadas_ok IN (0, 1)`),
  check("ck_preflight_checklists_check_contingencia_pdf_ok_1", sql`check_contingencia_pdf_ok IN (0, 1)`),
  check("ck_preflight_checklists_aprovado_1", sql`aprovado IN (0, 1)`),
]);

export const canchas = sqliteTable("canchas", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id, { onDelete: "cascade" }),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id, { onDelete: "cascade" }),
  nome: text("nome").notNull(),
  codigo: text("codigo").notNull(),
  volta_ativa_id: text("volta_ativa_id"),
  ativa: integer("ativa").notNull().default(1),
  created_at: text("created_at").notNull(),
}, (t) => [
  check("ck_canchas_ativa_1", sql`ativa IN (0, 1)`),
  unique("uq_canchas_rodeio_id_codigo").on(t.rodeio_id, t.codigo),
]);

export const modalidades = sqliteTable("modalidades", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id, { onDelete: "cascade" }),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id, { onDelete: "cascade" }),
  cancha_padrao_id: text("cancha_padrao_id").references((): AnySQLiteColumn => canchas.id),
  nome: text("nome").notNull(),
  tipo_motor: text("tipo_motor").notNull(),
  modo_avaliacao: text("modo_avaliacao").notNull().default("ACUMULATIVO_FORCAS"),
  tamanho_equipe: integer("tamanho_equipe").notNull().default(1),
  valor_online_centavos: integer("valor_online_centavos").notNull().default(0),
  valor_balcao_centavos: integer("valor_balcao_centavos").notNull().default(0),
  valor_recompra_centavos: integer("valor_recompra_centavos"),
  permite_recompra: integer("permite_recompra").notNull().default(0),
  max_recompras: integer("max_recompras").notNull().default(0),
  permite_inscricao_porteira_aberta: integer("permite_inscricao_porteira_aberta").notNull().default(1),
  intervalo_minimo_descanso: integer("intervalo_minimo_descanso").notNull().default(8),
  porteira_fechada_em: text("porteira_fechada_em"),
  ordem_exibicao: integer("ordem_exibicao").notNull().default(0),
  config_regras_json: text("config_regras_json").notNull(),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
  // Migração 0016: lotes de preço da internet, em ordem de data. Nulo é preço único.
  lotes_json: text("lotes_json"),
}, (t) => [
  check("ck_modalidades_tipo_motor_1", sql`tipo_motor IN ('TIRO_DE_LACO', 'VACA_PARADA', 'GINETEADA', 'REDEAS', 'PALETEADA', 'TEMPO_DESTREZA')`),
  check("ck_modalidades_modo_avaliacao_1", sql`modo_avaliacao IN ('ACUMULATIVO_FORCAS', 'ELIMINACAO_DIRETA')`),
  check("ck_modalidades_tamanho_equipe_1", sql`tamanho_equipe BETWEEN 1 AND 10`),
  check("ck_modalidades_valor_online_centavos_1", sql`valor_online_centavos IS NULL OR typeof(valor_online_centavos) = 'integer'`),
  check("ck_modalidades_valor_balcao_centavos_1", sql`valor_balcao_centavos IS NULL OR typeof(valor_balcao_centavos) = 'integer'`),
  check("ck_modalidades_valor_recompra_centavos_1", sql`valor_recompra_centavos IS NULL OR typeof(valor_recompra_centavos) = 'integer'`),
  check("ck_modalidades_permite_recompra_1", sql`permite_recompra IN (0, 1)`),
  check("ck_modalidades_permite_inscricao_porteira_aberta_1", sql`permite_inscricao_porteira_aberta IN (0, 1)`),
]);

export const categorias = sqliteTable("categorias", {
  id: text("id").primaryKey().notNull(),
  modalidade_id: text("modalidade_id").notNull().references((): AnySQLiteColumn => modalidades.id, { onDelete: "cascade" }),
  nome: text("nome").notNull(),
  idade_min: integer("idade_min"),
  idade_max: integer("idade_max"),
  genero: text("genero"),
  exige_responsavel_menor: integer("exige_responsavel_menor").notNull().default(0),
  distancia_raia_metros: real("distancia_raia_metros"),
  valor_override_centavos: integer("valor_override_centavos"),
}, (t) => [
  check("ck_categorias_genero_1", sql`genero IN ('M', 'F')`),
  check("ck_categorias_exige_responsavel_menor_1", sql`exige_responsavel_menor IN (0, 1)`),
  check("ck_categorias_valor_override_centavos_1", sql`valor_override_centavos IS NULL OR typeof(valor_override_centavos) = 'integer'`),
]);

export const pre_inscricoes_fila = sqliteTable("pre_inscricoes_fila", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id, { onDelete: "cascade" }),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id, { onDelete: "cascade" }),
  modalidade_id: text("modalidade_id").notNull().references((): AnySQLiteColumn => modalidades.id, { onDelete: "cascade" }),
  categoria_id: text("categoria_id").references((): AnySQLiteColumn => categorias.id),
  codigo_curto: text("codigo_curto").notNull(),
  payload_membros_json: text("payload_membros_json").notNull(),
  status: text("status").notNull().default("AGUARDANDO_BALCAO"),
  inscricao_gerada_id: text("inscricao_gerada_id"),
  expira_em: text("expira_em").notNull(),
  created_at: text("created_at").notNull(),
  // As colunas abaixo entraram na migração 0004; o ALTER TABLE as põe no fim, e o esquema precisa seguir a mesma ordem.
  // Preenchida somente quando o código curto é de recompra: aponta a inscrição eliminada que volta à prova.
  inscricao_origem_id: text("inscricao_origem_id").references((): AnySQLiteColumn => inscricoes.id),
  termo_aceite_versao: text("termo_aceite_versao"),
  termo_aceite_em: text("termo_aceite_em"),
  termo_aceite_ip: text("termo_aceite_ip"),
}, (t) => [
  check("ck_pre_inscricoes_fila_codigo_curto_1", sql`length(codigo_curto) = 4 AND codigo_curto NOT GLOB '*[^A-HJ-NP-Z2-9]*'`),
  check("ck_pre_inscricoes_fila_status_1", sql`status IN ('AGUARDANDO_BALCAO', 'RESGATADA', 'EXPIRADA', 'CANCELADA')`),
  unique("uq_pre_inscricoes_fila_rodeio_id_codigo_curto").on(t.rodeio_id, t.codigo_curto),
  index("idx_prefila_codigo").on(t.rodeio_id, t.codigo_curto),
]);

export const inscricoes = sqliteTable("inscricoes", {
  id: text("id").primaryKey().notNull(),
  client_mutation_id: text("client_mutation_id").notNull().unique(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id, { onDelete: "cascade" }),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id, { onDelete: "cascade" }),
  modalidade_id: text("modalidade_id").notNull().references((): AnySQLiteColumn => modalidades.id, { onDelete: "cascade" }),
  categoria_id: text("categoria_id").references((): AnySQLiteColumn => categorias.id),
  codigo_formacao: text("codigo_formacao").notNull(),
  nome_equipe: text("nome_equipe"),
  entidade_representada_id: text("entidade_representada_id").references((): AnySQLiteColumn => entidades_tradicionalistas.id),
  is_recompra: integer("is_recompra").notNull().default(0),
  inscricao_origem_id: text("inscricao_origem_id").references((): AnySQLiteColumn => inscricoes.id),
  modo_turbo: integer("modo_turbo").notNull().default(0),
  status_pagamento: text("status_pagamento").notNull().default("PENDENTE"),
  valor_devido_centavos: integer("valor_devido_centavos").notNull(),
  valor_pago_centavos: integer("valor_pago_centavos").notNull().default(0),
  forca_atribuida: text("forca_atribuida"),
  eliminado: integer("eliminado").notNull().default(0),
  termo_aceite_versao: text("termo_aceite_versao"),
  termo_aceite_em: text("termo_aceite_em"),
  termo_aceite_ip: text("termo_aceite_ip"),
  check_in_cancha_em: text("check_in_cancha_em"),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
}, (t) => [
  check("ck_inscricoes_client_mutation_id_1", sql`length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*'`),
  check("ck_inscricoes_is_recompra_1", sql`is_recompra IN (0, 1)`),
  check("ck_inscricoes_modo_turbo_1", sql`modo_turbo IN (0, 1)`),
  check("ck_inscricoes_status_pagamento_1", sql`status_pagamento IN ('PENDENTE', 'PAGO', 'PARCIAL', 'CANCELADO', 'ESTORNADO', 'CONVERTIDO_CREDITO')`),
  check("ck_inscricoes_valor_devido_centavos_1", sql`valor_devido_centavos IS NULL OR typeof(valor_devido_centavos) = 'integer'`),
  check("ck_inscricoes_valor_pago_centavos_1", sql`valor_pago_centavos IS NULL OR typeof(valor_pago_centavos) = 'integer'`),
  check("ck_inscricoes_eliminado_1", sql`eliminado IN (0, 1)`),
  unique("uq_inscricoes_modalidade_id_codigo_formacao").on(t.modalidade_id, t.codigo_formacao),
]);

export const inscricao_membros = sqliteTable("inscricao_membros", {
  id: text("id").primaryKey().notNull(),
  inscricao_id: text("inscricao_id").notNull().references((): AnySQLiteColumn => inscricoes.id, { onDelete: "cascade" }),
  competidor_id: text("competidor_id").notNull().references((): AnySQLiteColumn => competidores.id),
  ordem_na_equipe: integer("ordem_na_equipe").notNull().default(1),
  nome_cavalo_opcional: text("nome_cavalo_opcional"),
  chave_cavalo_compartilhado: text("chave_cavalo_compartilhado"),
}, (t) => [
  unique("uq_inscricao_membros_inscricao_id_competidor_id").on(t.inscricao_id, t.competidor_id),
  index("idx_membros_competidor").on(t.competidor_id),
  index("idx_membros_cavalo_comp").on(t.chave_cavalo_compartilhado),
]);

export const voltas_baterias = sqliteTable("voltas_baterias", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id, { onDelete: "cascade" }),
  modalidade_id: text("modalidade_id").notNull().references((): AnySQLiteColumn => modalidades.id, { onDelete: "cascade" }),
  cancha_id: text("cancha_id").notNull().references((): AnySQLiteColumn => canchas.id),
  numero_volta: integer("numero_volta").notNull(),
  fase: text("fase").notNull().default("CLASSIFICATORIA"),
  forca: text("forca"),
  comprimento_raia_metros: real("comprimento_raia_metros"),
  status: text("status").notNull().default("PENDENTE"),
  encerrado_por_acordo_racha: integer("encerrado_por_acordo_racha").notNull().default(0),
  seed_sorteio: integer("seed_sorteio").notNull().default(1),
  iniciada_em: text("iniciada_em"),
  encerrada_em: text("encerrada_em"),
  homologada_por: text("homologada_por").references((): AnySQLiteColumn => usuarios.id),
  homologada_por_pin_em: text("homologada_por_pin_em"),
  created_at: text("created_at").notNull(),
}, (t) => [
  check("ck_voltas_baterias_fase_1", sql`fase IN ('CLASSIFICATORIA', 'FORCA_FINAL', 'MATA_MATA', 'DESEMPATE')`),
  check("ck_voltas_baterias_status_1", sql`status IN ('PENDENTE', 'EM_ANDAMENTO', 'PAUSADA', 'ENCERRADA', 'HOMOLOGADA')`),
  check("ck_voltas_baterias_encerrado_por_acordo_racha_1", sql`encerrado_por_acordo_racha IN (0, 1)`),
]);

export const ordem_chamada = sqliteTable("ordem_chamada", {
  id: text("id").primaryKey().notNull(),
  volta_id: text("volta_id").notNull().references((): AnySQLiteColumn => voltas_baterias.id, { onDelete: "cascade" }),
  inscricao_id: text("inscricao_id").notNull().references((): AnySQLiteColumn => inscricoes.id, { onDelete: "cascade" }),
  posicao: integer("posicao").notNull(),
  status: text("status").notNull().default("AGUARDANDO"),
  ordem_membro_atual: integer("ordem_membro_atual").notNull().default(1),
  competidor_atual_id: text("competidor_atual_id").references((): AnySQLiteColumn => competidores.id),
  inserido_porteira_aberta: integer("inserido_porteira_aberta").notNull().default(0),
  chamado_em: text("chamado_em"),
  concluido_em: text("concluido_em"),
}, (t) => [
  check("ck_ordem_chamada_status_1", sql`status IN ('AGUARDANDO', 'NA_BRETE', 'CONCLUIDO', 'PULADO')`),
  check("ck_ordem_chamada_inserido_porteira_aberta_1", sql`inserido_porteira_aberta IN (0, 1)`),
  unique("uq_ordem_chamada_volta_id_inscricao_id").on(t.volta_id, t.inscricao_id),
  unique("uq_ordem_chamada_volta_id_posicao").on(t.volta_id, t.posicao),
  index("idx_ordem_volta_pos").on(t.volta_id, t.posicao),
]);

export const julgamentos = sqliteTable("julgamentos", {
  id: text("id").primaryKey().notNull(),
  client_mutation_id: text("client_mutation_id").notNull().unique(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id, { onDelete: "cascade" }),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id, { onDelete: "cascade" }),
  cancha_id: text("cancha_id").notNull().references((): AnySQLiteColumn => canchas.id),
  volta_id: text("volta_id").notNull().references((): AnySQLiteColumn => voltas_baterias.id, { onDelete: "cascade" }),
  inscricao_id: text("inscricao_id").notNull().references((): AnySQLiteColumn => inscricoes.id, { onDelete: "cascade" }),
  competidor_id: text("competidor_id").notNull().references((): AnySQLiteColumn => competidores.id),
  numero_tentativa: integer("numero_tentativa").notNull().default(1),
  resultado_binario: text("resultado_binario"),
  notas_payload_json: text("notas_payload_json"),
  nota_calculada: real("nota_calculada"),
  tempo_bruto_ms: integer("tempo_bruto_ms"),
  penalidade_ms: integer("penalidade_ms").default(0),
  tempo_liquido_ms: integer("tempo_liquido_ms"),
  desclassificado: integer("desclassificado").notNull().default(0),
  observacao: text("observacao"),
  is_superseded: integer("is_superseded").notNull().default(0),
  superseded_by: text("superseded_by").references((): AnySQLiteColumn => julgamentos.id),
  conflict_review_required: integer("conflict_review_required").notNull().default(0),
  juiz_id: text("juiz_id").references((): AnySQLiteColumn => usuarios.id),
  device_id: text("device_id").notNull(),
  hub_event_seq: integer("hub_event_seq"),
  occurred_at: text("occurred_at").notNull(),
  synced_at: text("synced_at"),
  created_at: text("created_at").notNull(),
}, (t) => [
  check("ck_julgamentos_client_mutation_id_1", sql`length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*'`),
  check("ck_julgamentos_resultado_binario_1", sql`resultado_binario IN ('POSITIVA', 'NEGATIVA', 'REPETICAO', 'FALTA', 'WO')`),
  check("ck_julgamentos_desclassificado_1", sql`desclassificado IN (0, 1)`),
  check("ck_julgamentos_is_superseded_1", sql`is_superseded IN (0, 1)`),
  check("ck_julgamentos_conflict_review_required_1", sql`conflict_review_required IN (0, 1)`),
  index("idx_julgamentos_ativos").on(t.volta_id, t.inscricao_id, t.is_superseded),
  uniqueIndex("uq_julgamento_tentativa_ativa").on(t.volta_id, t.inscricao_id, t.competidor_id, t.numero_tentativa).where(sql`is_superseded = 0`),
]);

export const premiacoes_homologadas = sqliteTable("premiacoes_homologadas", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id, { onDelete: "cascade" }),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id, { onDelete: "cascade" }),
  modalidade_id: text("modalidade_id").notNull().references((): AnySQLiteColumn => modalidades.id, { onDelete: "cascade" }),
  forca: text("forca"),
  inscricao_id: text("inscricao_id").notNull().references((): AnySQLiteColumn => inscricoes.id),
  colocacao: integer("colocacao").notNull(),
  por_acordo_racha: integer("por_acordo_racha").notNull().default(0),
  valor_premio_centavos: integer("valor_premio_centavos").notNull().default(0),
  homologado_por: text("homologado_por").notNull().references((): AnySQLiteColumn => usuarios.id),
  homologado_por_pin_em: text("homologado_por_pin_em").notNull(),
  pago: integer("pago").notNull().default(0),
  pago_em: text("pago_em"),
  recibo_codigo: text("recibo_codigo").unique(),
  created_at: text("created_at").notNull(),
}, (t) => [
  check("ck_premiacoes_homologadas_por_acordo_racha_1", sql`por_acordo_racha IN (0, 1)`),
  check("ck_premiacoes_homologadas_valor_premio_centavos_1", sql`valor_premio_centavos IS NULL OR typeof(valor_premio_centavos) = 'integer'`),
  check("ck_premiacoes_homologadas_pago_1", sql`pago IN (0, 1)`),
  uniqueIndex("uq_premiacao_inscricao").on(t.inscricao_id),
]);

export const sessoes_caixa = sqliteTable("sessoes_caixa", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id, { onDelete: "cascade" }),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id, { onDelete: "cascade" }),
  operador_id: text("operador_id").notNull().references((): AnySQLiteColumn => usuarios.id),
  saldo_inicial_centavos: integer("saldo_inicial_centavos").notNull().default(0),
  saldo_declarado_fechamento_centavos: integer("saldo_declarado_fechamento_centavos"),
  aberto_em: text("aberto_em").notNull(),
  fechado_em: text("fechado_em"),
}, (t) => [
  check("ck_sessoes_caixa_saldo_inicial_centavos_1", sql`saldo_inicial_centavos IS NULL OR typeof(saldo_inicial_centavos) = 'integer'`),
  check("ck_sessoes_caixa_saldo_declarado_fechamento_centavos_1", sql`saldo_declarado_fechamento_centavos IS NULL OR typeof(saldo_declarado_fechamento_centavos) = 'integer'`),
]);

export const transacoes_financeiras = sqliteTable("transacoes_financeiras", {
  id: text("id").primaryKey().notNull(),
  client_mutation_id: text("client_mutation_id").notNull().unique(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id, { onDelete: "cascade" }),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id, { onDelete: "cascade" }),
  inscricao_id: text("inscricao_id").references((): AnySQLiteColumn => inscricoes.id),
  sessao_caixa_id: text("sessao_caixa_id").references((): AnySQLiteColumn => sessoes_caixa.id),
  tipo: text("tipo").notNull(),
  origem: text("origem").notNull(),
  metodo: text("metodo").notNull(),
  valor_bruto_centavos: integer("valor_bruto_centavos").notNull(),
  taxa_plataforma_centavos: integer("taxa_plataforma_centavos").notNull().default(0),
  taxa_gateway_centavos: integer("taxa_gateway_centavos").notNull().default(0),
  valor_liquido_ctg_centavos: integer("valor_liquido_ctg_centavos").notNull(),
  gateway_payment_id: text("gateway_payment_id").unique(),
  status: text("status").notNull().default("PENDENTE"),
  operador_id: text("operador_id").references((): AnySQLiteColumn => usuarios.id),
  created_at: text("created_at").notNull(),
  // Migração 0016: a inscrição paga em partes tem uma transação por parte. Nulas quando a cobrança é uma só.
  parcela_numero: integer("parcela_numero"),
  parcela_total: integer("parcela_total"),
  // Quando o provedor liberou o dinheiro do cartão ao CTG; antes disso a transação está paga, mas o valor ainda vai cair.
  disponivel_em: text("disponivel_em"),
  // Migração 0017: quanto o provedor já devolveu de um pagamento que continua pago. O estorno inteiro muda o status.
  estornado_centavos: integer("estornado_centavos").notNull().default(0),
  // Quanto dessa devolução saiu da parte da entidade; o resto saiu da plataforma ou do provedor.
  estornado_entidade_centavos: integer("estornado_entidade_centavos").notNull().default(0),
}, (t) => [
  check("ck_transacoes_financeiras_client_mutation_id_1", sql`length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*'`),
  check("ck_transacoes_financeiras_tipo_1", sql`tipo IN ('INSCRICAO', 'RECOMPRA', 'PREMIO_PAGO', 'PATROCINIO', 'ESTORNO', 'CREDITO_CHUVA')`),
  check("ck_transacoes_financeiras_origem_1", sql`origem IN ('ONLINE', 'SECRETARIA')`),
  check("ck_transacoes_financeiras_metodo_1", sql`metodo IN ('PIX', 'CARTAO_CREDITO', 'CARTAO_DEBITO', 'DINHEIRO', 'CREDITO')`),
  check("ck_transacoes_financeiras_valor_bruto_centavos_1", sql`valor_bruto_centavos IS NULL OR typeof(valor_bruto_centavos) = 'integer'`),
  check("ck_transacoes_financeiras_taxa_plataforma_centavos_1", sql`taxa_plataforma_centavos IS NULL OR typeof(taxa_plataforma_centavos) = 'integer'`),
  check("ck_transacoes_financeiras_taxa_gateway_centavos_1", sql`taxa_gateway_centavos IS NULL OR typeof(taxa_gateway_centavos) = 'integer'`),
  check("ck_transacoes_financeiras_valor_liquido_ctg_centavos_1", sql`valor_liquido_ctg_centavos IS NULL OR typeof(valor_liquido_ctg_centavos) = 'integer'`),
  check("ck_transacoes_financeiras_status_1", sql`status IN ('PENDENTE', 'PAGO', 'PARCIAL', 'CANCELADO', 'ESTORNADO', 'CONVERTIDO_CREDITO')`),
]);

export const patrocinadores_midia = sqliteTable("patrocinadores_midia", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id, { onDelete: "cascade" }),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id, { onDelete: "cascade" }),
  nome_empresa: text("nome_empresa").notNull(),
  cota: text("cota").notNull().default("APOIO"),
  logo_url: text("logo_url").notNull(),
  banner_telao_url: text("banner_telao_url"),
  peso_rotacao: integer("peso_rotacao").notNull().default(1),
  exibir_telao: integer("exibir_telao").notNull().default(1),
  exibir_overlay: integer("exibir_overlay").notNull().default(1),
  exibir_mobile: integer("exibir_mobile").notNull().default(1),
  valor_cota_centavos: integer("valor_cota_centavos").notNull().default(0),
  ativo: integer("ativo").notNull().default(1),
}, (t) => [
  check("ck_patrocinadores_midia_cota_1", sql`cota IN ('MASTER', 'OURO', 'PRATA', 'APOIO')`),
  check("ck_patrocinadores_midia_exibir_telao_1", sql`exibir_telao IN (0, 1)`),
  check("ck_patrocinadores_midia_exibir_overlay_1", sql`exibir_overlay IN (0, 1)`),
  check("ck_patrocinadores_midia_exibir_mobile_1", sql`exibir_mobile IN (0, 1)`),
  check("ck_patrocinadores_midia_valor_cota_centavos_1", sql`valor_cota_centavos IS NULL OR typeof(valor_cota_centavos) = 'integer'`),
  check("ck_patrocinadores_midia_ativo_1", sql`ativo IN (0, 1)`),
]);

export const audit_logs = sqliteTable("audit_logs", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id, { onDelete: "cascade" }),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id, { onDelete: "cascade" }),
  entidade_alvo: text("entidade_alvo").notNull(),
  registro_id: text("registro_id").notNull(),
  acao: text("acao").notNull(),
  usuario_id: text("usuario_id").notNull().references((): AnySQLiteColumn => usuarios.id),
  pin_verificado: integer("pin_verificado").notNull().default(0),
  valor_anterior_json: text("valor_anterior_json"),
  valor_novo_json: text("valor_novo_json"),
  motivo: text("motivo").notNull(),
  device_id: text("device_id"),
  created_at: text("created_at").notNull(),
}, (t) => [
  index("idx_audit_logs_registro").on(t.registro_id, t.acao),
  check("ck_audit_logs_pin_verificado_1", sql`pin_verificado IN (0, 1)`),
]);

export const local_event_store = sqliteTable("local_event_store", {
  seq: integer("seq").primaryKey({ autoIncrement: true }),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  device_id: text("device_id").notNull(),
  actor_user_id: text("actor_user_id").notNull().references((): AnySQLiteColumn => usuarios.id),
  client_mutation_id: text("client_mutation_id").notNull().unique(),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id),
  cancha_id: text("cancha_id").references((): AnySQLiteColumn => canchas.id),
  event_type: text("event_type").notNull(),
  payload_json: text("payload_json").notNull(),
  sync_status: text("sync_status").notNull().default("PENDING"),
  attempts: integer("attempts").notNull().default(0),
  last_error: text("last_error"),
  occurred_at: text("occurred_at").notNull(),
  sent_at: text("sent_at"),
}, (t) => [
  check("ck_local_event_store_client_mutation_id_1", sql`length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*'`),
  check("ck_local_event_store_sync_status_1", sql`sync_status IN ('PENDING', 'SENT', 'FAILED')`),
]);

export const hub_sync_receipts = sqliteTable("hub_sync_receipts", {
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  client_mutation_id: text("client_mutation_id").primaryKey().notNull(),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id, { onDelete: "cascade" }),
  hub_seq: integer("hub_seq").notNull(),
  event_type: text("event_type").notNull(),
  received_at: text("received_at").notNull(),
}, (t) => [
  check("ck_hub_sync_receipts_client_mutation_id_1", sql`length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*'`),
]);

export const hub_authorities = sqliteTable("hub_authorities", {
  rodeio_id: text("rodeio_id").primaryKey().notNull().references((): AnySQLiteColumn => rodeios.id),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  device_id: text("device_id").notNull(),
  claimed_at: text("claimed_at").notNull(),
});

// Material de recuperação: a carga que o Hub recebeu ao assumir o rodeio e os eventos como ele mandou. Com os dois, outro computador chega ao mesmo banco.
// São cópias com dados pessoais, e por isso saem quando o rodeio termina. O histórico protegido continua nos recibos, na auditoria e nas tabelas de cada assunto.
export const hub_cargas = sqliteTable("hub_cargas", {
  rodeio_id: text("rodeio_id").primaryKey().notNull().references((): AnySQLiteColumn => rodeios.id),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  device_id: text("device_id").notNull(),
  snapshot_json: text("snapshot_json").notNull(),
  gerada_em: text("gerada_em").notNull(),
});

export const hub_eventos = sqliteTable("hub_eventos", {
  client_mutation_id: text("client_mutation_id").primaryKey().notNull().references((): AnySQLiteColumn => hub_sync_receipts.client_mutation_id),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id),
  hub_seq: integer("hub_seq").notNull(),
  evento_json: text("evento_json").notNull(),
}, (t) => [unique("uq_hub_eventos_rodeio_id_hub_seq").on(t.rodeio_id, t.hub_seq)]);

// Troca do computador do parque. Existe igual na nuvem e no Hub novo; o Hub antigo guarda a sua quando descobre que foi trocado, por isso a auditoria não é chave estrangeira.
export const hub_substituicoes = sqliteTable("hub_substituicoes", {
  device_novo: text("device_novo").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id),
  device_anterior: text("device_anterior").notNull(),
  // Último registro do Hub antigo que chegou à nuvem. O novo continua daqui.
  ultima_seq: integer("ultima_seq").notNull(),
  // Os códigos SEC- do Hub novo começam depois deste número, para não repetir um comprovante impresso que não chegou à nuvem.
  piso_codigo: integer("piso_codigo").notNull(),
  audit_log_id: text("audit_log_id").notNull().unique(),
  criado_em: text("criado_em").notNull(),
}, (t) => [
  check("ck_hub_substituicoes_distintos", sql`device_novo <> device_anterior`),
  check("ck_hub_substituicoes_numeros", sql`ultima_seq >= 0 AND piso_codigo >= 0`),
  unique("uq_hub_substituicoes_rodeio_id_device_anterior").on(t.rodeio_id, t.device_anterior),
]);

export const homologacao_pin = sqliteTable("homologacao_pin", {
  id: text("id").primaryKey().notNull(),
  client_mutation_id: text("client_mutation_id").notNull().unique(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id),
  volta_id: text("volta_id").references((): AnySQLiteColumn => voltas_baterias.id),
  usuario_id: text("usuario_id").notNull().references((): AnySQLiteColumn => usuarios.id),
  audit_log_id: text("audit_log_id").notNull().unique().references((): AnySQLiteColumn => audit_logs.id),
  acao: text("acao").notNull(),
  verificado_em: text("verificado_em").notNull(),
}, (t) => [
  check("ck_homologacao_pin_client_mutation_id_1", sql`length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*'`),
  check("ck_homologacao_pin_acao_1", sql`acao IN ('HOMOLOGAR_VOLTA', 'ACORDO_RACHA', 'REVISAR_JULGAMENTO', 'OVERRIDE_PREFLIGHT', 'CONVERTER_CREDITOS')`),
]);

export const mutation_receipts = sqliteTable("mutation_receipts", {
  client_mutation_id: text("client_mutation_id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  request_hash: text("request_hash").notNull(),
  result_json: text("result_json").notNull(),
  created_at: text("created_at").notNull(),
}, (t) => [
  check("ck_mutation_receipts_client_mutation_id_1", sql`length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*'`),
]);

// Recibo local de efeito físico: não é fila de sincronização nem contém dados de participantes.
export const preflight_impressoes = sqliteTable("preflight_impressoes", {
  client_mutation_id: text("client_mutation_id").primaryKey().notNull(),
  rodeio_id: text("rodeio_id").notNull(),
  device_id: text("device_id").notNull(),
  request_hash: text("request_hash").notNull(),
  referencia: text("referencia").notNull().unique(),
  status: text("status").notNull().default("EM_ENVIO"),
  criado_em: text("criado_em").notNull(),
  atualizado_em: text("atualizado_em").notNull(),
}, () => [
  check("ck_preflight_impressoes_status", sql`status IN ('EM_ENVIO', 'ENVIADO', 'PREVIA', 'INCERTO')`),
  check("ck_preflight_impressoes_mutation_id", sql`length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*'`),
]);

// No Hub: cada papel mandado à impressora, com quem mandou. Gravado antes do envio, para uma queda no meio não virar cópia repetida.
export const impressoes = sqliteTable("impressoes", {
  client_mutation_id: text("client_mutation_id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id),
  usuario_id: text("usuario_id").notNull().references((): AnySQLiteColumn => usuarios.id),
  device_id: text("device_id").notNull(),
  tipo: text("tipo").notNull(),
  // A inscrição, a premiação ou o turno de caixa impresso, conforme o tipo.
  registro_id: text("registro_id").notNull(),
  request_hash: text("request_hash").notNull(),
  status: text("status").notNull().default("EM_ENVIO"),
  criado_em: text("criado_em").notNull(),
  atualizado_em: text("atualizado_em").notNull(),
}, (t) => [
  check("ck_impressoes_tipo", sql`tipo IN ('INSCRICAO', 'PREMIACAO', 'TURNO_CAIXA')`),
  check("ck_impressoes_status", sql`status IN ('EM_ENVIO', 'ENVIADO', 'PREVIA', 'INCERTO')`),
  check("ck_impressoes_mutation_id", sql`length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*'`),
  index("idx_impressoes_registro").on(t.registro_id, t.criado_em),
]);

// Pedido de cobrança ao provedor: a transação financeira nasce antes da chamada externa, que pode falhar ou ser repetida.
export const cobrancas_online = sqliteTable("cobrancas_online", {
  transacao_id: text("transacao_id").primaryKey().notNull().references((): AnySQLiteColumn => transacoes_financeiras.id),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id),
  inscricao_id: text("inscricao_id").notNull().references((): AnySQLiteColumn => inscricoes.id),
  provider: text("provider").notNull(),
  status: text("status").notNull().default("CRIANDO"),
  pix_copia_e_cola: text("pix_copia_e_cola"),
  url_pagamento: text("url_pagamento"),
  vence_em: text("vence_em").notNull(),
  tentativas: integer("tentativas").notNull().default(0),
  reservada_ate: text("reservada_ate"),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
  // Migração 0016: como a inscrição foi dividida.
  forma: text("forma").notNull().default("UNICA"),
  // Última consulta ao provedor que terminou sem nada em aberto por lá. A vencida só deixa de ser conferida depois dela.
  conferida_em: text("conferida_em"),
}, (t) => [
  check("ck_cobrancas_online_provider", sql`provider IN ('SANDBOX', 'ASAAS', 'MERCADO_PAGO')`),
  check("ck_cobrancas_online_status", sql`status IN ('CRIANDO', 'ABERTA', 'FALHOU', 'ENCERRADA')`),
  index("idx_cobrancas_online_rodeio").on(t.rodeio_id, t.status),
]);

// Diário dos avisos do provedor de pagamento: cada evento entra uma única vez e nunca é alterado.
export const webhooks_gateway = sqliteTable("webhooks_gateway", {
  id: text("id").primaryKey().notNull(),
  provider: text("provider").notNull(),
  evento_id: text("evento_id").notNull(),
  tipo: text("tipo").notNull(),
  gateway_payment_id: text("gateway_payment_id"),
  transacao_id: text("transacao_id").references((): AnySQLiteColumn => transacoes_financeiras.id),
  tenant_id: text("tenant_id").references((): AnySQLiteColumn => tenants.id),
  rodeio_id: text("rodeio_id").references((): AnySQLiteColumn => rodeios.id),
  valor_centavos: integer("valor_centavos"),
  liquido_centavos: integer("liquido_centavos"),
  situacao: text("situacao").notNull(),
  detalhe: text("detalhe").notNull(),
  recebido_em: text("recebido_em").notNull(),
  // Preenchida quando o aviso fala da conta de recebimento ou da cobrança de teste dela, e não de uma inscrição.
  conta_id: text("conta_id").references((): AnySQLiteColumn => contas_recebimento.id),
}, (t) => [
  check("ck_webhooks_gateway_provider", sql`provider IN ('SANDBOX', 'ASAAS', 'MERCADO_PAGO')`),
  check("ck_webhooks_gateway_situacao", sql`situacao IN ('APLICADO', 'AGUARDANDO_HUB', 'IGNORADO', 'CONFERIR', 'DESCONHECIDO')`),
  unique("uq_webhooks_gateway_provider_evento").on(t.provider, t.evento_id),
  index("idx_webhooks_gateway_rodeio").on(t.rodeio_id, t.situacao),
  index("idx_webhooks_gateway_transacao").on(t.transacao_id),
]);

// Conta da entidade no provedor de pagamento, para onde vai a parte dela de cada inscrição. Trocar de conta aposenta a linha antiga e abre outra.
// No Asaas, a chave de acesso à conta nunca é guardada. No Mercado Pago, a autorização do patrão fica cifrada em `credenciais_recebimento`. Nunca ficam aqui o endereço, o telefone e o faturamento que o provedor pede para abrir.
export const contas_recebimento = sqliteTable("contas_recebimento", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  provider: text("provider").notNull(),
  origem: text("origem").notNull(),
  pedido: text("pedido").notNull(),
  tentativas: integer("tentativas").notNull().default(0),
  reservada_ate: text("reservada_ate"),
  conta_externa_id: text("conta_externa_id"),
  carteira: text("carteira"),
  email: text("email"),
  situacao: text("situacao").notNull().default("PENDENTE"),
  dados_comerciais: text("dados_comerciais"),
  conta_bancaria: text("conta_bancaria"),
  documentos: text("documentos"),
  confirmacao_anual: text("confirmacao_anual"),
  encerra_em: text("encerra_em"),
  // Horário do provedor no último aviso aplicado: aviso mais antigo não desfaz um mais novo.
  avisada_em: text("avisada_em"),
  vigente: integer("vigente").notNull().default(1),
  criada_por: text("criada_por").notNull().references((): AnySQLiteColumn => usuarios.id),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
}, (t) => [
  check("ck_contas_recebimento_provider", sql`provider IN ('ASAAS', 'MERCADO_PAGO') AND (provider = 'MERCADO_PAGO') = (origem = 'AUTORIZADA')`),
  check("ck_contas_recebimento_origem", sql`origem IN ('ABERTA', 'ENCONTRADA', 'INFORMADA', 'AUTORIZADA')`),
  check("ck_contas_recebimento_pedido", sql`pedido IN ('CRIANDO', 'FALHOU', 'PRONTA') AND (pedido = 'PRONTA') = (carteira IS NOT NULL) AND (pedido = 'CRIANDO' OR reservada_ate IS NULL)`),
  check("ck_contas_recebimento_externa", sql`conta_externa_id IS NULL OR (origem <> 'INFORMADA' AND pedido = 'PRONTA')`),
  check("ck_contas_recebimento_situacao", sql`situacao IN ('PENDENTE', 'EM_ANALISE', 'APROVADA', 'RECUSADA', 'ENCERRADA')`),
  check("ck_contas_recebimento_partes", sql`(dados_comerciais IS NULL OR dados_comerciais IN ('PENDENTE', 'EM_ANALISE', 'APROVADA', 'RECUSADA')) AND (conta_bancaria IS NULL OR conta_bancaria IN ('PENDENTE', 'EM_ANALISE', 'APROVADA', 'RECUSADA')) AND (documentos IS NULL OR documentos IN ('PENDENTE', 'EM_ANALISE', 'APROVADA', 'RECUSADA'))`),
  check("ck_contas_recebimento_confirmacao", sql`confirmacao_anual IS NULL OR confirmacao_anual IN ('VENCENDO', 'VENCIDA')`),
  check("ck_contas_recebimento_vigente", sql`vigente IN (0, 1)`),
  uniqueIndex("uq_contas_recebimento_vigente").on(t.tenant_id).where(sql`vigente = 1`),
  uniqueIndex("uq_contas_recebimento_carteira").on(t.provider, t.carteira).where(sql`vigente = 1 AND carteira IS NOT NULL`),
]);

// Pedido do patrão para ligar a conta do CTG no Mercado Pago: vale uma vez e por poucos minutos, só para quem começou.
export const autorizacoes_recebimento = sqliteTable("autorizacoes_recebimento", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  criada_por: text("criada_por").notNull().references((): AnySQLiteColumn => usuarios.id),
  motivo: text("motivo"),
  expira_em: text("expira_em").notNull(),
  usada_em: text("usada_em"),
  created_at: text("created_at").notNull(),
}, (t) => [
  index("idx_autorizacoes_recebimento_tenant").on(t.tenant_id, t.created_at),
]);

// Autorização que o CTG deu no Mercado Pago, cifrada com uma senha que só existe na configuração da nuvem. Nunca sai daqui para o Hub nem para as telas.
export const credenciais_recebimento = sqliteTable("credenciais_recebimento", {
  conta_id: text("conta_id").primaryKey().notNull().references((): AnySQLiteColumn => contas_recebimento.id),
  acesso_cifrado: text("acesso_cifrado").notNull(),
  renovacao_cifrada: text("renovacao_cifrada").notNull(),
  expira_em: text("expira_em").notNull(),
  // RECONECTAR: o provedor não aceita mais a autorização e o patrão precisa ligar a conta de novo.
  situacao: text("situacao").notNull().default("VALIDA"),
  reservada_ate: text("reservada_ate"),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
}, () => [
  check("ck_credenciais_recebimento_situacao", sql`situacao IN ('VALIDA', 'RECONECTAR')`),
]);

// Pix de valor baixo, pago pelo próprio CTG, para provar que o dinheiro chega na conta dele. Não é inscrição e não entra no fechamento de rodeio nenhum.
export const cobrancas_teste = sqliteTable("cobrancas_teste", {
  id: text("id").primaryKey().notNull(),
  conta_id: text("conta_id").notNull().references((): AnySQLiteColumn => contas_recebimento.id),
  status: text("status").notNull().default("CRIANDO"),
  tentativas: integer("tentativas").notNull().default(0),
  reservada_ate: text("reservada_ate"),
  valor_centavos: integer("valor_centavos").notNull(),
  repasse_centavos: integer("repasse_centavos").notNull(),
  liquido_centavos: integer("liquido_centavos"),
  gateway_payment_id: text("gateway_payment_id"),
  pix_copia_e_cola: text("pix_copia_e_cola"),
  vence_em: text("vence_em").notNull(),
  paga_em: text("paga_em"),
  repasse: text("repasse"),
  criada_por: text("criada_por").notNull().references((): AnySQLiteColumn => usuarios.id),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
  conferida_em: text("conferida_em"),
}, (t) => [
  check("ck_cobrancas_teste_status", sql`status IN ('CRIANDO', 'FALHOU', 'ABERTA', 'PAGA', 'CANCELADA') AND (status = 'PAGA') = (paga_em IS NOT NULL)`),
  check("ck_cobrancas_teste_valores", sql`typeof(valor_centavos) = 'integer' AND typeof(repasse_centavos) = 'integer' AND repasse_centavos > 0 AND repasse_centavos <= valor_centavos`),
  check("ck_cobrancas_teste_repasse", sql`repasse IS NULL OR repasse IN ('FEITO', 'RECUSADO')`),
  uniqueIndex("uq_cobrancas_teste_pagamento").on(t.gateway_payment_id),
  index("idx_cobrancas_teste_conta").on(t.conta_id, t.created_at),
]);

// Dois Hubs podem cadastrar a mesma pessoa sem se enxergar. A nuvem mantém um único cadastro por CPF e guarda de qual identificador do Hub ele veio.
export const competidores_vinculos_hub = sqliteTable("competidores_vinculos_hub", {
  competidor_hub_id: text("competidor_hub_id").primaryKey().notNull(),
  competidor_id: text("competidor_id").notNull().references((): AnySQLiteColumn => competidores.id),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  criado_em: text("criado_em").notNull(),
}, (t) => [
  check("ck_competidores_vinculos_hub_distintos", sql`competidor_hub_id <> competidor_id`),
  index("idx_competidores_vinculos_hub_competidor").on(t.competidor_id),
]);

// Diário do que nasce na nuvem depois que o Hub assumiu o rodeio: códigos de pré-fila e dinheiro recebido online. O Hub lê em sequência, a partir do último número que já aplicou.
export const entradas_hub = sqliteTable("entradas_hub", {
  seq: integer("seq").primaryKey({ autoIncrement: true }),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  rodeio_id: text("rodeio_id").notNull().references((): AnySQLiteColumn => rodeios.id),
  tipo: text("tipo").notNull(),
  // PRE_FILA aponta a pré-fila; PAGAMENTO aponta a inscrição cujos lançamentos online mudaram.
  registro_id: text("registro_id").notNull(),
  criado_em: text("criado_em").notNull(),
}, (t) => [
  check("ck_entradas_hub_tipo", sql`tipo IN ('PRE_FILA', 'PAGAMENTO')`),
  index("idx_entradas_hub_rodeio").on(t.rodeio_id, t.seq),
]);

// No Hub: até onde o diário da nuvem já foi aplicado. Voltar no diário é seguro, porque aplicar de novo não muda nada.
export const entradas_hub_cursores = sqliteTable("entradas_hub_cursores", {
  rodeio_id: text("rodeio_id").primaryKey().notNull().references((): AnySQLiteColumn => rodeios.id),
  seq: integer("seq").notNull(),
  atualizado_em: text("atualizado_em").notNull(),
});

// Link de uso único para a pessoa criar a própria senha. O código do link não fica no banco: é calculado a partir do identificador com o segredo do servidor.
export const links_acesso = sqliteTable("links_acesso", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  usuario_id: text("usuario_id").notNull().references((): AnySQLiteColumn => usuarios.id),
  tipo: text("tipo").notNull(),
  // Nulo quando a própria pessoa pediu ou quando o link saiu da linha de comando.
  criado_por: text("criado_por").references((): AnySQLiteColumn => usuarios.id),
  expira_em: text("expira_em").notNull(),
  usado_em: text("usado_em"),
  cancelado_em: text("cancelado_em"),
  created_at: text("created_at").notNull(),
}, (t) => [
  check("ck_links_acesso_tipo", sql`tipo IN ('CONVITE', 'REDEFINIR_SENHA')`),
  check("ck_links_acesso_validade", sql`expira_em > created_at`),
  check("ck_links_acesso_desfecho", sql`usado_em IS NULL OR cancelado_em IS NULL`),
  index("idx_links_acesso_usuario").on(t.usuario_id, t.usado_em),
]);

// Auditoria do que acontece com a entidade fora de um rodeio: cadastro, acesso das pessoas e conta de recebimento.
export const auditoria_entidades = sqliteTable("auditoria_entidades", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  origem: text("origem").notNull(),
  // Nulo quando ninguém com sessão aberta fez a mudança: linha de comando, aviso do provedor ou a própria pessoa pelo link.
  usuario_id: text("usuario_id").references((): AnySQLiteColumn => usuarios.id),
  entidade_alvo: text("entidade_alvo").notNull(),
  registro_id: text("registro_id").notNull(),
  acao: text("acao").notNull(),
  valor_anterior_json: text("valor_anterior_json"),
  valor_novo_json: text("valor_novo_json"),
  motivo: text("motivo").notNull(),
  created_at: text("created_at").notNull(),
}, (t) => [
  check("ck_auditoria_entidades_origem", sql`origem IN ('ADMINISTRACAO', 'ENTIDADE', 'PROPRIA_PESSOA', 'COMANDO', 'PROVEDOR')`),
  check("ck_auditoria_entidades_autor", sql`(origem IN ('ADMINISTRACAO', 'ENTIDADE')) = (usuario_id IS NOT NULL)`),
  index("idx_auditoria_entidades_tenant").on(t.tenant_id, t.created_at),
]);

// Entidade ligada ao CTG correspondente no GestãoCTG. Os laçadores só vêm depois que o patrão autoriza, e a busca roda fora do pedido dele.
export const ligacoes_gestaoctg = sqliteTable("ligacoes_gestaoctg", {
  tenant_id: text("tenant_id").primaryKey().notNull().references((): AnySQLiteColumn => tenants.id),
  ctg_id: text("ctg_id").notNull().unique("uq_ligacoes_gestaoctg_ctg"),
  ctg_nome: text("ctg_nome").notNull(),
  ligado_por: text("ligado_por").notNull().references((): AnySQLiteColumn => usuarios.id),
  ligado_em: text("ligado_em").notNull(),
  lacadores_autorizado_por: text("lacadores_autorizado_por").references((): AnySQLiteColumn => usuarios.id),
  lacadores_autorizado_em: text("lacadores_autorizado_em"),
  lacadores_pedido_em: text("lacadores_pedido_em"),
  // Início da última busca, com ou sem sucesso. Anterior ao pedido: ainda falta buscar.
  lacadores_tentado_em: text("lacadores_tentado_em"),
  // Última busca que chegou inteira.
  lacadores_em: text("lacadores_em"),
  lacadores_total: integer("lacadores_total").notNull().default(0),
  lacadores_sem_cpf: integer("lacadores_sem_cpf").notNull().default(0),
  lacadores_falha: text("lacadores_falha"),
  // Quantos o GestãoCTG contou e não enviou por falta de maioridade confirmada. Quem preenche é a secretaria.
  lacadores_sem_maioridade: integer("lacadores_sem_maioridade").notNull().default(0),
  // Desde quando o GestãoCTG recusa a consulta por falta da autorização do patrão do lado de lá. Com ela preenchida não há cópia nenhuma, e quem garante é o gatilho.
  lacadores_recusado_em: text("lacadores_recusado_em"),
}, () => [
  check("ck_ligacoes_gestaoctg_autorizacao", sql`(lacadores_autorizado_por IS NULL) = (lacadores_autorizado_em IS NULL) AND (lacadores_autorizado_em IS NULL) = (lacadores_pedido_em IS NULL)`),
  check("ck_ligacoes_gestaoctg_sem_autorizacao", sql`lacadores_autorizado_em IS NOT NULL OR (lacadores_tentado_em IS NULL AND lacadores_em IS NULL AND lacadores_total = 0 AND lacadores_sem_cpf = 0 AND lacadores_falha IS NULL)`),
  check("ck_ligacoes_gestaoctg_contagem", sql`lacadores_total >= 0 AND lacadores_sem_cpf >= 0`),
]);

// Cópia do quadro social para o balcão completar o cadastro. É refeita a cada busca e apagada quando o patrão retira: não é cadastro deste sistema.
export const lacadores_entidade = sqliteTable("lacadores_entidade", {
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  cpf: text("cpf").notNull(),
  nome: text("nome").notNull(),
  data_nascimento: text("data_nascimento"),
  genero: text("genero"),
}, (t) => [
  primaryKey({ name: "pk_lacadores_entidade", columns: [t.tenant_id, t.cpf] }),
  check("ck_lacadores_entidade_cpf", sql`length(cpf) = 11 AND cpf NOT GLOB '*[^0-9]*'`),
  check("ck_lacadores_entidade_genero", sql`genero IS NULL OR genero IN ('M', 'F')`),
]);

// Pedido de instalação do computador do parque. O código que se digita na máquina não fica no banco: sai do identificador com o segredo do servidor, e aqui fica só a impressão dele, para achar o pedido.
export const codigos_instalacao = sqliteTable("codigos_instalacao", {
  id: text("id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  nome: text("nome").notNull(),
  // A identidade nasce com o pedido. Numa troca, é a mesma que a direção já registrou para o computador que vai entrar.
  device_id: text("device_id").notNull(),
  codigo_hash: text("codigo_hash").notNull().unique("uq_codigos_instalacao_codigo"),
  criado_por: text("criado_por").notNull().references((): AnySQLiteColumn => usuarios.id),
  expira_em: text("expira_em").notNull(),
  usado_em: text("usado_em"),
  cancelado_em: text("cancelado_em"),
  created_at: text("created_at").notNull(),
}, (t) => [
  check("ck_codigos_instalacao_validade", sql`expira_em > created_at`),
  check("ck_codigos_instalacao_desfecho", sql`usado_em IS NULL OR cancelado_em IS NULL`),
  uniqueIndex("uq_codigos_instalacao_device").on(t.device_id).where(sql`cancelado_em IS NULL`),
  index("idx_codigos_instalacao_tenant").on(t.tenant_id, t.created_at),
]);

// Computador que se instalou com um código. A senha dele com a nuvem é calculada, nunca gravada, e deixa de valer quando a direção o retira.
export const computadores_parque = sqliteTable("computadores_parque", {
  device_id: text("device_id").primaryKey().notNull(),
  tenant_id: text("tenant_id").notNull().references((): AnySQLiteColumn => tenants.id),
  codigo_id: text("codigo_id").notNull().unique("uq_computadores_parque_codigo").references((): AnySQLiteColumn => codigos_instalacao.id),
  nome: text("nome").notNull(),
  maquina: text("maquina").notNull(),
  versao: text("versao").notNull(),
  // Endereço dele na rede do parque e a parte pública do certificado que os aparelhos precisam aceitar.
  endereco: text("endereco"),
  certificado_pem: text("certificado_pem"),
  conferencia_json: text("conferencia_json"),
  conferido_em: text("conferido_em"),
  instalado_em: text("instalado_em").notNull(),
  retirado_em: text("retirado_em"),
  retirado_por: text("retirado_por").references((): AnySQLiteColumn => usuarios.id),
}, (t) => [
  check("ck_computadores_parque_retirada", sql`(retirado_em IS NULL) = (retirado_por IS NULL)`),
  check("ck_computadores_parque_conferencia", sql`(conferencia_json IS NULL) = (conferido_em IS NULL)`),
  check("ck_computadores_parque_endereco", sql`endereco IS NULL OR endereco GLOB 'https://[0-9]*'`),
  index("idx_computadores_parque_tenant").on(t.tenant_id, t.instalado_em),
]);

export const prefila_balcao = sqliteView("prefila_balcao").as((qb) => qb.select().from(pre_inscricoes_fila));
export const sync_outbox = sqliteView("sync_outbox").as((qb) => qb.select().from(local_event_store));
