-- O Mercado Pago entra ao lado do Asaas. O SQLite so troca um CHECK refazendo a tabela: os gatilhos que citam as tres tabelas saem antes e voltam iguais no fim.
DROP TRIGGER trg_cobrancas_online_escopo;--> statement-breakpoint
DROP TRIGGER trg_cobrancas_online_sem_substituicao;--> statement-breakpoint
DROP TRIGGER trg_cobrancas_online_transicao;--> statement-breakpoint
DROP TRIGGER trg_cobrancas_online_sem_exclusao;--> statement-breakpoint
DROP TRIGGER trg_webhooks_gateway_escopo;--> statement-breakpoint
DROP TRIGGER trg_webhooks_gateway_sem_substituicao;--> statement-breakpoint
DROP TRIGGER trg_webhooks_gateway_imutavel;--> statement-breakpoint
DROP TRIGGER trg_webhooks_gateway_sem_exclusao;--> statement-breakpoint
DROP TRIGGER trg_contas_recebimento_insert;--> statement-breakpoint
DROP TRIGGER trg_contas_recebimento_update;--> statement-breakpoint
DROP TRIGGER trg_contas_recebimento_sem_exclusao;--> statement-breakpoint
DROP TRIGGER trg_cobrancas_teste_insert;--> statement-breakpoint
DROP TRIGGER trg_webhooks_gateway_conta;--> statement-breakpoint
DROP TRIGGER trg_cobrancas_online_forma_insert;--> statement-breakpoint
DROP TRIGGER trg_cobrancas_online_forma_update;--> statement-breakpoint
CREATE TABLE `autorizacoes_recebimento` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`criada_por` text NOT NULL,
	`motivo` text,
	`expira_em` text NOT NULL,
	`usada_em` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`criada_por`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_autorizacoes_recebimento_tenant` ON `autorizacoes_recebimento` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `credenciais_recebimento` (
	`conta_id` text PRIMARY KEY NOT NULL,
	`acesso_cifrado` text NOT NULL,
	`renovacao_cifrada` text NOT NULL,
	`expira_em` text NOT NULL,
	`situacao` text DEFAULT 'VALIDA' NOT NULL,
	`reservada_ate` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`conta_id`) REFERENCES `contas_recebimento`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_credenciais_recebimento_situacao" CHECK(situacao IN ('VALIDA', 'RECONECTAR'))
);
--> statement-breakpoint
CREATE TABLE `__new_cobrancas_online` (
	`transacao_id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`rodeio_id` text NOT NULL,
	`inscricao_id` text NOT NULL,
	`provider` text NOT NULL,
	`status` text DEFAULT 'CRIANDO' NOT NULL,
	`pix_copia_e_cola` text,
	`url_pagamento` text,
	`vence_em` text NOT NULL,
	`tentativas` integer DEFAULT 0 NOT NULL,
	`reservada_ate` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`forma` text DEFAULT 'UNICA' NOT NULL,
	`conferida_em` text,
	FOREIGN KEY (`transacao_id`) REFERENCES `transacoes_financeiras`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`rodeio_id`) REFERENCES `rodeios`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`inscricao_id`) REFERENCES `inscricoes`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_cobrancas_online_provider" CHECK(provider IN ('SANDBOX', 'ASAAS', 'MERCADO_PAGO')),
	CONSTRAINT "ck_cobrancas_online_status" CHECK(status IN ('CRIANDO', 'ABERTA', 'FALHOU', 'ENCERRADA'))
);
--> statement-breakpoint
INSERT INTO `__new_cobrancas_online`("transacao_id", "tenant_id", "rodeio_id", "inscricao_id", "provider", "status", "pix_copia_e_cola", "url_pagamento", "vence_em", "tentativas", "reservada_ate", "created_at", "updated_at", "forma") SELECT "transacao_id", "tenant_id", "rodeio_id", "inscricao_id", "provider", "status", "pix_copia_e_cola", "url_pagamento", "vence_em", "tentativas", "reservada_ate", "created_at", "updated_at", "forma" FROM `cobrancas_online`;--> statement-breakpoint
DROP TABLE `cobrancas_online`;--> statement-breakpoint
ALTER TABLE `__new_cobrancas_online` RENAME TO `cobrancas_online`;--> statement-breakpoint
CREATE INDEX `idx_cobrancas_online_rodeio` ON `cobrancas_online` (`rodeio_id`,`status`);--> statement-breakpoint
ALTER TABLE `cobrancas_teste` ADD `conferida_em` text;--> statement-breakpoint
CREATE TABLE `__new_contas_recebimento` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`provider` text NOT NULL,
	`origem` text NOT NULL,
	`pedido` text NOT NULL,
	`tentativas` integer DEFAULT 0 NOT NULL,
	`reservada_ate` text,
	`conta_externa_id` text,
	`carteira` text,
	`email` text,
	`situacao` text DEFAULT 'PENDENTE' NOT NULL,
	`dados_comerciais` text,
	`conta_bancaria` text,
	`documentos` text,
	`confirmacao_anual` text,
	`encerra_em` text,
	`avisada_em` text,
	`vigente` integer DEFAULT 1 NOT NULL,
	`criada_por` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`criada_por`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_contas_recebimento_provider" CHECK(provider IN ('ASAAS', 'MERCADO_PAGO') AND (provider = 'MERCADO_PAGO') = (origem = 'AUTORIZADA')),
	CONSTRAINT "ck_contas_recebimento_origem" CHECK(origem IN ('ABERTA', 'ENCONTRADA', 'INFORMADA', 'AUTORIZADA')),
	CONSTRAINT "ck_contas_recebimento_pedido" CHECK(pedido IN ('CRIANDO', 'FALHOU', 'PRONTA') AND (pedido = 'PRONTA') = (carteira IS NOT NULL) AND (pedido = 'CRIANDO' OR reservada_ate IS NULL)),
	CONSTRAINT "ck_contas_recebimento_externa" CHECK(conta_externa_id IS NULL OR (origem <> 'INFORMADA' AND pedido = 'PRONTA')),
	CONSTRAINT "ck_contas_recebimento_situacao" CHECK(situacao IN ('PENDENTE', 'EM_ANALISE', 'APROVADA', 'RECUSADA', 'ENCERRADA')),
	CONSTRAINT "ck_contas_recebimento_partes" CHECK((dados_comerciais IS NULL OR dados_comerciais IN ('PENDENTE', 'EM_ANALISE', 'APROVADA', 'RECUSADA')) AND (conta_bancaria IS NULL OR conta_bancaria IN ('PENDENTE', 'EM_ANALISE', 'APROVADA', 'RECUSADA')) AND (documentos IS NULL OR documentos IN ('PENDENTE', 'EM_ANALISE', 'APROVADA', 'RECUSADA'))),
	CONSTRAINT "ck_contas_recebimento_confirmacao" CHECK(confirmacao_anual IS NULL OR confirmacao_anual IN ('VENCENDO', 'VENCIDA')),
	CONSTRAINT "ck_contas_recebimento_vigente" CHECK(vigente IN (0, 1))
);
--> statement-breakpoint
INSERT INTO `__new_contas_recebimento`("id", "tenant_id", "provider", "origem", "pedido", "tentativas", "reservada_ate", "conta_externa_id", "carteira", "email", "situacao", "dados_comerciais", "conta_bancaria", "documentos", "confirmacao_anual", "encerra_em", "avisada_em", "vigente", "criada_por", "created_at", "updated_at") SELECT "id", "tenant_id", "provider", "origem", "pedido", "tentativas", "reservada_ate", "conta_externa_id", "carteira", "email", "situacao", "dados_comerciais", "conta_bancaria", "documentos", "confirmacao_anual", "encerra_em", "avisada_em", "vigente", "criada_por", "created_at", "updated_at" FROM `contas_recebimento`;--> statement-breakpoint
DROP TABLE `contas_recebimento`;--> statement-breakpoint
ALTER TABLE `__new_contas_recebimento` RENAME TO `contas_recebimento`;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_contas_recebimento_vigente` ON `contas_recebimento` (`tenant_id`) WHERE vigente = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_contas_recebimento_carteira` ON `contas_recebimento` (`provider`,`carteira`) WHERE vigente = 1 AND carteira IS NOT NULL;--> statement-breakpoint
CREATE TABLE `__new_webhooks_gateway` (
	`id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`evento_id` text NOT NULL,
	`tipo` text NOT NULL,
	`gateway_payment_id` text,
	`transacao_id` text,
	`tenant_id` text,
	`rodeio_id` text,
	`valor_centavos` integer,
	`liquido_centavos` integer,
	`situacao` text NOT NULL,
	`detalhe` text NOT NULL,
	`recebido_em` text NOT NULL,
	`conta_id` text,
	FOREIGN KEY (`transacao_id`) REFERENCES `transacoes_financeiras`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`rodeio_id`) REFERENCES `rodeios`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`conta_id`) REFERENCES `contas_recebimento`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_webhooks_gateway_provider" CHECK(provider IN ('SANDBOX', 'ASAAS', 'MERCADO_PAGO')),
	CONSTRAINT "ck_webhooks_gateway_situacao" CHECK(situacao IN ('APLICADO', 'AGUARDANDO_HUB', 'IGNORADO', 'CONFERIR', 'DESCONHECIDO'))
);
--> statement-breakpoint
INSERT INTO `__new_webhooks_gateway`("id", "provider", "evento_id", "tipo", "gateway_payment_id", "transacao_id", "tenant_id", "rodeio_id", "valor_centavos", "liquido_centavos", "situacao", "detalhe", "recebido_em", "conta_id") SELECT "id", "provider", "evento_id", "tipo", "gateway_payment_id", "transacao_id", "tenant_id", "rodeio_id", "valor_centavos", "liquido_centavos", "situacao", "detalhe", "recebido_em", "conta_id" FROM `webhooks_gateway`;--> statement-breakpoint
DROP TABLE `webhooks_gateway`;--> statement-breakpoint
ALTER TABLE `__new_webhooks_gateway` RENAME TO `webhooks_gateway`;--> statement-breakpoint
CREATE INDEX `idx_webhooks_gateway_rodeio` ON `webhooks_gateway` (`rodeio_id`,`situacao`);--> statement-breakpoint
CREATE INDEX `idx_webhooks_gateway_transacao` ON `webhooks_gateway` (`transacao_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_webhooks_gateway_provider_evento` ON `webhooks_gateway` (`provider`,`evento_id`);
--> statement-breakpoint
CREATE TRIGGER trg_cobrancas_online_escopo BEFORE INSERT ON cobrancas_online
WHEN NOT EXISTS (SELECT 1 FROM transacoes_financeiras t WHERE t.id = NEW.transacao_id AND t.tenant_id = NEW.tenant_id AND t.rodeio_id = NEW.rodeio_id
  AND t.inscricao_id = NEW.inscricao_id AND t.origem = 'ONLINE' AND t.tipo IN ('INSCRICAO', 'RECOMPRA'))
BEGIN SELECT RAISE(ABORT, 'Cobranca fora da entidade, do rodeio ou da inscricao'); END;
--> statement-breakpoint
CREATE TRIGGER trg_cobrancas_online_sem_substituicao BEFORE INSERT ON cobrancas_online
WHEN EXISTS (SELECT 1 FROM cobrancas_online c WHERE c.transacao_id = NEW.transacao_id)
BEGIN SELECT RAISE(ABORT, 'Cobranca ja registrada para esta transacao'); END;
--> statement-breakpoint
CREATE TRIGGER trg_cobrancas_online_transicao BEFORE UPDATE ON cobrancas_online
WHEN NEW.transacao_id IS NOT OLD.transacao_id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.rodeio_id IS NOT OLD.rodeio_id
  OR NEW.inscricao_id IS NOT OLD.inscricao_id OR NEW.provider IS NOT OLD.provider OR NEW.created_at IS NOT OLD.created_at
  OR OLD.status = 'ENCERRADA' OR (OLD.status = 'ABERTA' AND NEW.status NOT IN ('ABERTA', 'ENCERRADA'))
BEGIN SELECT RAISE(ABORT, 'Transicao de cobranca invalida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_cobrancas_online_sem_exclusao BEFORE DELETE ON cobrancas_online
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_webhooks_gateway_escopo BEFORE INSERT ON webhooks_gateway
WHEN (NEW.transacao_id IS NULL AND (NEW.tenant_id IS NOT NULL OR NEW.rodeio_id IS NOT NULL))
  OR (NEW.transacao_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM transacoes_financeiras t WHERE t.id = NEW.transacao_id AND t.tenant_id = NEW.tenant_id AND t.rodeio_id = NEW.rodeio_id))
BEGIN SELECT RAISE(ABORT, 'Aviso de pagamento fora da entidade ou do rodeio'); END;
--> statement-breakpoint
CREATE TRIGGER trg_webhooks_gateway_sem_substituicao BEFORE INSERT ON webhooks_gateway
WHEN EXISTS (SELECT 1 FROM webhooks_gateway w WHERE w.id = NEW.id OR (w.provider = NEW.provider AND w.evento_id = NEW.evento_id))
BEGIN SELECT RAISE(ABORT, 'Aviso de pagamento ja registrado'); END;
--> statement-breakpoint
CREATE TRIGGER trg_webhooks_gateway_imutavel BEFORE UPDATE ON webhooks_gateway
BEGIN SELECT RAISE(ABORT, 'Aviso de pagamento imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_webhooks_gateway_sem_exclusao BEFORE DELETE ON webhooks_gateway
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_contas_recebimento_insert BEFORE INSERT ON contas_recebimento
WHEN NEW.vigente <> 1
  OR EXISTS (SELECT 1 FROM contas_recebimento c WHERE c.id = NEW.id OR (c.vigente = 1 AND (c.tenant_id = NEW.tenant_id OR (c.provider = NEW.provider AND c.carteira = NEW.carteira))))
  OR EXISTS (SELECT 1 FROM tenants t WHERE t.id = NEW.tenant_id AND t.slug = 'plataforma')
  OR NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id = NEW.criada_por AND u.tenant_id = NEW.tenant_id AND u.role = 'PATRAO' AND u.ativo = 1)
BEGIN SELECT RAISE(ABORT, 'Conta de recebimento invalida ou repetida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_contas_recebimento_update BEFORE UPDATE ON contas_recebimento
WHEN OLD.vigente = 0
  OR NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.provider IS NOT OLD.provider OR NEW.criada_por IS NOT OLD.criada_por OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.pedido = 'PRONTA' AND (NEW.pedido IS NOT OLD.pedido OR NEW.origem IS NOT OLD.origem OR NEW.carteira IS NOT OLD.carteira OR NEW.conta_externa_id IS NOT OLD.conta_externa_id))
  OR (NEW.vigente = 1 AND EXISTS (SELECT 1 FROM contas_recebimento c WHERE c.id <> NEW.id AND c.vigente = 1 AND (c.tenant_id = NEW.tenant_id OR (c.provider = NEW.provider AND c.carteira = NEW.carteira))))
BEGIN SELECT RAISE(ABORT, 'Conta de recebimento: mudanca nao permitida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_contas_recebimento_sem_exclusao BEFORE DELETE ON contas_recebimento
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_cobrancas_teste_insert BEFORE INSERT ON cobrancas_teste
WHEN NEW.status <> 'CRIANDO' OR NEW.repasse IS NOT NULL
  OR EXISTS (SELECT 1 FROM cobrancas_teste t WHERE t.id = NEW.id OR t.gateway_payment_id = NEW.gateway_payment_id)
  OR NOT EXISTS (SELECT 1 FROM contas_recebimento c JOIN usuarios u ON u.tenant_id = c.tenant_id WHERE c.id = NEW.conta_id AND c.vigente = 1 AND c.pedido = 'PRONTA' AND u.id = NEW.criada_por AND u.role = 'PATRAO' AND u.ativo = 1)
BEGIN SELECT RAISE(ABORT, 'Cobranca de teste invalida ou repetida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_webhooks_gateway_conta BEFORE INSERT ON webhooks_gateway
WHEN NEW.conta_id IS NOT NULL AND NEW.transacao_id IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'Aviso de pagamento: ou e da inscricao, ou e da conta de recebimento'); END;
--> statement-breakpoint
CREATE TRIGGER trg_cobrancas_online_forma_insert BEFORE INSERT ON cobrancas_online
WHEN NEW.forma NOT IN ('UNICA', 'PIX_DIVIDIDO', 'PIX_PARCELADO', 'CARTAO_PARCELADO')
BEGIN SELECT RAISE(ABORT, 'Forma de pagamento desconhecida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_cobrancas_online_forma_update BEFORE UPDATE ON cobrancas_online
WHEN NEW.forma IS NOT OLD.forma
BEGIN SELECT RAISE(ABORT, 'Cobranca online: a forma nao muda'); END;
--> statement-breakpoint
-- Pedido de ligacao com o Mercado Pago: so o patrao da entidade abre, e cada um vale uma vez.
CREATE TRIGGER trg_autorizacoes_recebimento_insert BEFORE INSERT ON autorizacoes_recebimento
WHEN NEW.usada_em IS NOT NULL
  OR EXISTS (SELECT 1 FROM autorizacoes_recebimento a WHERE a.id = NEW.id)
  OR NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id = NEW.criada_por AND u.tenant_id = NEW.tenant_id AND u.role = 'PATRAO' AND u.ativo = 1)
BEGIN SELECT RAISE(ABORT, 'Pedido de ligacao invalido ou repetido'); END;
--> statement-breakpoint
CREATE TRIGGER trg_autorizacoes_recebimento_update BEFORE UPDATE ON autorizacoes_recebimento
WHEN OLD.usada_em IS NOT NULL OR NEW.usada_em IS NULL
  OR NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.criada_por IS NOT OLD.criada_por OR NEW.motivo IS NOT OLD.motivo OR NEW.expira_em IS NOT OLD.expira_em OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT, 'Pedido de ligacao: cada um vale uma vez'); END;
--> statement-breakpoint
CREATE TRIGGER trg_autorizacoes_recebimento_sem_exclusao BEFORE DELETE ON autorizacoes_recebimento
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
--> statement-breakpoint
-- A autorizacao pertence a uma conta autorizada. Ela e trocada por outra mais nova, mas nunca muda de conta nem some.
CREATE TRIGGER trg_credenciais_recebimento_insert BEFORE INSERT ON credenciais_recebimento
WHEN EXISTS (SELECT 1 FROM credenciais_recebimento c WHERE c.conta_id = NEW.conta_id)
  OR NOT EXISTS (SELECT 1 FROM contas_recebimento c WHERE c.id = NEW.conta_id AND c.provider = 'MERCADO_PAGO')
BEGIN SELECT RAISE(ABORT, 'Autorizacao de recebimento invalida ou repetida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_credenciais_recebimento_update BEFORE UPDATE ON credenciais_recebimento
WHEN NEW.conta_id IS NOT OLD.conta_id OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT, 'Autorizacao de recebimento: a conta nao muda'); END;
--> statement-breakpoint
CREATE TRIGGER trg_credenciais_recebimento_sem_exclusao BEFORE DELETE ON credenciais_recebimento
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
--> statement-breakpoint
-- Devolucao de so um pedaco: o pagamento continua pago e guarda quanto ja voltou. O estorno inteiro continua mudando o status.
ALTER TABLE `transacoes_financeiras` ADD `estornado_centavos` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `transacoes_financeiras` ADD `estornado_entidade_centavos` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TRIGGER trg_transacoes_financeiras_estornado_insert BEFORE INSERT ON transacoes_financeiras
WHEN typeof(NEW.estornado_centavos) <> 'integer' OR NEW.estornado_centavos NOT BETWEEN 0 AND max(0, NEW.valor_bruto_centavos) OR (NEW.estornado_centavos > 0 AND NEW.origem <> 'ONLINE')
  OR typeof(NEW.estornado_entidade_centavos) <> 'integer' OR NEW.estornado_entidade_centavos NOT BETWEEN 0 AND max(0, min(NEW.estornado_centavos, NEW.valor_liquido_ctg_centavos))
BEGIN SELECT RAISE(ABORT, 'Devolucao parcial invalida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_transacoes_financeiras_estornado_update BEFORE UPDATE OF estornado_centavos, estornado_entidade_centavos ON transacoes_financeiras
WHEN typeof(NEW.estornado_centavos) <> 'integer' OR NEW.estornado_centavos NOT BETWEEN OLD.estornado_centavos AND max(0, NEW.valor_bruto_centavos) OR (NEW.estornado_centavos > 0 AND NEW.origem <> 'ONLINE')
  OR typeof(NEW.estornado_entidade_centavos) <> 'integer' OR NEW.estornado_entidade_centavos NOT BETWEEN OLD.estornado_entidade_centavos AND max(0, min(NEW.estornado_centavos, NEW.valor_liquido_ctg_centavos))
BEGIN SELECT RAISE(ABORT, 'Devolucao parcial invalida'); END;
--> statement-breakpoint
-- Antes, o aviso de que o dinheiro do cartao caiu ficava so no registro do aviso. Quem ja recebeu passa a constar como recebido, com a data do primeiro aviso.
UPDATE transacoes_financeiras SET disponivel_em = (
  SELECT min(w.recebido_em) FROM webhooks_gateway w WHERE w.transacao_id = transacoes_financeiras.id AND w.provider = 'ASAAS' AND w.tipo = 'PAYMENT_RECEIVED'
    AND w.valor_centavos = transacoes_financeiras.valor_bruto_centavos AND w.situacao IN ('APLICADO', 'IGNORADO', 'AGUARDANDO_HUB'))
WHERE disponivel_em IS NULL AND origem = 'ONLINE' AND metodo = 'CARTAO_CREDITO' AND tipo = 'INSCRICAO' AND status IN ('PAGO', 'ESTORNADO');
