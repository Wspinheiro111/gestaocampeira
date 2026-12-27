CREATE TABLE tenants (
  id TEXT NOT NULL PRIMARY KEY,
  nome_entidade TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  cnpj TEXT, 
  regiao_tradicionalista TEXT,
  cidade TEXT NOT NULL,
  uf TEXT NOT NULL CHECK (length(uf) = 2),
  modelo_cobranca_padrao TEXT NOT NULL DEFAULT 'SPLIT_COM_PISO'
    CHECK (modelo_cobranca_padrao IN ('SPLIT_COM_PISO', 'PACOTE_EVENTO', 'CORTESIA')),
  piso_minimo_rodeio_centavos INTEGER NOT NULL DEFAULT 40000 CHECK (piso_minimo_rodeio_centavos IS NULL OR typeof(piso_minimo_rodeio_centavos) = 'integer'),
  gateway_provider TEXT NOT NULL DEFAULT 'SANDBOX',
  gateway_subaccount_id TEXT,
  kyc_subconta_aprovado INTEGER NOT NULL DEFAULT 0 CHECK (kyc_subconta_aprovado IN (0, 1)),
  taxa_split_padrao_bps INTEGER NOT NULL DEFAULT 400,
  repassar_taxa_competidor INTEGER NOT NULL DEFAULT 1 CHECK (repassar_taxa_competidor IN (0, 1)),
  webhook_erp_url TEXT,
  ativo INTEGER NOT NULL DEFAULT 1 CHECK (ativo IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE usuarios (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  email TEXT,
  pin_cancha_hash TEXT, 
  password_hash TEXT,
  role TEXT NOT NULL CHECK (role IN (
    'SUPER_ADMIN', 'PATRAO', 'DIRETOR_CAMPEIRO', 'TESOUREIRO',
    'SECRETARIA', 'JUIZ_CHEFE', 'JUIZ', 'NARRADOR', 'MIDIA'
  )),
  ativo INTEGER NOT NULL DEFAULT 1 CHECK (ativo IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, email)
);
--> statement-breakpoint
CREATE TABLE entidades_tradicionalistas (
  id TEXT NOT NULL PRIMARY KEY,
  nome TEXT NOT NULL,
  tipo TEXT NOT NULL DEFAULT 'CTG' CHECK (tipo IN ('CTG', 'PIQUETE', 'CABANA', 'DTG', 'PTG')),
  cidade TEXT NOT NULL,
  uf TEXT NOT NULL CHECK (length(uf) = 2),
  regiao_tradicionalista TEXT,
  created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE competidores (
  id TEXT NOT NULL PRIMARY KEY,
  cpf TEXT NOT NULL UNIQUE, 
  nome TEXT NOT NULL,
  apelido_cancha TEXT,
  data_nascimento TEXT,     
  genero TEXT CHECK (genero IN ('M', 'F')),
  cartao_tradicionalista TEXT,
  entidade_padrao_id TEXT REFERENCES entidades_tradicionalistas(id),
  telefone_whatsapp TEXT,
  cadastro_simplificado_turbo INTEGER NOT NULL DEFAULT 0 CHECK (cadastro_simplificado_turbo IN (0, 1)),

  
  responsavel_legal_nome TEXT,
  responsavel_legal_cpf TEXT,
  responsavel_legal_telefone TEXT,
  consentimento_lgpd_em TEXT,
  consentimento_lgpd_versao TEXT,
  mascarar_nome_publico INTEGER NOT NULL DEFAULT 0 CHECK (mascarar_nome_publico IN (0, 1)), 

  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX idx_competidores_nome ON competidores(nome);
--> statement-breakpoint
CREATE TABLE creditos_competidores (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  competidor_id TEXT NOT NULL REFERENCES competidores(id),
  rodeio_origem_id TEXT NOT NULL,
  valor_centavos INTEGER NOT NULL CHECK (typeof(valor_centavos) = 'integer' AND valor_centavos > 0),
  utilizado INTEGER NOT NULL DEFAULT 0 CHECK (utilizado IN (0, 1)),
  utilizado_inscricao_id TEXT,
  motivo TEXT NOT NULL DEFAULT 'Adiamento/Cancelamento por condições climáticas',
  created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE rodeios (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  local_parque TEXT NOT NULL,
  cidade TEXT NOT NULL,
  uf TEXT NOT NULL CHECK (length(uf) = 2),
  data_inicio TEXT NOT NULL, 
  data_fim TEXT NOT NULL,    
  regulamento_base TEXT NOT NULL DEFAULT 'MTG_RS',
  modelo_cobranca TEXT NOT NULL DEFAULT 'SPLIT_COM_PISO'
    CHECK (modelo_cobranca IN ('SPLIT_COM_PISO', 'PACOTE_EVENTO', 'CORTESIA')),
  piso_minimo_centavos INTEGER NOT NULL DEFAULT 40000 CHECK (piso_minimo_centavos IS NULL OR typeof(piso_minimo_centavos) = 'integer'),

  
  aceitar_cartao_online INTEGER NOT NULL DEFAULT 1 CHECK (aceitar_cartao_online IN (0, 1)),
  cartao_cutoff_dias_antes INTEGER NOT NULL DEFAULT 5, 
  antecipacao_cartao_ativa INTEGER NOT NULL DEFAULT 1 CHECK (antecipacao_cartao_ativa IN (0, 1)),

  
  preflight_aprovado_em TEXT,
  preflight_aprovado_por TEXT REFERENCES usuarios(id),

  status TEXT NOT NULL DEFAULT 'RASCUNHO'
    CHECK (status IN ('RASCUNHO', 'INSCRICOES_ABERTAS', 'EM_ANDAMENTO', 'ENCERRADO', 'CANCELADO_CHUVA', 'ARQUIVADO')),
  config_midia_json TEXT NOT NULL DEFAULT '{"intervaloRotacaoSegundos":10,"broadcastDelayMs":1500,"mostrarPatrocinadoresOverlay":true}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE preflight_checklists (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL UNIQUE REFERENCES rodeios(id) ON DELETE CASCADE,
  check_banco_wal_ok INTEGER NOT NULL DEFAULT 0 CHECK (check_banco_wal_ok IN (0, 1)),
  check_https_lan_ok INTEGER NOT NULL DEFAULT 0 CHECK (check_https_lan_ok IN (0, 1)),
  check_impressora_ok INTEGER NOT NULL DEFAULT 0 CHECK (check_impressora_ok IN (0, 1)),
  check_tablet_jurado_ok INTEGER NOT NULL DEFAULT 0 CHECK (check_tablet_jurado_ok IN (0, 1)),
  check_ensaio_5_armadas_ok INTEGER NOT NULL DEFAULT 0 CHECK (check_ensaio_5_armadas_ok IN (0, 1)),
  check_contingencia_pdf_ok INTEGER NOT NULL DEFAULT 0 CHECK (check_contingencia_pdf_ok IN (0, 1)),
  detalhes_diagnostico_json TEXT NOT NULL DEFAULT '{}',
  executado_por TEXT REFERENCES usuarios(id),
  executado_em TEXT NOT NULL,
  aprovado INTEGER NOT NULL DEFAULT 0 CHECK (aprovado IN (0, 1))
);
--> statement-breakpoint
CREATE TABLE canchas (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  codigo TEXT NOT NULL, 
  volta_ativa_id TEXT,
  ativa INTEGER NOT NULL DEFAULT 1 CHECK (ativa IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (rodeio_id, codigo)
);
--> statement-breakpoint
CREATE TABLE modalidades (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  cancha_padrao_id TEXT REFERENCES canchas(id),
  nome TEXT NOT NULL,
  tipo_motor TEXT NOT NULL CHECK (tipo_motor IN ('TIRO_DE_LACO', 'VACA_PARADA', 'GINETEADA', 'REDEAS', 'PALETEADA', 'TEMPO_DESTREZA')),
  modo_avaliacao TEXT NOT NULL DEFAULT 'ACUMULATIVO_FORCAS'
    CHECK (modo_avaliacao IN ('ACUMULATIVO_FORCAS', 'ELIMINACAO_DIRETA')),
  tamanho_equipe INTEGER NOT NULL DEFAULT 1 CHECK (tamanho_equipe BETWEEN 1 AND 10),
  valor_online_centavos INTEGER NOT NULL DEFAULT 0 CHECK (valor_online_centavos IS NULL OR typeof(valor_online_centavos) = 'integer'),
  valor_balcao_centavos INTEGER NOT NULL DEFAULT 0 CHECK (valor_balcao_centavos IS NULL OR typeof(valor_balcao_centavos) = 'integer'),
  valor_recompra_centavos INTEGER CHECK (valor_recompra_centavos IS NULL OR typeof(valor_recompra_centavos) = 'integer'),
  permite_recompra INTEGER NOT NULL DEFAULT 0 CHECK (permite_recompra IN (0, 1)),
  max_recompras INTEGER NOT NULL DEFAULT 0,
  permite_inscricao_porteira_aberta INTEGER NOT NULL DEFAULT 1 CHECK (permite_inscricao_porteira_aberta IN (0, 1)),
  intervalo_minimo_descanso INTEGER NOT NULL DEFAULT 8,
  porteira_fechada_em TEXT,
  ordem_exibicao INTEGER NOT NULL DEFAULT 0,
  config_regras_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE categorias (
  id TEXT NOT NULL PRIMARY KEY,
  modalidade_id TEXT NOT NULL REFERENCES modalidades(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  idade_min INTEGER,
  idade_max INTEGER,
  genero TEXT CHECK (genero IN ('M', 'F')),
  exige_responsavel_menor INTEGER NOT NULL DEFAULT 0 CHECK (exige_responsavel_menor IN (0, 1)),
  distancia_raia_metros REAL,
  valor_override_centavos INTEGER CHECK (valor_override_centavos IS NULL OR typeof(valor_override_centavos) = 'integer')
);
--> statement-breakpoint
CREATE TABLE pre_inscricoes_fila (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  modalidade_id TEXT NOT NULL REFERENCES modalidades(id) ON DELETE CASCADE,
  categoria_id TEXT REFERENCES categorias(id),
  codigo_curto TEXT NOT NULL CHECK (length(codigo_curto) = 4 AND codigo_curto NOT GLOB '*[^A-HJ-NP-Z2-9]*'), 
  payload_membros_json TEXT NOT NULL, 
  status TEXT NOT NULL DEFAULT 'AGUARDANDO_BALCAO'
    CHECK (status IN ('AGUARDANDO_BALCAO', 'RESGATADA', 'EXPIRADA', 'CANCELADA')),
  inscricao_gerada_id TEXT,
  expira_em TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (rodeio_id, codigo_curto)
);
--> statement-breakpoint
CREATE INDEX idx_prefila_codigo ON pre_inscricoes_fila(rodeio_id, codigo_curto);
--> statement-breakpoint
CREATE TABLE inscricoes (
  id TEXT NOT NULL PRIMARY KEY,
  client_mutation_id TEXT NOT NULL UNIQUE CHECK (length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*'),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  modalidade_id TEXT NOT NULL REFERENCES modalidades(id) ON DELETE CASCADE,
  categoria_id TEXT REFERENCES categorias(id),
  codigo_formacao TEXT NOT NULL, 
  nome_equipe TEXT,
  entidade_representada_id TEXT REFERENCES entidades_tradicionalistas(id),
  is_recompra INTEGER NOT NULL DEFAULT 0 CHECK (is_recompra IN (0, 1)),
  inscricao_origem_id TEXT REFERENCES inscricoes(id),
  modo_turbo INTEGER NOT NULL DEFAULT 0 CHECK (modo_turbo IN (0, 1)),
  status_pagamento TEXT NOT NULL DEFAULT 'PENDENTE'
    CHECK (status_pagamento IN ('PENDENTE', 'PAGO', 'PARCIAL', 'CANCELADO', 'ESTORNADO', 'CONVERTIDO_CREDITO')),
  valor_devido_centavos INTEGER NOT NULL CHECK (valor_devido_centavos IS NULL OR typeof(valor_devido_centavos) = 'integer'),
  valor_pago_centavos INTEGER NOT NULL DEFAULT 0 CHECK (valor_pago_centavos IS NULL OR typeof(valor_pago_centavos) = 'integer'),
  forca_atribuida TEXT,
  eliminado INTEGER NOT NULL DEFAULT 0 CHECK (eliminado IN (0, 1)),

  
  termo_aceite_versao TEXT,
  termo_aceite_em TEXT,
  termo_aceite_ip TEXT,
  check_in_cancha_em TEXT,

  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (modalidade_id, codigo_formacao)
);
--> statement-breakpoint
CREATE TABLE inscricao_membros (
  id TEXT NOT NULL PRIMARY KEY,
  inscricao_id TEXT NOT NULL REFERENCES inscricoes(id) ON DELETE CASCADE,
  competidor_id TEXT NOT NULL REFERENCES competidores(id),
  ordem_na_equipe INTEGER NOT NULL DEFAULT 1,
  nome_cavalo_opcional TEXT,
  chave_cavalo_compartilhado TEXT, 
  UNIQUE (inscricao_id, competidor_id)
);
--> statement-breakpoint
CREATE INDEX idx_membros_competidor ON inscricao_membros(competidor_id);
--> statement-breakpoint
CREATE INDEX idx_membros_cavalo_comp ON inscricao_membros(chave_cavalo_compartilhado);
--> statement-breakpoint
CREATE TABLE voltas_baterias (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  modalidade_id TEXT NOT NULL REFERENCES modalidades(id) ON DELETE CASCADE,
  cancha_id TEXT NOT NULL REFERENCES canchas(id),
  numero_volta INTEGER NOT NULL,
  fase TEXT NOT NULL DEFAULT 'CLASSIFICATORIA'
    CHECK (fase IN ('CLASSIFICATORIA', 'FORCA_FINAL', 'MATA_MATA', 'DESEMPATE')),
  forca TEXT,
  comprimento_raia_metros REAL,
  status TEXT NOT NULL DEFAULT 'PENDENTE'
    CHECK (status IN ('PENDENTE', 'EM_ANDAMENTO', 'PAUSADA', 'ENCERRADA', 'HOMOLOGADA')),
  encerrado_por_acordo_racha INTEGER NOT NULL DEFAULT 0 CHECK (encerrado_por_acordo_racha IN (0, 1)),
  seed_sorteio INTEGER NOT NULL DEFAULT 1,
  iniciada_em TEXT,
  encerrada_em TEXT,
  homologada_por TEXT REFERENCES usuarios(id),
  homologada_por_pin_em TEXT, 
  created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE ordem_chamada (
  id TEXT NOT NULL PRIMARY KEY,
  volta_id TEXT NOT NULL REFERENCES voltas_baterias(id) ON DELETE CASCADE,
  inscricao_id TEXT NOT NULL REFERENCES inscricoes(id) ON DELETE CASCADE,
  posicao INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'AGUARDANDO'
    CHECK (status IN ('AGUARDANDO', 'NA_BRETE', 'CONCLUIDO', 'PULADO')),
  ordem_membro_atual INTEGER NOT NULL DEFAULT 1,
  competidor_atual_id TEXT REFERENCES competidores(id),
  inserido_porteira_aberta INTEGER NOT NULL DEFAULT 0 CHECK (inserido_porteira_aberta IN (0, 1)),
  chamado_em TEXT,
  concluido_em TEXT,
  UNIQUE (volta_id, inscricao_id),
  UNIQUE (volta_id, posicao)
);
--> statement-breakpoint
CREATE INDEX idx_ordem_volta_pos ON ordem_chamada(volta_id, posicao);
--> statement-breakpoint
CREATE TABLE julgamentos (
  id TEXT NOT NULL PRIMARY KEY,
  client_mutation_id TEXT NOT NULL UNIQUE CHECK (length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*'),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  cancha_id TEXT NOT NULL REFERENCES canchas(id),
  volta_id TEXT NOT NULL REFERENCES voltas_baterias(id) ON DELETE CASCADE,
  inscricao_id TEXT NOT NULL REFERENCES inscricoes(id) ON DELETE CASCADE,
  competidor_id TEXT NOT NULL REFERENCES competidores(id),
  numero_tentativa INTEGER NOT NULL DEFAULT 1,

  resultado_binario TEXT CHECK (resultado_binario IN ('POSITIVA', 'NEGATIVA', 'REPETICAO', 'FALTA', 'WO')),
  notas_payload_json TEXT,
  nota_calculada REAL,
  tempo_bruto_ms INTEGER,
  penalidade_ms INTEGER DEFAULT 0,
  tempo_liquido_ms INTEGER,

  desclassificado INTEGER NOT NULL DEFAULT 0 CHECK (desclassificado IN (0, 1)),
  observacao TEXT,

  is_superseded INTEGER NOT NULL DEFAULT 0 CHECK (is_superseded IN (0, 1)),
  superseded_by TEXT REFERENCES julgamentos(id),
  conflict_review_required INTEGER NOT NULL DEFAULT 0 CHECK (conflict_review_required IN (0, 1)),

  juiz_id TEXT REFERENCES usuarios(id),
  device_id TEXT NOT NULL,
  hub_event_seq INTEGER,
  occurred_at TEXT NOT NULL,
  synced_at TEXT,
  created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX idx_julgamentos_ativos ON julgamentos(volta_id, inscricao_id, is_superseded);
--> statement-breakpoint
CREATE TABLE premiacoes_homologadas (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  modalidade_id TEXT NOT NULL REFERENCES modalidades(id) ON DELETE CASCADE,
  forca TEXT,
  inscricao_id TEXT NOT NULL REFERENCES inscricoes(id),
  colocacao INTEGER NOT NULL,
  por_acordo_racha INTEGER NOT NULL DEFAULT 0 CHECK (por_acordo_racha IN (0, 1)),
  valor_premio_centavos INTEGER NOT NULL DEFAULT 0 CHECK (valor_premio_centavos IS NULL OR typeof(valor_premio_centavos) = 'integer'),
  homologado_por TEXT NOT NULL REFERENCES usuarios(id),
  homologado_por_pin_em TEXT NOT NULL,
  pago INTEGER NOT NULL DEFAULT 0 CHECK (pago IN (0, 1)),
  pago_em TEXT,
  recibo_codigo TEXT UNIQUE,
  created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE sessoes_caixa (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  operador_id TEXT NOT NULL REFERENCES usuarios(id),
  saldo_inicial_centavos INTEGER NOT NULL DEFAULT 0 CHECK (saldo_inicial_centavos IS NULL OR typeof(saldo_inicial_centavos) = 'integer'),
  saldo_declarado_fechamento_centavos INTEGER CHECK (saldo_declarado_fechamento_centavos IS NULL OR typeof(saldo_declarado_fechamento_centavos) = 'integer'),
  aberto_em TEXT NOT NULL,
  fechado_em TEXT
);
--> statement-breakpoint
CREATE TABLE transacoes_financeiras (
  id TEXT NOT NULL PRIMARY KEY,
  client_mutation_id TEXT NOT NULL UNIQUE CHECK (length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*'),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  inscricao_id TEXT REFERENCES inscricoes(id),
  sessao_caixa_id TEXT REFERENCES sessoes_caixa(id),
  tipo TEXT NOT NULL CHECK (tipo IN ('INSCRICAO', 'RECOMPRA', 'PREMIO_PAGO', 'PATROCINIO', 'ESTORNO', 'CREDITO_CHUVA')),
  origem TEXT NOT NULL CHECK (origem IN ('ONLINE', 'SECRETARIA')),
  metodo TEXT NOT NULL CHECK (metodo IN ('PIX', 'CARTAO_CREDITO', 'CARTAO_DEBITO', 'DINHEIRO', 'CREDITO')),
  valor_bruto_centavos INTEGER NOT NULL CHECK (valor_bruto_centavos IS NULL OR typeof(valor_bruto_centavos) = 'integer'),
  taxa_plataforma_centavos INTEGER NOT NULL DEFAULT 0 CHECK (taxa_plataforma_centavos IS NULL OR typeof(taxa_plataforma_centavos) = 'integer'),
  taxa_gateway_centavos INTEGER NOT NULL DEFAULT 0 CHECK (taxa_gateway_centavos IS NULL OR typeof(taxa_gateway_centavos) = 'integer'),
  valor_liquido_ctg_centavos INTEGER NOT NULL CHECK (valor_liquido_ctg_centavos IS NULL OR typeof(valor_liquido_ctg_centavos) = 'integer'),
  gateway_payment_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'PENDENTE'
    CHECK (status IN ('PENDENTE', 'PAGO', 'PARCIAL', 'CANCELADO', 'ESTORNADO', 'CONVERTIDO_CREDITO')),
  operador_id TEXT REFERENCES usuarios(id),
  created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE patrocinadores_midia (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  nome_empresa TEXT NOT NULL,
  cota TEXT NOT NULL DEFAULT 'APOIO' CHECK (cota IN ('MASTER', 'OURO', 'PRATA', 'APOIO')),
  logo_url TEXT NOT NULL,
  banner_telao_url TEXT,
  peso_rotacao INTEGER NOT NULL DEFAULT 1,
  exibir_telao INTEGER NOT NULL DEFAULT 1 CHECK (exibir_telao IN (0, 1)),
  exibir_overlay INTEGER NOT NULL DEFAULT 1 CHECK (exibir_overlay IN (0, 1)),
  exibir_mobile INTEGER NOT NULL DEFAULT 1 CHECK (exibir_mobile IN (0, 1)),
  valor_cota_centavos INTEGER NOT NULL DEFAULT 0 CHECK (valor_cota_centavos IS NULL OR typeof(valor_cota_centavos) = 'integer'),
  ativo INTEGER NOT NULL DEFAULT 1 CHECK (ativo IN (0, 1))
);
--> statement-breakpoint
CREATE TABLE audit_logs (
  id TEXT NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  entidade_alvo TEXT NOT NULL,
  registro_id TEXT NOT NULL,
  acao TEXT NOT NULL,
  usuario_id TEXT NOT NULL REFERENCES usuarios(id),
  pin_verificado INTEGER NOT NULL DEFAULT 0 CHECK (pin_verificado IN (0, 1)),
  valor_anterior_json TEXT,
  valor_novo_json TEXT,
  motivo TEXT NOT NULL,
  device_id TEXT,
  created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE local_event_store (
  seq INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  device_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL REFERENCES usuarios(id),
  client_mutation_id TEXT NOT NULL UNIQUE CHECK (length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*'),
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id),
  cancha_id TEXT REFERENCES canchas(id),
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  sync_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (sync_status IN ('PENDING', 'SENT', 'FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  occurred_at TEXT NOT NULL,
  sent_at TEXT
);
--> statement-breakpoint
CREATE TABLE hub_sync_receipts (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  client_mutation_id TEXT NOT NULL PRIMARY KEY CHECK (length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*'),
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  hub_seq INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  received_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE homologacao_pin (
  id TEXT NOT NULL PRIMARY KEY,
  client_mutation_id TEXT NOT NULL UNIQUE CHECK (length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*'),
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id),
  volta_id TEXT REFERENCES voltas_baterias(id),
  usuario_id TEXT NOT NULL REFERENCES usuarios(id),
  audit_log_id TEXT NOT NULL UNIQUE REFERENCES audit_logs(id),
  acao TEXT NOT NULL CHECK (acao IN ('HOMOLOGAR_VOLTA', 'ACORDO_RACHA', 'REVISAR_JULGAMENTO', 'OVERRIDE_PREFLIGHT', 'CONVERTER_CREDITOS')),
  verificado_em TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE mutation_receipts (
  client_mutation_id TEXT NOT NULL PRIMARY KEY CHECK (length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*'),
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  request_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
--> statement-breakpoint
CREATE VIEW prefila_balcao AS SELECT * FROM pre_inscricoes_fila;
--> statement-breakpoint
CREATE VIEW sync_outbox AS SELECT * FROM local_event_store;
--> statement-breakpoint
CREATE TRIGGER trg_julgamentos_no_delete BEFORE DELETE ON julgamentos BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusão física proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_inscricoes_no_delete BEFORE DELETE ON inscricoes BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusão física proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_transacoes_financeiras_no_delete BEFORE DELETE ON transacoes_financeiras BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusão física proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_audit_logs_no_delete BEFORE DELETE ON audit_logs BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusão física proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_homologacao_pin_no_delete BEFORE DELETE ON homologacao_pin BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusão física proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_local_event_store_no_delete BEFORE DELETE ON local_event_store BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusão física proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_hub_sync_receipts_no_delete BEFORE DELETE ON hub_sync_receipts BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusão física proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_mutation_receipts_no_delete BEFORE DELETE ON mutation_receipts BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusão física proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_audit_logs_no_update BEFORE UPDATE ON audit_logs BEGIN SELECT RAISE(ABORT, 'Registro imutável'); END;
--> statement-breakpoint
CREATE TRIGGER trg_homologacao_pin_no_update BEFORE UPDATE ON homologacao_pin BEGIN SELECT RAISE(ABORT, 'Registro imutável'); END;
--> statement-breakpoint
CREATE TRIGGER trg_hub_sync_receipts_no_update BEFORE UPDATE ON hub_sync_receipts BEGIN SELECT RAISE(ABORT, 'Registro imutável'); END;
--> statement-breakpoint
CREATE TRIGGER trg_mutation_receipts_no_update BEFORE UPDATE ON mutation_receipts BEGIN SELECT RAISE(ABORT, 'Registro imutável'); END;
--> statement-breakpoint
CREATE TRIGGER trg_julgamentos_immutable_payload BEFORE UPDATE ON julgamentos WHEN NEW.id IS NOT OLD.id OR NEW.client_mutation_id IS NOT OLD.client_mutation_id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.rodeio_id IS NOT OLD.rodeio_id OR NEW.cancha_id IS NOT OLD.cancha_id OR NEW.volta_id IS NOT OLD.volta_id OR NEW.inscricao_id IS NOT OLD.inscricao_id OR NEW.competidor_id IS NOT OLD.competidor_id OR NEW.numero_tentativa IS NOT OLD.numero_tentativa OR NEW.resultado_binario IS NOT OLD.resultado_binario OR NEW.notas_payload_json IS NOT OLD.notas_payload_json OR NEW.nota_calculada IS NOT OLD.nota_calculada OR NEW.tempo_bruto_ms IS NOT OLD.tempo_bruto_ms OR NEW.penalidade_ms IS NOT OLD.penalidade_ms OR NEW.tempo_liquido_ms IS NOT OLD.tempo_liquido_ms OR NEW.desclassificado IS NOT OLD.desclassificado OR NEW.observacao IS NOT OLD.observacao OR NEW.juiz_id IS NOT OLD.juiz_id OR NEW.device_id IS NOT OLD.device_id OR NEW.hub_event_seq IS NOT OLD.hub_event_seq OR NEW.occurred_at IS NOT OLD.occurred_at OR NEW.created_at IS NOT OLD.created_at BEGIN SELECT RAISE(ABORT, 'Conteúdo original imutável'); END;
--> statement-breakpoint
CREATE TRIGGER trg_local_event_store_immutable_payload BEFORE UPDATE ON local_event_store WHEN NEW.seq IS NOT OLD.seq OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.device_id IS NOT OLD.device_id OR NEW.actor_user_id IS NOT OLD.actor_user_id OR NEW.client_mutation_id IS NOT OLD.client_mutation_id OR NEW.rodeio_id IS NOT OLD.rodeio_id OR NEW.cancha_id IS NOT OLD.cancha_id OR NEW.event_type IS NOT OLD.event_type OR NEW.payload_json IS NOT OLD.payload_json OR NEW.occurred_at IS NOT OLD.occurred_at BEGIN SELECT RAISE(ABORT, 'Conteúdo original imutável'); END;
--> statement-breakpoint
CREATE TRIGGER trg_julgamentos_no_reactivate BEFORE UPDATE ON julgamentos WHEN OLD.is_superseded = 1 AND NEW.is_superseded = 0 BEGIN SELECT RAISE(ABORT, 'Julgamento substituído não pode ser reativado'); END;

--> statement-breakpoint
CREATE UNIQUE INDEX uq_julgamento_tentativa_ativa ON julgamentos(volta_id, inscricao_id, competidor_id, numero_tentativa) WHERE is_superseded = 0;
--> statement-breakpoint
CREATE TRIGGER trg_canchas_scope_insert BEFORE INSERT ON canchas WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_canchas_scope_update BEFORE UPDATE ON canchas WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_modalidades_scope_insert BEFORE INSERT ON modalidades WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) OR (NEW.cancha_padrao_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM canchas c WHERE c.id=NEW.cancha_padrao_id AND c.tenant_id=NEW.tenant_id AND c.rodeio_id=NEW.rodeio_id)) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_modalidades_scope_update BEFORE UPDATE ON modalidades WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) OR (NEW.cancha_padrao_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM canchas c WHERE c.id=NEW.cancha_padrao_id AND c.tenant_id=NEW.tenant_id AND c.rodeio_id=NEW.rodeio_id)) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_inscricoes_scope_insert BEFORE INSERT ON inscricoes WHEN NOT EXISTS (SELECT 1 FROM modalidades m WHERE m.id=NEW.modalidade_id AND m.tenant_id=NEW.tenant_id AND m.rodeio_id=NEW.rodeio_id) OR (NEW.categoria_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM categorias c WHERE c.id=NEW.categoria_id AND c.modalidade_id=NEW.modalidade_id)) OR (NEW.inscricao_origem_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inscricoes i WHERE i.id=NEW.inscricao_origem_id AND i.tenant_id=NEW.tenant_id AND i.rodeio_id=NEW.rodeio_id AND i.modalidade_id=NEW.modalidade_id)) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_inscricoes_scope_update BEFORE UPDATE ON inscricoes WHEN NOT EXISTS (SELECT 1 FROM modalidades m WHERE m.id=NEW.modalidade_id AND m.tenant_id=NEW.tenant_id AND m.rodeio_id=NEW.rodeio_id) OR (NEW.categoria_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM categorias c WHERE c.id=NEW.categoria_id AND c.modalidade_id=NEW.modalidade_id)) OR (NEW.inscricao_origem_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inscricoes i WHERE i.id=NEW.inscricao_origem_id AND i.tenant_id=NEW.tenant_id AND i.rodeio_id=NEW.rodeio_id AND i.modalidade_id=NEW.modalidade_id)) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_pre_inscricoes_fila_scope_insert BEFORE INSERT ON pre_inscricoes_fila WHEN NOT EXISTS (SELECT 1 FROM modalidades m WHERE m.id=NEW.modalidade_id AND m.tenant_id=NEW.tenant_id AND m.rodeio_id=NEW.rodeio_id) OR (NEW.categoria_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM categorias c WHERE c.id=NEW.categoria_id AND c.modalidade_id=NEW.modalidade_id)) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_pre_inscricoes_fila_scope_update BEFORE UPDATE ON pre_inscricoes_fila WHEN NOT EXISTS (SELECT 1 FROM modalidades m WHERE m.id=NEW.modalidade_id AND m.tenant_id=NEW.tenant_id AND m.rodeio_id=NEW.rodeio_id) OR (NEW.categoria_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM categorias c WHERE c.id=NEW.categoria_id AND c.modalidade_id=NEW.modalidade_id)) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_voltas_baterias_scope_insert BEFORE INSERT ON voltas_baterias WHEN NOT EXISTS (SELECT 1 FROM modalidades m JOIN canchas c ON c.rodeio_id=m.rodeio_id AND c.tenant_id=m.tenant_id WHERE m.id=NEW.modalidade_id AND c.id=NEW.cancha_id AND m.tenant_id=NEW.tenant_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_voltas_baterias_scope_update BEFORE UPDATE ON voltas_baterias WHEN NOT EXISTS (SELECT 1 FROM modalidades m JOIN canchas c ON c.rodeio_id=m.rodeio_id AND c.tenant_id=m.tenant_id WHERE m.id=NEW.modalidade_id AND c.id=NEW.cancha_id AND m.tenant_id=NEW.tenant_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_ordem_chamada_scope_insert BEFORE INSERT ON ordem_chamada WHEN NOT EXISTS (SELECT 1 FROM voltas_baterias v JOIN inscricoes i ON i.modalidade_id=v.modalidade_id AND i.tenant_id=v.tenant_id WHERE v.id=NEW.volta_id AND i.id=NEW.inscricao_id) OR (NEW.competidor_atual_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inscricao_membros im WHERE im.inscricao_id=NEW.inscricao_id AND im.competidor_id=NEW.competidor_atual_id AND im.ordem_na_equipe=NEW.ordem_membro_atual)) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_ordem_chamada_scope_update BEFORE UPDATE ON ordem_chamada WHEN NOT EXISTS (SELECT 1 FROM voltas_baterias v JOIN inscricoes i ON i.modalidade_id=v.modalidade_id AND i.tenant_id=v.tenant_id WHERE v.id=NEW.volta_id AND i.id=NEW.inscricao_id) OR (NEW.competidor_atual_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inscricao_membros im WHERE im.inscricao_id=NEW.inscricao_id AND im.competidor_id=NEW.competidor_atual_id AND im.ordem_na_equipe=NEW.ordem_membro_atual)) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_julgamentos_scope_insert BEFORE INSERT ON julgamentos WHEN NOT EXISTS (SELECT 1 FROM voltas_baterias v JOIN canchas c ON c.id=v.cancha_id JOIN inscricoes i ON i.modalidade_id=v.modalidade_id AND i.tenant_id=v.tenant_id JOIN inscricao_membros im ON im.inscricao_id=i.id WHERE v.id=NEW.volta_id AND c.id=NEW.cancha_id AND c.rodeio_id=NEW.rodeio_id AND v.tenant_id=NEW.tenant_id AND i.rodeio_id=NEW.rodeio_id AND i.id=NEW.inscricao_id AND im.competidor_id=NEW.competidor_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_julgamentos_scope_update BEFORE UPDATE ON julgamentos WHEN NOT EXISTS (SELECT 1 FROM voltas_baterias v JOIN canchas c ON c.id=v.cancha_id JOIN inscricoes i ON i.modalidade_id=v.modalidade_id AND i.tenant_id=v.tenant_id JOIN inscricao_membros im ON im.inscricao_id=i.id WHERE v.id=NEW.volta_id AND c.id=NEW.cancha_id AND c.rodeio_id=NEW.rodeio_id AND v.tenant_id=NEW.tenant_id AND i.rodeio_id=NEW.rodeio_id AND i.id=NEW.inscricao_id AND im.competidor_id=NEW.competidor_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_preflight_checklists_scope_insert BEFORE INSERT ON preflight_checklists WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_preflight_checklists_scope_update BEFORE UPDATE ON preflight_checklists WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_local_event_store_scope_insert BEFORE INSERT ON local_event_store WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) OR (NEW.cancha_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM canchas c WHERE c.id=NEW.cancha_id AND c.tenant_id=NEW.tenant_id AND c.rodeio_id=NEW.rodeio_id)) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_local_event_store_scope_update BEFORE UPDATE ON local_event_store WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) OR (NEW.cancha_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM canchas c WHERE c.id=NEW.cancha_id AND c.tenant_id=NEW.tenant_id AND c.rodeio_id=NEW.rodeio_id)) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_hub_sync_receipts_scope_insert BEFORE INSERT ON hub_sync_receipts WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_hub_sync_receipts_scope_update BEFORE UPDATE ON hub_sync_receipts WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_audit_logs_scope_insert BEFORE INSERT ON audit_logs WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_audit_logs_scope_update BEFORE UPDATE ON audit_logs WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_homologacao_pin_scope_insert BEFORE INSERT ON homologacao_pin WHEN NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.id=NEW.audit_log_id AND a.tenant_id=NEW.tenant_id AND a.rodeio_id=NEW.rodeio_id AND a.usuario_id=NEW.usuario_id AND a.pin_verificado=1) OR (NEW.volta_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM voltas_baterias v JOIN canchas c ON c.id=v.cancha_id WHERE v.id=NEW.volta_id AND v.tenant_id=NEW.tenant_id AND c.rodeio_id=NEW.rodeio_id)) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_homologacao_pin_scope_update BEFORE UPDATE ON homologacao_pin WHEN NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.id=NEW.audit_log_id AND a.tenant_id=NEW.tenant_id AND a.rodeio_id=NEW.rodeio_id AND a.usuario_id=NEW.usuario_id AND a.pin_verificado=1) OR (NEW.volta_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM voltas_baterias v JOIN canchas c ON c.id=v.cancha_id WHERE v.id=NEW.volta_id AND v.tenant_id=NEW.tenant_id AND c.rodeio_id=NEW.rodeio_id)) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_sessoes_caixa_scope_insert BEFORE INSERT ON sessoes_caixa WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_sessoes_caixa_scope_update BEFORE UPDATE ON sessoes_caixa WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_patrocinadores_midia_scope_insert BEFORE INSERT ON patrocinadores_midia WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_patrocinadores_midia_scope_update BEFORE UPDATE ON patrocinadores_midia WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_premiacoes_homologadas_scope_insert BEFORE INSERT ON premiacoes_homologadas WHEN NOT EXISTS (SELECT 1 FROM inscricoes i WHERE i.id=NEW.inscricao_id AND i.tenant_id=NEW.tenant_id AND i.rodeio_id=NEW.rodeio_id AND i.modalidade_id=NEW.modalidade_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_premiacoes_homologadas_scope_update BEFORE UPDATE ON premiacoes_homologadas WHEN NOT EXISTS (SELECT 1 FROM inscricoes i WHERE i.id=NEW.inscricao_id AND i.tenant_id=NEW.tenant_id AND i.rodeio_id=NEW.rodeio_id AND i.modalidade_id=NEW.modalidade_id) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_transacoes_financeiras_scope_insert BEFORE INSERT ON transacoes_financeiras WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) OR (NEW.inscricao_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inscricoes i WHERE i.id=NEW.inscricao_id AND i.tenant_id=NEW.tenant_id AND i.rodeio_id=NEW.rodeio_id)) OR (NEW.sessao_caixa_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sessoes_caixa s WHERE s.id=NEW.sessao_caixa_id AND s.tenant_id=NEW.tenant_id AND s.rodeio_id=NEW.rodeio_id)) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_transacoes_financeiras_scope_update BEFORE UPDATE ON transacoes_financeiras WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) OR (NEW.inscricao_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inscricoes i WHERE i.id=NEW.inscricao_id AND i.tenant_id=NEW.tenant_id AND i.rodeio_id=NEW.rodeio_id)) OR (NEW.sessao_caixa_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sessoes_caixa s WHERE s.id=NEW.sessao_caixa_id AND s.tenant_id=NEW.tenant_id AND s.rodeio_id=NEW.rodeio_id)) BEGIN SELECT RAISE(ABORT, 'Vínculo fora do tenant, rodeio ou cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_inscricao_membros_lgpd_insert BEFORE INSERT ON inscricao_membros WHEN EXISTS (SELECT 1 FROM inscricoes i JOIN rodeios r ON r.id=i.rodeio_id JOIN competidores c ON c.id=NEW.competidor_id LEFT JOIN categorias cat ON cat.id=i.categoria_id WHERE i.id=NEW.inscricao_id AND ((c.data_nascimento IS NULL AND (cat.idade_min IS NOT NULL OR cat.idade_max IS NOT NULL OR cat.exige_responsavel_menor=1)) OR (c.data_nascimento IS NOT NULL AND c.data_nascimento>r.data_inicio) OR (((CAST(substr(r.data_inicio,1,4) AS INTEGER)-CAST(substr(c.data_nascimento,1,4) AS INTEGER)-CASE WHEN substr(r.data_inicio,6)<substr(c.data_nascimento,6) THEN 1 ELSE 0 END)<18 OR cat.exige_responsavel_menor=1) AND (coalesce(trim(c.responsavel_legal_nome),'')='' OR length(coalesce(c.responsavel_legal_cpf,''))<>11 OR c.responsavel_legal_cpf GLOB '*[^0-9]*' OR coalesce(c.consentimento_lgpd_em,'')='' OR coalesce(c.consentimento_lgpd_versao,'')='')))) BEGIN SELECT RAISE(ABORT, 'Consentimento LGPD ou data de nascimento obrigatórios'); END;
--> statement-breakpoint
CREATE TRIGGER trg_inscricao_membros_lgpd_update BEFORE UPDATE ON inscricao_membros WHEN EXISTS (SELECT 1 FROM inscricoes i JOIN rodeios r ON r.id=i.rodeio_id JOIN competidores c ON c.id=NEW.competidor_id LEFT JOIN categorias cat ON cat.id=i.categoria_id WHERE i.id=NEW.inscricao_id AND ((c.data_nascimento IS NULL AND (cat.idade_min IS NOT NULL OR cat.idade_max IS NOT NULL OR cat.exige_responsavel_menor=1)) OR (c.data_nascimento IS NOT NULL AND c.data_nascimento>r.data_inicio) OR (((CAST(substr(r.data_inicio,1,4) AS INTEGER)-CAST(substr(c.data_nascimento,1,4) AS INTEGER)-CASE WHEN substr(r.data_inicio,6)<substr(c.data_nascimento,6) THEN 1 ELSE 0 END)<18 OR cat.exige_responsavel_menor=1) AND (coalesce(trim(c.responsavel_legal_nome),'')='' OR length(coalesce(c.responsavel_legal_cpf,''))<>11 OR c.responsavel_legal_cpf GLOB '*[^0-9]*' OR coalesce(c.consentimento_lgpd_em,'')='' OR coalesce(c.consentimento_lgpd_versao,'')='')))) BEGIN SELECT RAISE(ABORT, 'Consentimento LGPD ou data de nascimento obrigatórios'); END;
--> statement-breakpoint
CREATE TRIGGER trg_audit_logs_reject_replacement BEFORE INSERT ON audit_logs WHEN EXISTS (SELECT 1 FROM audit_logs x WHERE (x.id=NEW.id)) BEGIN SELECT RAISE(ABORT, 'Registro protegido: chave ja existente'); END;
--> statement-breakpoint
CREATE TRIGGER trg_homologacao_pin_reject_replacement BEFORE INSERT ON homologacao_pin WHEN EXISTS (SELECT 1 FROM homologacao_pin x WHERE (x.id=NEW.id) OR (x.client_mutation_id=NEW.client_mutation_id) OR (x.audit_log_id=NEW.audit_log_id)) BEGIN SELECT RAISE(ABORT, 'Registro protegido: chave ja existente'); END;
--> statement-breakpoint
CREATE TRIGGER trg_hub_sync_receipts_reject_replacement BEFORE INSERT ON hub_sync_receipts WHEN EXISTS (SELECT 1 FROM hub_sync_receipts x WHERE (x.client_mutation_id=NEW.client_mutation_id)) BEGIN SELECT RAISE(ABORT, 'Registro protegido: chave ja existente'); END;
--> statement-breakpoint
CREATE TRIGGER trg_mutation_receipts_reject_replacement BEFORE INSERT ON mutation_receipts WHEN EXISTS (SELECT 1 FROM mutation_receipts x WHERE (x.client_mutation_id=NEW.client_mutation_id)) BEGIN SELECT RAISE(ABORT, 'Registro protegido: chave ja existente'); END;
--> statement-breakpoint
CREATE TRIGGER trg_local_event_store_reject_replacement BEFORE INSERT ON local_event_store WHEN EXISTS (SELECT 1 FROM local_event_store x WHERE (x.seq=NEW.seq) OR (x.client_mutation_id=NEW.client_mutation_id)) BEGIN SELECT RAISE(ABORT, 'Registro protegido: chave ja existente'); END;
--> statement-breakpoint
CREATE TRIGGER trg_inscricoes_reject_replacement BEFORE INSERT ON inscricoes WHEN EXISTS (SELECT 1 FROM inscricoes x WHERE (x.id=NEW.id) OR (x.client_mutation_id=NEW.client_mutation_id) OR (x.modalidade_id=NEW.modalidade_id AND x.codigo_formacao=NEW.codigo_formacao)) BEGIN SELECT RAISE(ABORT, 'Registro protegido: chave ja existente'); END;
--> statement-breakpoint
CREATE TRIGGER trg_transacoes_financeiras_reject_replacement BEFORE INSERT ON transacoes_financeiras WHEN EXISTS (SELECT 1 FROM transacoes_financeiras x WHERE (x.id=NEW.id) OR (x.client_mutation_id=NEW.client_mutation_id) OR (x.gateway_payment_id=NEW.gateway_payment_id)) BEGIN SELECT RAISE(ABORT, 'Registro protegido: chave ja existente'); END;
--> statement-breakpoint
CREATE TRIGGER trg_julgamentos_reject_replacement BEFORE INSERT ON julgamentos WHEN EXISTS (SELECT 1 FROM julgamentos x WHERE (x.id=NEW.id) OR (x.client_mutation_id=NEW.client_mutation_id) OR (NEW.is_superseded=0 AND x.is_superseded=0 AND x.volta_id=NEW.volta_id AND x.inscricao_id=NEW.inscricao_id AND x.competidor_id=NEW.competidor_id AND x.numero_tentativa=NEW.numero_tentativa)) BEGIN SELECT RAISE(ABORT, 'Registro protegido: chave ja existente'); END;
--> statement-breakpoint
CREATE TRIGGER trg_usuarios_scope_immutable BEFORE UPDATE ON usuarios WHEN NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id BEGIN SELECT RAISE(ABORT, 'Identidade ou escopo do registro imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_rodeios_scope_immutable BEFORE UPDATE ON rodeios WHEN NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id BEGIN SELECT RAISE(ABORT, 'Identidade ou escopo do registro imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_canchas_scope_immutable BEFORE UPDATE ON canchas WHEN NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.rodeio_id IS NOT OLD.rodeio_id BEGIN SELECT RAISE(ABORT, 'Identidade ou escopo do registro imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_modalidades_scope_immutable BEFORE UPDATE ON modalidades WHEN NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.rodeio_id IS NOT OLD.rodeio_id BEGIN SELECT RAISE(ABORT, 'Identidade ou escopo do registro imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_categorias_scope_immutable BEFORE UPDATE ON categorias WHEN NEW.id IS NOT OLD.id OR NEW.modalidade_id IS NOT OLD.modalidade_id BEGIN SELECT RAISE(ABORT, 'Identidade ou escopo do registro imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_inscricoes_scope_immutable BEFORE UPDATE ON inscricoes WHEN NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.rodeio_id IS NOT OLD.rodeio_id OR NEW.modalidade_id IS NOT OLD.modalidade_id OR NEW.client_mutation_id IS NOT OLD.client_mutation_id BEGIN SELECT RAISE(ABORT, 'Identidade ou escopo do registro imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_voltas_baterias_scope_immutable BEFORE UPDATE ON voltas_baterias WHEN NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.modalidade_id IS NOT OLD.modalidade_id OR NEW.cancha_id IS NOT OLD.cancha_id BEGIN SELECT RAISE(ABORT, 'Identidade ou escopo do registro imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_sessoes_caixa_scope_immutable BEFORE UPDATE ON sessoes_caixa WHEN NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.rodeio_id IS NOT OLD.rodeio_id BEGIN SELECT RAISE(ABORT, 'Identidade ou escopo do registro imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_transacoes_financeiras_scope_immutable BEFORE UPDATE ON transacoes_financeiras WHEN NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.rodeio_id IS NOT OLD.rodeio_id OR NEW.client_mutation_id IS NOT OLD.client_mutation_id BEGIN SELECT RAISE(ABORT, 'Identidade ou escopo do registro imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_pre_inscricoes_fila_scope_immutable BEFORE UPDATE ON pre_inscricoes_fila WHEN NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.rodeio_id IS NOT OLD.rodeio_id OR NEW.modalidade_id IS NOT OLD.modalidade_id BEGIN SELECT RAISE(ABORT, 'Identidade ou escopo do registro imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_preflight_checklists_scope_immutable BEFORE UPDATE ON preflight_checklists WHEN NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.rodeio_id IS NOT OLD.rodeio_id BEGIN SELECT RAISE(ABORT, 'Identidade ou escopo do registro imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_rodeios_actor_insert BEFORE INSERT ON rodeios WHEN (NEW.preflight_aprovado_por IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.preflight_aprovado_por AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_rodeios_actor_update BEFORE UPDATE ON rodeios WHEN (NEW.preflight_aprovado_por IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.preflight_aprovado_por AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_preflight_checklists_actor_insert BEFORE INSERT ON preflight_checklists WHEN (NEW.executado_por IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.executado_por AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_preflight_checklists_actor_update BEFORE UPDATE ON preflight_checklists WHEN (NEW.executado_por IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.executado_por AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_voltas_baterias_actor_insert BEFORE INSERT ON voltas_baterias WHEN (NEW.homologada_por IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.homologada_por AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_voltas_baterias_actor_update BEFORE UPDATE ON voltas_baterias WHEN (NEW.homologada_por IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.homologada_por AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_julgamentos_actor_insert BEFORE INSERT ON julgamentos WHEN (NEW.juiz_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.juiz_id AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_julgamentos_actor_update BEFORE UPDATE ON julgamentos WHEN (NEW.juiz_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.juiz_id AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_premiacoes_homologadas_actor_insert BEFORE INSERT ON premiacoes_homologadas WHEN (NEW.homologado_por IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.homologado_por AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_premiacoes_homologadas_actor_update BEFORE UPDATE ON premiacoes_homologadas WHEN (NEW.homologado_por IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.homologado_por AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_sessoes_caixa_actor_insert BEFORE INSERT ON sessoes_caixa WHEN (NEW.operador_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.operador_id AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_sessoes_caixa_actor_update BEFORE UPDATE ON sessoes_caixa WHEN (NEW.operador_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.operador_id AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_transacoes_financeiras_actor_insert BEFORE INSERT ON transacoes_financeiras WHEN (NEW.operador_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.operador_id AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_transacoes_financeiras_actor_update BEFORE UPDATE ON transacoes_financeiras WHEN (NEW.operador_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.operador_id AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_audit_logs_actor_insert BEFORE INSERT ON audit_logs WHEN (NEW.usuario_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.usuario_id AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_audit_logs_actor_update BEFORE UPDATE ON audit_logs WHEN (NEW.usuario_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.usuario_id AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_homologacao_pin_actor_insert BEFORE INSERT ON homologacao_pin WHEN (NEW.usuario_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.usuario_id AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_homologacao_pin_actor_update BEFORE UPDATE ON homologacao_pin WHEN (NEW.usuario_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.usuario_id AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_local_event_store_actor_insert BEFORE INSERT ON local_event_store WHEN (NEW.actor_user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.actor_user_id AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_local_event_store_actor_update BEFORE UPDATE ON local_event_store WHEN (NEW.actor_user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id=NEW.actor_user_id AND u.tenant_id=NEW.tenant_id)) BEGIN SELECT RAISE(ABORT, 'Usuario fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_preflight_checklists_event_insert BEFORE INSERT ON preflight_checklists WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) BEGIN SELECT RAISE(ABORT, 'Pre-voo fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_preflight_checklists_event_update BEFORE UPDATE ON preflight_checklists WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_id AND r.tenant_id=NEW.tenant_id) BEGIN SELECT RAISE(ABORT, 'Pre-voo fora do tenant'); END;
--> statement-breakpoint
CREATE TRIGGER trg_usuarios_reject_parent_replacement BEFORE INSERT ON usuarios WHEN EXISTS (SELECT 1 FROM usuarios x WHERE (x.id=NEW.id) OR (x.tenant_id=NEW.tenant_id AND x.email=NEW.email)) BEGIN SELECT RAISE(ABORT, 'Registro protegido: identidade em conflito'); END;
--> statement-breakpoint
CREATE TRIGGER trg_usuarios_reject_update_collision BEFORE UPDATE ON usuarios WHEN EXISTS (SELECT 1 FROM usuarios x WHERE x.id<>OLD.id AND ((x.tenant_id=NEW.tenant_id AND x.email=NEW.email))) BEGIN SELECT RAISE(ABORT, 'Registro protegido: identidade em conflito'); END;
--> statement-breakpoint
CREATE TRIGGER trg_rodeios_reject_parent_replacement BEFORE INSERT ON rodeios WHEN EXISTS (SELECT 1 FROM rodeios x WHERE (x.id=NEW.id) OR (x.slug=NEW.slug)) BEGIN SELECT RAISE(ABORT, 'Registro protegido: identidade em conflito'); END;
--> statement-breakpoint
CREATE TRIGGER trg_rodeios_reject_update_collision BEFORE UPDATE ON rodeios WHEN EXISTS (SELECT 1 FROM rodeios x WHERE x.id<>OLD.id AND ((x.slug=NEW.slug))) BEGIN SELECT RAISE(ABORT, 'Registro protegido: identidade em conflito'); END;
--> statement-breakpoint
CREATE TRIGGER trg_canchas_reject_parent_replacement BEFORE INSERT ON canchas WHEN EXISTS (SELECT 1 FROM canchas x WHERE (x.id=NEW.id) OR (x.rodeio_id=NEW.rodeio_id AND x.codigo=NEW.codigo)) BEGIN SELECT RAISE(ABORT, 'Registro protegido: identidade em conflito'); END;
--> statement-breakpoint
CREATE TRIGGER trg_canchas_reject_update_collision BEFORE UPDATE ON canchas WHEN EXISTS (SELECT 1 FROM canchas x WHERE x.id<>OLD.id AND ((x.rodeio_id=NEW.rodeio_id AND x.codigo=NEW.codigo))) BEGIN SELECT RAISE(ABORT, 'Registro protegido: identidade em conflito'); END;
--> statement-breakpoint
CREATE TRIGGER trg_modalidades_reject_parent_replacement BEFORE INSERT ON modalidades WHEN EXISTS (SELECT 1 FROM modalidades x WHERE (x.id=NEW.id)) BEGIN SELECT RAISE(ABORT, 'Registro protegido: identidade em conflito'); END;
--> statement-breakpoint
CREATE TRIGGER trg_categorias_reject_parent_replacement BEFORE INSERT ON categorias WHEN EXISTS (SELECT 1 FROM categorias x WHERE (x.id=NEW.id)) BEGIN SELECT RAISE(ABORT, 'Registro protegido: identidade em conflito'); END;
--> statement-breakpoint
CREATE TRIGGER trg_sessoes_caixa_reject_parent_replacement BEFORE INSERT ON sessoes_caixa WHEN EXISTS (SELECT 1 FROM sessoes_caixa x WHERE (x.id=NEW.id)) BEGIN SELECT RAISE(ABORT, 'Registro protegido: identidade em conflito'); END;
--> statement-breakpoint
CREATE TRIGGER trg_pre_inscricoes_fila_reject_parent_replacement BEFORE INSERT ON pre_inscricoes_fila WHEN EXISTS (SELECT 1 FROM pre_inscricoes_fila x WHERE (x.id=NEW.id) OR (x.rodeio_id=NEW.rodeio_id AND x.codigo_curto=NEW.codigo_curto)) BEGIN SELECT RAISE(ABORT, 'Registro protegido: identidade em conflito'); END;
--> statement-breakpoint
CREATE TRIGGER trg_pre_inscricoes_fila_reject_update_collision BEFORE UPDATE ON pre_inscricoes_fila WHEN EXISTS (SELECT 1 FROM pre_inscricoes_fila x WHERE x.id<>OLD.id AND ((x.rodeio_id=NEW.rodeio_id AND x.codigo_curto=NEW.codigo_curto))) BEGIN SELECT RAISE(ABORT, 'Registro protegido: identidade em conflito'); END;
--> statement-breakpoint
CREATE TRIGGER trg_preflight_checklists_reject_parent_replacement BEFORE INSERT ON preflight_checklists WHEN EXISTS (SELECT 1 FROM preflight_checklists x WHERE (x.id=NEW.id) OR (x.rodeio_id=NEW.rodeio_id)) BEGIN SELECT RAISE(ABORT, 'Registro protegido: identidade em conflito'); END;
--> statement-breakpoint
CREATE TRIGGER trg_preflight_checklists_reject_update_collision BEFORE UPDATE ON preflight_checklists WHEN EXISTS (SELECT 1 FROM preflight_checklists x WHERE x.id<>OLD.id AND ((x.rodeio_id=NEW.rodeio_id))) BEGIN SELECT RAISE(ABORT, 'Registro protegido: identidade em conflito'); END;
--> statement-breakpoint
CREATE TRIGGER trg_inscricoes_reject_update_collision BEFORE UPDATE ON inscricoes WHEN EXISTS (SELECT 1 FROM inscricoes x WHERE x.id<>OLD.id AND x.modalidade_id=NEW.modalidade_id AND x.codigo_formacao=NEW.codigo_formacao) BEGIN SELECT RAISE(ABORT, 'Registro protegido: identidade em conflito'); END;
--> statement-breakpoint
CREATE TRIGGER trg_transacoes_financeiras_reject_update_collision BEFORE UPDATE ON transacoes_financeiras WHEN EXISTS (SELECT 1 FROM transacoes_financeiras x WHERE x.id<>OLD.id AND x.gateway_payment_id=NEW.gateway_payment_id) BEGIN SELECT RAISE(ABORT, 'Registro protegido: identidade em conflito'); END;
--> statement-breakpoint
CREATE TRIGGER trg_canchas_volta_ativa_insert BEFORE INSERT ON canchas WHEN NEW.volta_ativa_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM voltas_baterias v JOIN modalidades m ON m.id=v.modalidade_id WHERE v.id=NEW.volta_ativa_id AND v.cancha_id=NEW.id AND v.tenant_id=NEW.tenant_id AND m.rodeio_id=NEW.rodeio_id) BEGIN SELECT RAISE(ABORT, 'Volta ativa fora da cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_creditos_competidores_scope_insert BEFORE INSERT ON creditos_competidores WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_origem_id AND r.tenant_id=NEW.tenant_id) OR (NEW.utilizado_inscricao_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inscricoes i JOIN inscricao_membros im ON im.inscricao_id=i.id WHERE i.id=NEW.utilizado_inscricao_id AND i.tenant_id=NEW.tenant_id AND im.competidor_id=NEW.competidor_id)) OR (NEW.utilizado=1 AND NEW.utilizado_inscricao_id IS NULL) OR (NEW.utilizado=0 AND NEW.utilizado_inscricao_id IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'Credito fora do escopo ou utilizacao inconsistente'); END;
--> statement-breakpoint
CREATE TRIGGER trg_prefila_inscricao_gerada_insert BEFORE INSERT ON pre_inscricoes_fila WHEN NEW.inscricao_gerada_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inscricoes i WHERE i.id=NEW.inscricao_gerada_id AND i.tenant_id=NEW.tenant_id AND i.rodeio_id=NEW.rodeio_id AND i.modalidade_id=NEW.modalidade_id AND i.categoria_id IS NEW.categoria_id) BEGIN SELECT RAISE(ABORT, 'Resgate de pre-fila fora do escopo'); END;
--> statement-breakpoint
CREATE TRIGGER trg_julgamentos_supersessao_insert BEFORE INSERT ON julgamentos WHEN NEW.superseded_by IS NOT NULL AND (NEW.is_superseded<>1 OR NEW.superseded_by=NEW.id OR NOT EXISTS (SELECT 1 FROM julgamentos j WHERE j.id=NEW.superseded_by AND j.tenant_id=NEW.tenant_id AND j.rodeio_id=NEW.rodeio_id AND j.cancha_id=NEW.cancha_id AND j.volta_id=NEW.volta_id AND j.inscricao_id=NEW.inscricao_id AND j.competidor_id=NEW.competidor_id AND j.numero_tentativa=NEW.numero_tentativa) OR EXISTS (WITH RECURSIVE cadeia(id) AS (SELECT NEW.superseded_by UNION SELECT j.superseded_by FROM julgamentos j JOIN cadeia c ON j.id=c.id WHERE j.superseded_by IS NOT NULL) SELECT 1 FROM cadeia WHERE id=NEW.id)) BEGIN SELECT RAISE(ABORT, 'Vinculo de supersessao invalido'); END;
--> statement-breakpoint
CREATE TRIGGER trg_canchas_volta_ativa_update BEFORE UPDATE ON canchas WHEN NEW.volta_ativa_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM voltas_baterias v JOIN modalidades m ON m.id=v.modalidade_id WHERE v.id=NEW.volta_ativa_id AND v.cancha_id=NEW.id AND v.tenant_id=NEW.tenant_id AND m.rodeio_id=NEW.rodeio_id) BEGIN SELECT RAISE(ABORT, 'Volta ativa fora da cancha'); END;
--> statement-breakpoint
CREATE TRIGGER trg_creditos_competidores_scope_update BEFORE UPDATE ON creditos_competidores WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id=NEW.rodeio_origem_id AND r.tenant_id=NEW.tenant_id) OR (NEW.utilizado_inscricao_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inscricoes i JOIN inscricao_membros im ON im.inscricao_id=i.id WHERE i.id=NEW.utilizado_inscricao_id AND i.tenant_id=NEW.tenant_id AND im.competidor_id=NEW.competidor_id)) OR (NEW.utilizado=1 AND NEW.utilizado_inscricao_id IS NULL) OR (NEW.utilizado=0 AND NEW.utilizado_inscricao_id IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'Credito fora do escopo ou utilizacao inconsistente'); END;
--> statement-breakpoint
CREATE TRIGGER trg_prefila_inscricao_gerada_update BEFORE UPDATE ON pre_inscricoes_fila WHEN NEW.inscricao_gerada_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inscricoes i WHERE i.id=NEW.inscricao_gerada_id AND i.tenant_id=NEW.tenant_id AND i.rodeio_id=NEW.rodeio_id AND i.modalidade_id=NEW.modalidade_id AND i.categoria_id IS NEW.categoria_id) BEGIN SELECT RAISE(ABORT, 'Resgate de pre-fila fora do escopo'); END;
--> statement-breakpoint
CREATE TRIGGER trg_julgamentos_supersessao_update BEFORE UPDATE ON julgamentos WHEN NEW.superseded_by IS NOT NULL AND (NEW.is_superseded<>1 OR NEW.superseded_by=NEW.id OR NOT EXISTS (SELECT 1 FROM julgamentos j WHERE j.id=NEW.superseded_by AND j.tenant_id=NEW.tenant_id AND j.rodeio_id=NEW.rodeio_id AND j.cancha_id=NEW.cancha_id AND j.volta_id=NEW.volta_id AND j.inscricao_id=NEW.inscricao_id AND j.competidor_id=NEW.competidor_id AND j.numero_tentativa=NEW.numero_tentativa) OR EXISTS (WITH RECURSIVE cadeia(id) AS (SELECT NEW.superseded_by UNION SELECT j.superseded_by FROM julgamentos j JOIN cadeia c ON j.id=c.id WHERE j.superseded_by IS NOT NULL) SELECT 1 FROM cadeia WHERE id=NEW.id)) BEGIN SELECT RAISE(ABORT, 'Vinculo de supersessao invalido'); END;
--> statement-breakpoint
CREATE TRIGGER trg_membros_julgados_no_delete BEFORE DELETE ON inscricao_membros WHEN EXISTS (SELECT 1 FROM julgamentos j WHERE j.inscricao_id=OLD.inscricao_id AND j.competidor_id=OLD.competidor_id) BEGIN SELECT RAISE(ABORT, 'Integrante com julgamento nao pode ser removido'); END;
--> statement-breakpoint
CREATE TRIGGER trg_membros_julgados_identity BEFORE UPDATE ON inscricao_membros WHEN (EXISTS (SELECT 1 FROM julgamentos j WHERE j.inscricao_id=OLD.inscricao_id AND j.competidor_id=OLD.competidor_id)) AND (NEW.id IS NOT OLD.id OR NEW.inscricao_id IS NOT OLD.inscricao_id OR NEW.competidor_id IS NOT OLD.competidor_id OR NEW.ordem_na_equipe IS NOT OLD.ordem_na_equipe) BEGIN SELECT RAISE(ABORT, 'Identidade de integrante com julgamento imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_membros_julgados_no_replace BEFORE INSERT ON inscricao_membros WHEN EXISTS (SELECT 1 FROM inscricao_membros im JOIN julgamentos j ON j.inscricao_id=im.inscricao_id AND j.competidor_id=im.competidor_id WHERE im.id=NEW.id OR (im.inscricao_id=NEW.inscricao_id AND im.competidor_id=NEW.competidor_id)) BEGIN SELECT RAISE(ABORT, 'Integrante com julgamento nao pode ser substituido'); END;
--> statement-breakpoint
CREATE TRIGGER trg_membros_julgados_no_update_replace BEFORE UPDATE ON inscricao_membros WHEN EXISTS (SELECT 1 FROM inscricao_membros im JOIN julgamentos j ON j.inscricao_id=im.inscricao_id AND j.competidor_id=im.competidor_id WHERE im.id<>OLD.id AND (im.id=NEW.id OR (im.inscricao_id=NEW.inscricao_id AND im.competidor_id=NEW.competidor_id))) BEGIN SELECT RAISE(ABORT, 'Integrante com julgamento nao pode ser substituido'); END;
--> statement-breakpoint
CREATE TRIGGER trg_julgamentos_supersessao_immutable BEFORE UPDATE ON julgamentos WHEN OLD.superseded_by IS NOT NULL AND NEW.superseded_by IS NOT OLD.superseded_by BEGIN SELECT RAISE(ABORT, 'Vinculo de supersessao ja registrado'); END;
--> statement-breakpoint
CREATE TRIGGER trg_credito_consumido_imutavel BEFORE UPDATE ON creditos_competidores WHEN OLD.utilizado=1 AND (NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.competidor_id IS NOT OLD.competidor_id OR NEW.rodeio_origem_id IS NOT OLD.rodeio_origem_id OR NEW.valor_centavos IS NOT OLD.valor_centavos OR NEW.utilizado IS NOT OLD.utilizado OR NEW.utilizado_inscricao_id IS NOT OLD.utilizado_inscricao_id OR NEW.motivo IS NOT OLD.motivo OR NEW.created_at IS NOT OLD.created_at) BEGIN SELECT RAISE(ABORT, 'Credito consumido: alteracao proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_credito_consumido_no_delete BEFORE DELETE ON creditos_competidores WHEN OLD.utilizado=1 BEGIN SELECT RAISE(ABORT, 'Credito consumido: exclusao proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_credito_consumido_no_replace BEFORE INSERT ON creditos_competidores WHEN EXISTS (SELECT 1 FROM creditos_competidores c WHERE c.id=NEW.id AND c.utilizado=1) BEGIN SELECT RAISE(ABORT, 'Credito consumido: substituicao proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_credito_consumido_no_update_replace BEFORE UPDATE ON creditos_competidores WHEN EXISTS (SELECT 1 FROM creditos_competidores c WHERE c.id=NEW.id AND c.id<>OLD.id AND c.utilizado=1) BEGIN SELECT RAISE(ABORT, 'Credito consumido: substituicao proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_prefila_resgate_consistencia_insert BEFORE INSERT ON pre_inscricoes_fila WHEN (NEW.status='RESGATADA') <> (NEW.inscricao_gerada_id IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'Status e inscricao de resgate inconsistentes'); END;
--> statement-breakpoint
CREATE TRIGGER trg_prefila_resgate_consistencia_update BEFORE UPDATE ON pre_inscricoes_fila WHEN (NEW.status='RESGATADA') <> (NEW.inscricao_gerada_id IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'Status e inscricao de resgate inconsistentes'); END;
--> statement-breakpoint
CREATE TRIGGER trg_prefila_resgatada_imutavel BEFORE UPDATE ON pre_inscricoes_fila WHEN OLD.status='RESGATADA' AND (NEW.status IS NOT OLD.status OR NEW.inscricao_gerada_id IS NOT OLD.inscricao_gerada_id OR NEW.codigo_curto IS NOT OLD.codigo_curto OR NEW.categoria_id IS NOT OLD.categoria_id OR NEW.payload_membros_json IS NOT OLD.payload_membros_json OR NEW.expira_em IS NOT OLD.expira_em OR NEW.created_at IS NOT OLD.created_at) BEGIN SELECT RAISE(ABORT, 'Pre-fila resgatada: alteracao proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_prefila_resgatada_no_delete BEFORE DELETE ON pre_inscricoes_fila WHEN OLD.status='RESGATADA' BEGIN SELECT RAISE(ABORT, 'Pre-fila resgatada: exclusao proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_prefila_resgatada_no_replace BEFORE INSERT ON pre_inscricoes_fila WHEN EXISTS (SELECT 1 FROM pre_inscricoes_fila p WHERE p.status='RESGATADA' AND (p.id=NEW.id OR (p.rodeio_id=NEW.rodeio_id AND p.codigo_curto=NEW.codigo_curto))) BEGIN SELECT RAISE(ABORT, 'Pre-fila resgatada: substituicao proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_prefila_resgatada_no_update_replace BEFORE UPDATE ON pre_inscricoes_fila WHEN EXISTS (SELECT 1 FROM pre_inscricoes_fila p WHERE p.id<>OLD.id AND p.status='RESGATADA' AND (p.id=NEW.id OR (p.rodeio_id=NEW.rodeio_id AND p.codigo_curto=NEW.codigo_curto))) BEGIN SELECT RAISE(ABORT, 'Pre-fila resgatada: substituicao proibida'); END;
