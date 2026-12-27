CREATE TABLE `cobrancas_online` (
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
	FOREIGN KEY (`transacao_id`) REFERENCES `transacoes_financeiras`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`rodeio_id`) REFERENCES `rodeios`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`inscricao_id`) REFERENCES `inscricoes`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_cobrancas_online_provider" CHECK(provider IN ('SANDBOX', 'ASAAS')),
	CONSTRAINT "ck_cobrancas_online_status" CHECK(status IN ('CRIANDO', 'ABERTA', 'FALHOU', 'ENCERRADA'))
);
--> statement-breakpoint
CREATE INDEX `idx_cobrancas_online_rodeio` ON `cobrancas_online` (`rodeio_id`,`status`);--> statement-breakpoint
CREATE TABLE `competidores_vinculos_hub` (
	`competidor_hub_id` text PRIMARY KEY NOT NULL,
	`competidor_id` text NOT NULL,
	`tenant_id` text NOT NULL,
	`criado_em` text NOT NULL,
	FOREIGN KEY (`competidor_id`) REFERENCES `competidores`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_competidores_vinculos_hub_distintos" CHECK(competidor_hub_id <> competidor_id)
);
--> statement-breakpoint
CREATE INDEX `idx_competidores_vinculos_hub_competidor` ON `competidores_vinculos_hub` (`competidor_id`);--> statement-breakpoint
CREATE TABLE `webhooks_gateway` (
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
	FOREIGN KEY (`transacao_id`) REFERENCES `transacoes_financeiras`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`rodeio_id`) REFERENCES `rodeios`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_webhooks_gateway_provider" CHECK(provider IN ('SANDBOX', 'ASAAS')),
	CONSTRAINT "ck_webhooks_gateway_situacao" CHECK(situacao IN ('APLICADO', 'AGUARDANDO_HUB', 'IGNORADO', 'CONFERIR', 'DESCONHECIDO'))
);
--> statement-breakpoint
CREATE INDEX `idx_webhooks_gateway_rodeio` ON `webhooks_gateway` (`rodeio_id`,`situacao`);--> statement-breakpoint
CREATE INDEX `idx_webhooks_gateway_transacao` ON `webhooks_gateway` (`transacao_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_webhooks_gateway_provider_evento` ON `webhooks_gateway` (`provider`,`evento_id`);--> statement-breakpoint
ALTER TABLE `pre_inscricoes_fila` ADD `inscricao_origem_id` text REFERENCES inscricoes(id);--> statement-breakpoint
ALTER TABLE `pre_inscricoes_fila` ADD `termo_aceite_versao` text;--> statement-breakpoint
ALTER TABLE `pre_inscricoes_fila` ADD `termo_aceite_em` text;--> statement-breakpoint
ALTER TABLE `pre_inscricoes_fila` ADD `termo_aceite_ip` text;--> statement-breakpoint
DROP VIEW `prefila_balcao`;--> statement-breakpoint
CREATE VIEW `prefila_balcao` AS select "id", "tenant_id", "rodeio_id", "modalidade_id", "categoria_id", "codigo_curto", "payload_membros_json", "status", "inscricao_gerada_id", "expira_em", "created_at", "inscricao_origem_id", "termo_aceite_versao", "termo_aceite_em", "termo_aceite_ip" from "pre_inscricoes_fila";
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
CREATE TRIGGER trg_transacoes_financeiras_valor_imutavel BEFORE UPDATE ON transacoes_financeiras
WHEN NEW.valor_bruto_centavos IS NOT OLD.valor_bruto_centavos OR NEW.tipo IS NOT OLD.tipo OR NEW.origem IS NOT OLD.origem OR NEW.metodo IS NOT OLD.metodo
  OR NEW.inscricao_id IS NOT OLD.inscricao_id OR NEW.sessao_caixa_id IS NOT OLD.sessao_caixa_id OR NEW.operador_id IS NOT OLD.operador_id OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.gateway_payment_id IS NOT NULL AND NEW.gateway_payment_id IS NOT OLD.gateway_payment_id)
BEGIN SELECT RAISE(ABORT, 'Lancamento financeiro imutavel: registre um estorno'); END;
--> statement-breakpoint
CREATE TRIGGER trg_vinculos_hub_sem_substituicao BEFORE INSERT ON competidores_vinculos_hub
WHEN EXISTS (SELECT 1 FROM competidores_vinculos_hub v WHERE v.competidor_hub_id = NEW.competidor_hub_id)
  OR EXISTS (SELECT 1 FROM competidores c WHERE c.id = NEW.competidor_hub_id)
BEGIN SELECT RAISE(ABORT, 'Identificador do Hub ja vinculado'); END;
--> statement-breakpoint
CREATE TRIGGER trg_vinculos_hub_imutavel BEFORE UPDATE ON competidores_vinculos_hub
BEGIN SELECT RAISE(ABORT, 'Vinculo de cadastro imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_vinculos_hub_sem_exclusao BEFORE DELETE ON competidores_vinculos_hub
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_prefila_origem_escopo BEFORE INSERT ON pre_inscricoes_fila
WHEN NEW.inscricao_origem_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inscricoes i WHERE i.id = NEW.inscricao_origem_id AND i.tenant_id = NEW.tenant_id
  AND i.rodeio_id = NEW.rodeio_id AND i.modalidade_id = NEW.modalidade_id AND i.categoria_id IS NEW.categoria_id AND i.is_recompra = 0)
BEGIN SELECT RAISE(ABORT, 'Recompra fora da modalidade ou categoria de origem'); END;
--> statement-breakpoint
CREATE TRIGGER trg_prefila_aceite_imutavel BEFORE UPDATE ON pre_inscricoes_fila
WHEN NEW.inscricao_origem_id IS NOT OLD.inscricao_origem_id OR NEW.termo_aceite_versao IS NOT OLD.termo_aceite_versao
  OR NEW.termo_aceite_em IS NOT OLD.termo_aceite_em OR NEW.termo_aceite_ip IS NOT OLD.termo_aceite_ip
BEGIN SELECT RAISE(ABORT, 'Origem e aceite da pre-fila sao imutaveis'); END;
