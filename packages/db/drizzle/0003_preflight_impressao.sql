CREATE TABLE `preflight_impressoes` (
	`client_mutation_id` text PRIMARY KEY NOT NULL,
	`rodeio_id` text NOT NULL,
	`device_id` text NOT NULL,
	`request_hash` text NOT NULL,
	`referencia` text NOT NULL,
	`status` text DEFAULT 'EM_ENVIO' NOT NULL,
	`criado_em` text NOT NULL,
	`atualizado_em` text NOT NULL,
	CONSTRAINT "ck_preflight_impressoes_status" CHECK(status IN ('EM_ENVIO', 'ENVIADO', 'PREVIA', 'INCERTO')),
	CONSTRAINT "ck_preflight_impressoes_mutation_id" CHECK(length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `preflight_impressoes_referencia_unique` ON `preflight_impressoes` (`referencia`);
--> statement-breakpoint
CREATE TRIGGER trg_preflight_impressao_sem_exclusao BEFORE DELETE ON preflight_impressoes
BEGIN SELECT RAISE(ABORT, 'Recibo de impressao nao pode ser excluido'); END;
--> statement-breakpoint
CREATE TRIGGER trg_preflight_impressao_sem_substituicao BEFORE INSERT ON preflight_impressoes
WHEN EXISTS (SELECT 1 FROM preflight_impressoes p WHERE p.client_mutation_id = NEW.client_mutation_id OR p.referencia = NEW.referencia)
  OR EXISTS (SELECT 1 FROM mutation_receipts m WHERE m.client_mutation_id = NEW.client_mutation_id)
BEGIN SELECT RAISE(ABORT, 'Identificador de impressao ja utilizado'); END;
--> statement-breakpoint
CREATE TRIGGER trg_preflight_impressao_transicao BEFORE UPDATE ON preflight_impressoes
WHEN OLD.status <> 'EM_ENVIO' OR NEW.status NOT IN ('ENVIADO', 'PREVIA', 'INCERTO')
  OR NEW.client_mutation_id <> OLD.client_mutation_id OR NEW.rodeio_id <> OLD.rodeio_id
  OR NEW.device_id <> OLD.device_id OR NEW.request_hash <> OLD.request_hash
  OR NEW.referencia <> OLD.referencia OR NEW.criado_em <> OLD.criado_em
BEGIN SELECT RAISE(ABORT, 'Transicao de impressao invalida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_mutation_receipts_sem_id_impressao BEFORE INSERT ON mutation_receipts
WHEN EXISTS (SELECT 1 FROM preflight_impressoes p WHERE p.client_mutation_id = NEW.client_mutation_id)
BEGIN SELECT RAISE(ABORT, 'Identificador de impressao ja utilizado'); END;
