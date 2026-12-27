CREATE TABLE `hub_cargas` (
	`rodeio_id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`snapshot_json` text NOT NULL,
	`gerada_em` text NOT NULL,
	FOREIGN KEY (`rodeio_id`) REFERENCES `rodeios`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `hub_eventos` (
	`client_mutation_id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`rodeio_id` text NOT NULL,
	`hub_seq` integer NOT NULL,
	`evento_json` text NOT NULL,
	FOREIGN KEY (`client_mutation_id`) REFERENCES `hub_sync_receipts`(`client_mutation_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`rodeio_id`) REFERENCES `rodeios`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_hub_eventos_rodeio_id_hub_seq` ON `hub_eventos` (`rodeio_id`,`hub_seq`);--> statement-breakpoint
CREATE TABLE `hub_substituicoes` (
	`device_novo` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`rodeio_id` text NOT NULL,
	`device_anterior` text NOT NULL,
	`ultima_seq` integer NOT NULL,
	`piso_codigo` integer NOT NULL,
	`audit_log_id` text NOT NULL,
	`criado_em` text NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`rodeio_id`) REFERENCES `rodeios`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_hub_substituicoes_distintos" CHECK(device_novo <> device_anterior),
	CONSTRAINT "ck_hub_substituicoes_numeros" CHECK(ultima_seq >= 0 AND piso_codigo >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `hub_substituicoes_audit_log_id_unique` ON `hub_substituicoes` (`audit_log_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_hub_substituicoes_rodeio_id_device_anterior` ON `hub_substituicoes` (`rodeio_id`,`device_anterior`);
--> statement-breakpoint
-- A autoridade continua imutavel, com uma saida: a troca de computador que a direcao assinou e ficou registrada.
DROP TRIGGER hub_authorities_no_update;
--> statement-breakpoint
CREATE TRIGGER hub_authorities_no_update BEFORE UPDATE ON hub_authorities
WHEN NEW.rodeio_id IS NOT OLD.rodeio_id OR NEW.tenant_id IS NOT OLD.tenant_id
  OR NOT EXISTS (SELECT 1 FROM hub_substituicoes s WHERE s.rodeio_id = OLD.rodeio_id AND s.tenant_id = OLD.tenant_id AND s.device_anterior = OLD.device_id AND s.device_novo = NEW.device_id)
BEGIN SELECT RAISE(ABORT, 'Autoridade do Hub é imutável'); END;
--> statement-breakpoint
CREATE TRIGGER trg_hub_substituicao_escopo BEFORE INSERT ON hub_substituicoes
WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id = NEW.rodeio_id AND r.tenant_id = NEW.tenant_id)
  OR EXISTS (SELECT 1 FROM hub_substituicoes s WHERE s.device_anterior = NEW.device_novo)
BEGIN SELECT RAISE(ABORT, 'Troca de Hub fora da entidade ou com computador ja substituido'); END;
--> statement-breakpoint
CREATE TRIGGER trg_hub_substituicao_sem_substituicao BEFORE INSERT ON hub_substituicoes
WHEN EXISTS (SELECT 1 FROM hub_substituicoes s WHERE s.device_novo = NEW.device_novo OR s.audit_log_id = NEW.audit_log_id OR (s.rodeio_id = NEW.rodeio_id AND s.device_anterior = NEW.device_anterior))
BEGIN SELECT RAISE(ABORT, 'Troca de Hub ja registrada'); END;
--> statement-breakpoint
CREATE TRIGGER trg_hub_substituicao_imutavel BEFORE UPDATE ON hub_substituicoes
BEGIN SELECT RAISE(ABORT, 'Registro imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_hub_substituicao_sem_exclusao BEFORE DELETE ON hub_substituicoes
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
--> statement-breakpoint
-- A carga pode ser refeita enquanto nenhum evento chegou. Depois do primeiro, ela e a base de todos os outros e nao muda mais.
CREATE TRIGGER trg_hub_carga_insert BEFORE INSERT ON hub_cargas
WHEN NOT EXISTS (SELECT 1 FROM hub_authorities a WHERE a.rodeio_id = NEW.rodeio_id AND a.tenant_id = NEW.tenant_id AND a.device_id = NEW.device_id)
  OR EXISTS (SELECT 1 FROM hub_cargas c WHERE c.rodeio_id = NEW.rodeio_id)
  OR EXISTS (SELECT 1 FROM hub_sync_receipts e WHERE e.rodeio_id = NEW.rodeio_id)
BEGIN SELECT RAISE(ABORT, 'Carga do Hub fora de hora ou de outro computador'); END;
--> statement-breakpoint
CREATE TRIGGER trg_hub_carga_update BEFORE UPDATE ON hub_cargas
WHEN NEW.rodeio_id IS NOT OLD.rodeio_id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.device_id IS NOT OLD.device_id
  OR EXISTS (SELECT 1 FROM hub_sync_receipts e WHERE e.rodeio_id = OLD.rodeio_id)
BEGIN SELECT RAISE(ABORT, 'Carga do Hub ja usada'); END;
--> statement-breakpoint
CREATE TRIGGER trg_hub_evento_insert BEFORE INSERT ON hub_eventos
WHEN NOT EXISTS (SELECT 1 FROM hub_sync_receipts r WHERE r.client_mutation_id = NEW.client_mutation_id AND r.rodeio_id = NEW.rodeio_id AND r.tenant_id = NEW.tenant_id AND r.hub_seq = NEW.hub_seq)
  OR EXISTS (SELECT 1 FROM hub_eventos e WHERE e.client_mutation_id = NEW.client_mutation_id OR (e.rodeio_id = NEW.rodeio_id AND e.hub_seq = NEW.hub_seq))
BEGIN SELECT RAISE(ABORT, 'Evento do Hub sem recibo correspondente'); END;
--> statement-breakpoint
CREATE TRIGGER trg_hub_evento_imutavel BEFORE UPDATE ON hub_eventos
BEGIN SELECT RAISE(ABORT, 'Registro imutavel'); END;
--> statement-breakpoint
-- Durante o rodeio, estas copias sao a unica saida para um computador perdido. Depois dele, guardar dados pessoais em dobro nao se justifica.
CREATE TRIGGER trg_hub_carga_exclusao BEFORE DELETE ON hub_cargas
WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id = OLD.rodeio_id AND r.status IN ('ENCERRADO', 'CANCELADO_CHUVA', 'ARQUIVADO'))
BEGIN SELECT RAISE(ABORT, 'Registro protegido enquanto o rodeio nao termina'); END;
--> statement-breakpoint
CREATE TRIGGER trg_hub_evento_exclusao BEFORE DELETE ON hub_eventos
WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id = OLD.rodeio_id AND r.status IN ('ENCERRADO', 'CANCELADO_CHUVA', 'ARQUIVADO'))
BEGIN SELECT RAISE(ABORT, 'Registro protegido enquanto o rodeio nao termina'); END;
