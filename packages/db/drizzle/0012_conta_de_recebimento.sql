CREATE TABLE `cobrancas_teste` (
	`id` text PRIMARY KEY NOT NULL,
	`conta_id` text NOT NULL,
	`status` text DEFAULT 'CRIANDO' NOT NULL,
	`tentativas` integer DEFAULT 0 NOT NULL,
	`reservada_ate` text,
	`valor_centavos` integer NOT NULL,
	`repasse_centavos` integer NOT NULL,
	`liquido_centavos` integer,
	`gateway_payment_id` text,
	`pix_copia_e_cola` text,
	`vence_em` text NOT NULL,
	`paga_em` text,
	`repasse` text,
	`criada_por` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`conta_id`) REFERENCES `contas_recebimento`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`criada_por`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_cobrancas_teste_status" CHECK(status IN ('CRIANDO', 'FALHOU', 'ABERTA', 'PAGA', 'CANCELADA') AND (status = 'PAGA') = (paga_em IS NOT NULL)),
	CONSTRAINT "ck_cobrancas_teste_valores" CHECK(typeof(valor_centavos) = 'integer' AND typeof(repasse_centavos) = 'integer' AND repasse_centavos > 0 AND repasse_centavos <= valor_centavos),
	CONSTRAINT "ck_cobrancas_teste_repasse" CHECK(repasse IS NULL OR repasse IN ('FEITO', 'RECUSADO'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_cobrancas_teste_pagamento` ON `cobrancas_teste` (`gateway_payment_id`);--> statement-breakpoint
CREATE INDEX `idx_cobrancas_teste_conta` ON `cobrancas_teste` (`conta_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `contas_recebimento` (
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
	CONSTRAINT "ck_contas_recebimento_provider" CHECK(provider IN ('ASAAS')),
	CONSTRAINT "ck_contas_recebimento_origem" CHECK(origem IN ('ABERTA', 'ENCONTRADA', 'INFORMADA')),
	CONSTRAINT "ck_contas_recebimento_pedido" CHECK(pedido IN ('CRIANDO', 'FALHOU', 'PRONTA') AND (pedido = 'PRONTA') = (carteira IS NOT NULL) AND (pedido = 'CRIANDO' OR reservada_ate IS NULL)),
	CONSTRAINT "ck_contas_recebimento_externa" CHECK(conta_externa_id IS NULL OR (origem <> 'INFORMADA' AND pedido = 'PRONTA')),
	CONSTRAINT "ck_contas_recebimento_situacao" CHECK(situacao IN ('PENDENTE', 'EM_ANALISE', 'APROVADA', 'RECUSADA', 'ENCERRADA')),
	CONSTRAINT "ck_contas_recebimento_partes" CHECK((dados_comerciais IS NULL OR dados_comerciais IN ('PENDENTE', 'EM_ANALISE', 'APROVADA', 'RECUSADA')) AND (conta_bancaria IS NULL OR conta_bancaria IN ('PENDENTE', 'EM_ANALISE', 'APROVADA', 'RECUSADA')) AND (documentos IS NULL OR documentos IN ('PENDENTE', 'EM_ANALISE', 'APROVADA', 'RECUSADA'))),
	CONSTRAINT "ck_contas_recebimento_confirmacao" CHECK(confirmacao_anual IS NULL OR confirmacao_anual IN ('VENCENDO', 'VENCIDA')),
	CONSTRAINT "ck_contas_recebimento_vigente" CHECK(vigente IN (0, 1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_contas_recebimento_vigente` ON `contas_recebimento` (`tenant_id`) WHERE vigente = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_contas_recebimento_carteira` ON `contas_recebimento` (`provider`,`carteira`) WHERE vigente = 1 AND carteira IS NOT NULL;--> statement-breakpoint
ALTER TABLE `webhooks_gateway` ADD `conta_id` text REFERENCES contas_recebimento(id);
--> statement-breakpoint
-- Quem escolhe para onde vai o dinheiro do CTG e o patrao dele. A conta anterior fica no historico, fora de uso.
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
-- O pagamento pode chegar depois da troca de conta: a cobranca continua contando o que aconteceu com ela.
CREATE TRIGGER trg_cobrancas_teste_update BEFORE UPDATE ON cobrancas_teste
WHEN NEW.id IS NOT OLD.id OR NEW.conta_id IS NOT OLD.conta_id OR NEW.valor_centavos IS NOT OLD.valor_centavos OR NEW.repasse_centavos IS NOT OLD.repasse_centavos OR NEW.criada_por IS NOT OLD.criada_por OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.gateway_payment_id IS NOT NULL AND NEW.gateway_payment_id IS NOT OLD.gateway_payment_id)
  OR EXISTS (SELECT 1 FROM cobrancas_teste t WHERE t.id <> NEW.id AND t.gateway_payment_id = NEW.gateway_payment_id)
  OR (OLD.status = 'PAGA' AND (NEW.status <> 'PAGA' OR NEW.paga_em IS NOT OLD.paga_em))
  OR (OLD.repasse = 'FEITO' AND NEW.repasse IS NOT 'FEITO')
BEGIN SELECT RAISE(ABORT, 'Cobranca de teste: mudanca nao permitida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_cobrancas_teste_sem_exclusao BEFORE DELETE ON cobrancas_teste
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_webhooks_gateway_conta BEFORE INSERT ON webhooks_gateway
WHEN NEW.conta_id IS NOT NULL AND NEW.transacao_id IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'Aviso de pagamento: ou e da inscricao, ou e da conta de recebimento'); END;
