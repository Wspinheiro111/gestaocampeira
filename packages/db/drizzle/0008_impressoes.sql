CREATE TABLE `impressoes` (
	`client_mutation_id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`rodeio_id` text NOT NULL,
	`usuario_id` text NOT NULL,
	`device_id` text NOT NULL,
	`tipo` text NOT NULL,
	`registro_id` text NOT NULL,
	`request_hash` text NOT NULL,
	`status` text DEFAULT 'EM_ENVIO' NOT NULL,
	`criado_em` text NOT NULL,
	`atualizado_em` text NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`rodeio_id`) REFERENCES `rodeios`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`usuario_id`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_impressoes_tipo" CHECK(tipo IN ('INSCRICAO', 'PREMIACAO', 'TURNO_CAIXA')),
	CONSTRAINT "ck_impressoes_status" CHECK(status IN ('EM_ENVIO', 'ENVIADO', 'PREVIA', 'INCERTO')),
	CONSTRAINT "ck_impressoes_mutation_id" CHECK(length(client_mutation_id) = 36 AND client_mutation_id GLOB '[0-9a-f]*' AND substr(client_mutation_id,9,1) = '-' AND substr(client_mutation_id,14,1) = '-' AND substr(client_mutation_id,19,1) = '-' AND substr(client_mutation_id,24,1) = '-' AND substr(client_mutation_id,15,1) = '7' AND substr(client_mutation_id,20,1) IN ('8','9','a','b') AND length(replace(client_mutation_id,'-','')) = 32 AND replace(client_mutation_id,'-','') NOT GLOB '*[^0-9a-f]*')
);
--> statement-breakpoint
CREATE INDEX `idx_impressoes_registro` ON `impressoes` (`registro_id`,`criado_em`);--> statement-breakpoint
CREATE TRIGGER trg_impressao_escopo BEFORE INSERT ON impressoes
WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id = NEW.rodeio_id AND r.tenant_id = NEW.tenant_id)
  OR NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id = NEW.usuario_id AND u.tenant_id = NEW.tenant_id)
  OR (NEW.tipo = 'INSCRICAO' AND NOT EXISTS (SELECT 1 FROM inscricoes i WHERE i.id = NEW.registro_id AND i.rodeio_id = NEW.rodeio_id AND i.tenant_id = NEW.tenant_id))
  OR (NEW.tipo = 'PREMIACAO' AND NOT EXISTS (SELECT 1 FROM premiacoes_homologadas p WHERE p.id = NEW.registro_id AND p.rodeio_id = NEW.rodeio_id AND p.tenant_id = NEW.tenant_id))
  OR (NEW.tipo = 'TURNO_CAIXA' AND NOT EXISTS (SELECT 1 FROM sessoes_caixa s WHERE s.id = NEW.registro_id AND s.rodeio_id = NEW.rodeio_id AND s.tenant_id = NEW.tenant_id))
BEGIN SELECT RAISE(ABORT, 'Impressao fora da entidade ou do rodeio'); END;
--> statement-breakpoint
CREATE TRIGGER trg_impressao_sem_exclusao BEFORE DELETE ON impressoes
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_impressao_sem_substituicao BEFORE INSERT ON impressoes
WHEN EXISTS (SELECT 1 FROM impressoes i WHERE i.client_mutation_id = NEW.client_mutation_id)
  OR EXISTS (SELECT 1 FROM preflight_impressoes p WHERE p.client_mutation_id = NEW.client_mutation_id)
  OR EXISTS (SELECT 1 FROM mutation_receipts m WHERE m.client_mutation_id = NEW.client_mutation_id)
BEGIN SELECT RAISE(ABORT, 'Identificador de impressao ja utilizado'); END;
--> statement-breakpoint
-- O envio termina uma vez. Papel que talvez nao tenha saido nao volta para a fila sozinho: a segunda via e outro pedido.
CREATE TRIGGER trg_impressao_transicao BEFORE UPDATE ON impressoes
WHEN OLD.status <> 'EM_ENVIO' OR NEW.status NOT IN ('ENVIADO', 'PREVIA', 'INCERTO')
  OR NEW.client_mutation_id IS NOT OLD.client_mutation_id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.rodeio_id IS NOT OLD.rodeio_id
  OR NEW.usuario_id IS NOT OLD.usuario_id OR NEW.device_id IS NOT OLD.device_id OR NEW.tipo IS NOT OLD.tipo OR NEW.registro_id IS NOT OLD.registro_id
  OR NEW.request_hash IS NOT OLD.request_hash OR NEW.criado_em IS NOT OLD.criado_em
BEGIN SELECT RAISE(ABORT, 'Transicao de impressao invalida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_mutation_receipts_sem_id_comprovante BEFORE INSERT ON mutation_receipts
WHEN EXISTS (SELECT 1 FROM impressoes i WHERE i.client_mutation_id = NEW.client_mutation_id)
BEGIN SELECT RAISE(ABORT, 'Identificador de impressao ja utilizado'); END;
--> statement-breakpoint
CREATE TRIGGER trg_preflight_impressao_sem_id_comprovante BEFORE INSERT ON preflight_impressoes
WHEN EXISTS (SELECT 1 FROM impressoes i WHERE i.client_mutation_id = NEW.client_mutation_id)
BEGIN SELECT RAISE(ABORT, 'Identificador de impressao ja utilizado'); END;
